from datetime import date, datetime, timezone
from typing import Dict, List, Tuple

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.auth import hash_password, require_admin
from app.config import get_settings
from app.database import get_db
from app.models import Account, Dividend, Transaction, User
from app.routers.settings import get_effective_ai_config
from app.schemas import (
    AITestResponse,
    AdminCreateUserRequest,
    AdminOverviewResponse,
    AdminResetPasswordRequest,
    AdminUpdateRoleRequest,
    AdminUserDetail,
)
from app.services.accounting import compute_accounting_state
from app.services.dividend_sync import sync_dividends_from_market
from app.services.market_data import MarketDataProvider, get_market_data_provider
from app.services.portfolio_builder import (
    build_portfolio_summary,
    orm_to_account_configs,
    orm_to_dividend_records,
    orm_to_tx_records,
    today_taipei,
)
from app.services.splits import load_splits_and_ref_closes, normalize_records_for_splits

router = APIRouter(prefix="/api/admin", tags=["admin"])


@router.get("/overview", response_model=AdminOverviewResponse)
def get_admin_overview(
    force_refresh: bool = Query(default=False),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    _: User = Depends(require_admin),
):
    """Comprehensive system-wide admin overview across all registered users."""
    cfg = get_settings()
    ai_cfg = get_effective_ai_config(db)
    today = today_taipei()

    users = db.query(User).order_by(User.is_admin.desc(), User.is_viewer.desc(), User.id.asc()).all()
    all_accounts = db.query(Account).all()
    all_txs = db.query(Transaction).all()
    all_divs = db.query(Dividend).all()

    # Group ORM rows by user_id
    accts_by_user: Dict[int, List[Account]] = {}
    acct_owner: Dict[int, int] = {}
    for a in all_accounts:
        if a.user_id is None:
            continue
        accts_by_user.setdefault(a.user_id, []).append(a)
        acct_owner[a.id] = a.user_id

    txs_by_user: Dict[int, List[Transaction]] = {}
    for t in all_txs:
        uid = acct_owner.get(t.account_id)
        if uid is not None:
            txs_by_user.setdefault(uid, []).append(t)

    divs_by_user: Dict[int, List[Dividend]] = {}
    for d in all_divs:
        uid = acct_owner.get(d.account_id)
        if uid is not None:
            divs_by_user.setdefault(uid, []).append(d)

    # First pass: compute accounting state per user & collect unique active symbols for a single batched quote call
    user_states = {}
    symbols_with_market: List[Tuple[str, str]] = []
    seen_syms = set()
    for u in users:
        u_accts = orm_to_account_configs(accts_by_user.get(u.id, []))
        u_txs = orm_to_tx_records(txs_by_user.get(u.id, []))
        u_divs = orm_to_dividend_records(divs_by_user.get(u.id, []))
        if u_txs:
            u_splits, u_refs = load_splits_and_ref_closes(db, provider, u_txs, as_of_date=today)
            u_txs, u_divs = normalize_records_for_splits(
                u_txs, u_divs, u_splits, ref_closes=u_refs, as_of_date=today
            )
        state = compute_accounting_state(u_accts, u_txs, u_divs, as_of_date=today, strict=False)
        user_states[u.id] = (u_accts, state)
        for (_, sym, _), lots in state.lots.items():
            if lots and sym not in seen_syms:
                symbols_with_market.append((sym, lots[0].market))
                seen_syms.add(sym)

    quotes, usd_twd, updated_at = provider.get_quotes(symbols_with_market, force_refresh=force_refresh)

    # Second pass: build per-user summary & global totals
    user_details: List[AdminUserDetail] = []
    total_aum = 0.0
    total_net = 0.0
    total_liab = 0.0
    active_users = 0
    users_at_risk = 0

    for u in users:
        u_accts, state = user_states[u.id]
        u_txs_orm = txs_by_user.get(u.id, [])
        u_divs_orm = divs_by_user.get(u.id, [])
        if u_txs_orm:
            active_users += 1

        summary = build_portfolio_summary(
            accounts=u_accts,
            state=state,
            quotes=quotes,
            usd_twd_rate=usd_twd,
            quotes_updated_at=updated_at,
            as_of_date=today,
        )
        unreal_ret = (
            round((summary.unrealized_pnl_twd / summary.remaining_cost_twd) * 100.0, 2)
            if summary.remaining_cost_twd > 0
            else 0.0
        )
        has_alert = len(summary.risk.alerts) > 0
        if has_alert:
            users_at_risk += 1

        total_aum += summary.total_market_value_twd
        total_net += summary.net_assets_twd
        total_liab += summary.total_liabilities_twd

        last_td = max((t.trade_date for t in u_txs_orm), default=None)

        user_details.append(
            AdminUserDetail(
                id=u.id,
                username=u.username,
                is_admin=bool(u.is_admin),
                is_viewer=bool(u.is_viewer),
                created_at=u.created_at,
                transaction_count=len(u_txs_orm),
                dividend_count=len(u_divs_orm),
                holdings_count=len(summary.holdings),
                total_market_value_twd=round(summary.total_market_value_twd, 2),
                net_assets_twd=round(summary.net_assets_twd, 2),
                total_liabilities_twd=round(summary.total_liabilities_twd, 2),
                unrealized_pnl_twd=round(summary.unrealized_pnl_twd, 2),
                unrealized_return_pct=unreal_ret,
                margin_maintenance_ratio=summary.risk.margin_maintenance_ratio,
                has_risk_alert=has_alert,
                last_trade_date=last_td.isoformat() if last_td else None,
            )
        )

    return AdminOverviewResponse(
        generated_at=datetime.now(timezone.utc).replace(tzinfo=None),
        total_users=len(users),
        admin_count=sum(1 for u in users if u.is_admin),
        viewer_count=sum(1 for u in users if u.is_viewer and not u.is_admin),
        active_users_count=active_users,
        total_transactions=len(all_txs),
        total_dividends=len(all_divs),
        total_aum_twd=round(total_aum, 2),
        total_net_assets_twd=round(total_net, 2),
        total_liabilities_twd=round(total_liab, 2),
        users_at_risk_count=users_at_risk,
        usd_twd_rate=round(usd_twd, 4),
        quotes_updated_at=updated_at,
        ai_provider=ai_cfg["provider"],
        ai_model=ai_cfg["model"],
        ai_api_key_configured=bool(ai_cfg["api_key"]),
        auto_refresh_quotes_seconds=cfg.auto_refresh_quotes_seconds,
        auto_sync_dividends_seconds=cfg.auto_sync_dividends_seconds,
        users=user_details,
    )


@router.post("/users", response_model=AdminUserDetail, status_code=status.HTTP_201_CREATED)
def admin_create_user(
    payload: AdminCreateUserRequest,
    db: Session = Depends(get_db),
    _: User = Depends(require_admin),
):
    username = payload.username.strip()
    if len(username) < 2:
        raise HTTPException(status_code=400, detail="帳號名稱至少需要 2 個字元")
    existing = db.query(User).filter(func.lower(User.username) == username.lower()).first()
    if existing:
        raise HTTPException(status_code=400, detail=f"帳號「{username}」已存在")

    is_admin = bool(payload.is_admin)
    is_viewer = bool(payload.is_viewer) and not is_admin
    user = User(
        username=username,
        password_hash=hash_password(payload.password),
        is_admin=is_admin,
        is_viewer=is_viewer,
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    return AdminUserDetail(
        id=user.id,
        username=user.username,
        is_admin=bool(user.is_admin),
        is_viewer=bool(user.is_viewer),
        created_at=user.created_at,
    )


@router.put("/users/{user_id}/role")
def admin_update_user_role(
    user_id: int,
    payload: AdminUpdateRoleRequest,
    db: Session = Depends(get_db),
    current_admin: User = Depends(require_admin),
):
    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="找不到指定用戶")

    next_is_admin = bool(payload.is_admin)
    next_is_viewer = bool(payload.is_viewer) and not next_is_admin

    if target.id == current_admin.id and not next_is_admin:
        raise HTTPException(status_code=400, detail="無法取消自己的管理員權限")

    if target.is_admin and not next_is_admin:
        admin_count = db.query(User).filter(User.is_admin == True).count()  # noqa: E712
        if admin_count <= 1:
            raise HTTPException(status_code=400, detail="系統至少必須保留一位管理員")

    target.is_admin = next_is_admin
    target.is_viewer = next_is_viewer
    db.commit()
    role_label = "管理員" if target.is_admin else ("檢視者" if target.is_viewer else "一般用戶")
    return {
        "id": target.id,
        "username": target.username,
        "is_admin": bool(target.is_admin),
        "is_viewer": bool(target.is_viewer),
        "message": f"已將「{target.username}」設為{role_label}",
    }


@router.post("/users/{user_id}/reset-password")
def admin_reset_user_password(
    user_id: int,
    payload: AdminResetPasswordRequest,
    db: Session = Depends(get_db),
    _: User = Depends(require_admin),
):
    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="找不到指定用戶")
    target.password_hash = hash_password(payload.new_password)
    db.commit()
    return {"message": f"已重設用戶「{target.username}」的登入密碼"}


@router.delete("/users/{user_id}")
def admin_delete_user(
    user_id: int,
    db: Session = Depends(get_db),
    current_admin: User = Depends(require_admin),
):
    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="找不到指定用戶")
    if target.id == current_admin.id:
        raise HTTPException(status_code=400, detail="無法刪除目前登入中的管理員帳號")

    username = target.username
    db.delete(target)
    db.commit()
    return {"message": f"已刪除用戶「{username}」及其所有資產紀錄"}


@router.post("/actions/refresh-quotes")
def admin_refresh_all_quotes(
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    _: User = Depends(require_admin),
):
    overview = get_admin_overview(force_refresh=True, db=db, provider=provider, _=_)
    return {
        "message": f"已刷新全站最新報價（USD/TWD {overview.usd_twd_rate:.2f}）",
        "quotes_updated_at": overview.quotes_updated_at,
    }


@router.post("/actions/sync-dividends")
def admin_sync_all_dividends(
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    _: User = Depends(require_admin),
):
    res = sync_dividends_from_market(db, provider, user_id=None)
    return {
        **res,
        "message": f"全站股利同步完成：新增 {res['added']} 筆、更新 {res['updated']} 筆、略過 {res['skipped']} 筆",
    }


@router.post("/actions/test-ai", response_model=AITestResponse)
def admin_test_ai(
    db: Session = Depends(get_db),
    _: User = Depends(require_admin),
):
    from app.services.ai_importer import test_ai_provider_connection

    ai = get_effective_ai_config(db)
    if not ai["api_key"]:
        return AITestResponse(
            ok=False,
            provider=ai["provider"],
            model=ai["model"],
            message="後端尚未設定 AI_API_KEY。",
        )
    ok, msg = test_ai_provider_connection(
        provider=ai["provider"],
        api_key=ai["api_key"],
        model=ai["model"],
        base_url=ai["base_url"],
    )
    return AITestResponse(ok=ok, provider=ai["provider"], model=ai["model"], message=msg)
