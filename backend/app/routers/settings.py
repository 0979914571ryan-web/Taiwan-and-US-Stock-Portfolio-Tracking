import io
import json
from datetime import date, datetime, timezone
from typing import Dict

import pandas as pd
from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Query, UploadFile, status
from fastapi.responses import Response
from sqlalchemy.orm import Session

from app.auth import get_current_user, get_effective_user, require_admin
from app.config import get_settings
from app.database import get_db
from app.models import Account, AppSetting, Dividend, Transaction, User
from app.routers.accounts import get_or_create_default_account
from app.schemas import AITestResponse, AppSettingsResponse, AppSettingsUpdate, RestoreBackupResponse
from app.services.accounting import normalize_symbol
from app.services.market_data import MarketDataProvider, get_market_data_provider

router = APIRouter(prefix="/api/settings", tags=["settings"])

VALID_ACCOUNT_TYPES = {"TW_BROKER", "TW_SUB_BROKER", "US_BROKER"}
VALID_TX_TYPES = {
    "BUY",
    "SELL",
    "MARGIN_BUY",
    "MARGIN_SELL",
    "MARGIN_REPAY",
    "COLLATERAL_SET",
    "COLLATERAL_RELEASE",
    "PLEDGE_SET",
    "PLEDGE_RELEASE",
    "CAPITAL_REDUCTION",
    "MERGER_SWAP",
}


def _csv_safe(val: object) -> str:
    """Neutralize spreadsheet formula injection (=, +, -, @, tab, CR) on CSV export."""
    s = "" if val is None else str(val)
    if s and s[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + s
    return s

DEFAULT_SETTINGS = {
    "default_listed_haircut": "0.70",
    "default_otc_haircut": "0.60",
    "theme": "dark",
    "color_scheme": "tw",
    "display_currency": "TWD",
    "cost_basis_method": "FIFO",
    "include_accrued_interest": "true",
    "quote_refresh_seconds": "15",
    "default_history_range": "ALL",
    "default_allocation_tab": "symbol",
    "default_benchmark_symbol": "^TWII",
    "onboarding_broker_done": "false",
    "onboarding_completed": "false",
    "ai_provider": "gemini",
    "ai_model": "",
    "ai_base_url": "",
    "ai_api_key": "",
    "gemini_api_key": "",
}

USER_SCOPED_SETTING_KEYS = {
    "theme",
    "color_scheme",
    "display_currency",
    "cost_basis_method",
    "include_accrued_interest",
    "quote_refresh_seconds",
    "default_history_range",
    "default_allocation_tab",
    "default_benchmark_symbol",
    "onboarding_broker_done",
    "onboarding_completed",
}


def _is_truthy(raw: object) -> bool:
    return str(raw).strip().lower() in ("true", "1", "yes", "on")


def get_onboarding_state(db: Session, user_id: int, data: Dict[str, str]) -> Dict[str, bool]:
    """首次使用導覽狀態：尚無任何券商時必為未完成；已有交易紀錄的既有用戶視為已完成導覽。"""
    has_accounts = db.query(Account.id).filter(Account.user_id == user_id).first() is not None
    if not has_accounts:
        return {"onboarding_broker_done": False, "onboarding_completed": False}
    broker_done = _is_truthy(data.get("onboarding_broker_done", "false"))
    completed = _is_truthy(data.get("onboarding_completed", "false"))
    if not completed:
        has_tx = (
            db.query(Transaction.id)
            .join(Account, Transaction.account_id == Account.id)
            .filter(Account.user_id == user_id)
            .first()
            is not None
        )
        if has_tx:
            completed = True
    if completed:
        broker_done = True
    return {"onboarding_broker_done": broker_done, "onboarding_completed": completed}


def _mask_key(key: str) -> str:
    k = key.strip()
    if not k:
        return ""
    if len(k) <= 8:
        return "****"
    return f"{k[:4]}...{k[-4:]}"


def get_effective_ai_config(db: Session) -> Dict[str, str]:
    """Server-side AI configuration supplied by backend .env for all users."""
    cfg = get_settings()

    provider = (cfg.ai_provider or "openai_compatible").strip()
    if provider not in ("gemini", "openai_compatible"):
        provider = "openai_compatible"

    api_key = (
        cfg.ai_api_key.strip()
        or (cfg.gemini_api_key.strip() if provider == "gemini" else cfg.openai_api_key.strip())
        or cfg.openai_api_key.strip()
        or cfg.gemini_api_key.strip()
    )

    default_model = "gemini-4-hydrogen" if provider == "gemini" else "Furen-max"
    model = (cfg.ai_model or default_model).strip() or default_model
    base_url = (cfg.ai_base_url or "").strip()

    return {
        "provider": provider,
        "api_key": api_key,
        "model": model,
        "base_url": base_url,
    }


def get_effective_gemini_api_key(db: Session) -> str:
    return get_effective_ai_config(db)["api_key"]


def _read_settings_map(db: Session, user_id: int | None = None) -> Dict[str, str]:
    rows = db.query(AppSetting).all()
    data = dict(DEFAULT_SETTINGS)
    # Apply global defaults first
    for r in rows:
        if not r.key.startswith("user:"):
            data[r.key] = r.value
    # Overlay per-user preferences
    if user_id is not None:
        prefix = f"user:{user_id}:"
        for r in rows:
            if r.key.startswith(prefix):
                sub_key = r.key[len(prefix) :]
                data[sub_key] = r.value
    return data


def get_user_preferences(db: Session, user_id: int) -> Dict[str, object]:
    data = _read_settings_map(db, user_id=user_id)
    color_scheme = data.get("color_scheme", "tw")
    if color_scheme not in ("tw", "us"):
        color_scheme = "tw"
    display_currency = data.get("display_currency", "TWD").upper()
    if display_currency not in ("TWD", "USD", "NATIVE"):
        display_currency = "TWD"
    # Cost basis is strictly FIFO across the system (not user-configurable)
    cost_basis_method = "FIFO"
    inc_int_raw = str(data.get("include_accrued_interest", "true")).strip().lower()
    include_accrued_interest = inc_int_raw not in ("false", "0", "no", "off")
    try:
        refresh_sec = int(data.get("quote_refresh_seconds", "15"))
        if refresh_sec == 60:
            refresh_sec = 15
        if refresh_sec < 0 or refresh_sec > 3600:
            refresh_sec = 15
    except ValueError:
        refresh_sec = 15
    hist_range = str(data.get("default_history_range", "ALL")).upper()
    if hist_range not in ("1M", "3M", "6M", "YTD", "1Y", "ALL"):
        hist_range = "ALL"
    alloc_tab = str(data.get("default_allocation_tab", "symbol")).lower()
    if alloc_tab not in ("symbol", "market", "attribute"):
        alloc_tab = "symbol"
    bench_sym = str(data.get("default_benchmark_symbol", "^TWII")).strip().upper() or "^TWII"
    return {
        "color_scheme": color_scheme,
        "display_currency": display_currency,
        "cost_basis_method": cost_basis_method,
        "include_accrued_interest": include_accrued_interest,
        "quote_refresh_seconds": refresh_sec,
        "default_history_range": hist_range,
        "default_allocation_tab": alloc_tab,
        "default_benchmark_symbol": bench_sym,
    }


@router.get("", response_model=AppSettingsResponse)
def get_app_settings(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    effective_user: User = Depends(get_effective_user),
):
    data = _read_settings_map(db, user_id=effective_user.id)
    prefs = get_user_preferences(db, effective_user.id)
    ai = get_effective_ai_config(db)
    has_key = bool(ai["api_key"])
    onboarding = get_onboarding_state(db, effective_user.id, data)
    return AppSettingsResponse(
        default_listed_haircut=float(data["default_listed_haircut"]),
        default_otc_haircut=float(data["default_otc_haircut"]),
        theme=data["theme"],
        color_scheme=prefs["color_scheme"],  # type: ignore[arg-type]
        display_currency=prefs["display_currency"],  # type: ignore[arg-type]
        cost_basis_method=prefs["cost_basis_method"],  # type: ignore[arg-type]
        include_accrued_interest=bool(prefs["include_accrued_interest"]),
        quote_refresh_seconds=int(prefs["quote_refresh_seconds"]),  # type: ignore[arg-type]
        default_history_range=prefs["default_history_range"],  # type: ignore[arg-type]
        default_allocation_tab=prefs["default_allocation_tab"],  # type: ignore[arg-type]
        default_benchmark_symbol=str(prefs["default_benchmark_symbol"]),
        onboarding_broker_done=onboarding["onboarding_broker_done"],
        onboarding_completed=onboarding["onboarding_completed"],
        ai_provider=ai["provider"],
        ai_model=ai["model"],
        ai_base_url=ai["base_url"] if current_user.is_admin else "",
        ai_api_key_configured=has_key,
        ai_api_key_masked=_mask_key(ai["api_key"]) if current_user.is_admin else "",
        gemini_api_key_configured=has_key,
    )


@router.put("", response_model=AppSettingsResponse)
def update_app_settings(
    payload: AppSettingsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    effective_user: User = Depends(get_effective_user),
):
    updates = payload.model_dump(exclude_unset=True)
    # Cost basis method is strictly locked to FIFO
    if "cost_basis_method" in updates:
        updates["cost_basis_method"] = "FIFO"
    # Normalize legacy gemini_api_key into ai_api_key
    if "gemini_api_key" in updates and updates["gemini_api_key"] is not None:
        if "ai_api_key" not in updates or not updates["ai_api_key"]:
            updates["ai_api_key"] = updates["gemini_api_key"]

    # Non-admin users may only modify per-user preference keys (prevent global setting overwrite)
    global_keys = [k for k, v in updates.items() if v is not None and k not in USER_SCOPED_SETTING_KEYS]
    if global_keys and not current_user.is_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="僅管理員可修改全站系統設定",
        )

    for key, val in updates.items():
        if val is None:
            continue
        if isinstance(val, bool):
            str_val = "true" if val else "false"
        else:
            str_val = str(val).strip()
        storage_key = f"user:{effective_user.id}:{key}" if key in USER_SCOPED_SETTING_KEYS else key
        row = db.query(AppSetting).filter(AppSetting.key == storage_key).first()
        if row:
            row.value = str_val
        else:
            db.add(AppSetting(key=storage_key, value=str_val))
    db.commit()
    return get_app_settings(db=db, current_user=current_user, effective_user=effective_user)


@router.post("/test-ai", response_model=AITestResponse)
def test_ai_connection(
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
            message="尚未設定您的 AI API Key，請先填入並儲存後再測試。",
        )
    ok, msg = test_ai_provider_connection(
        provider=ai["provider"],
        api_key=ai["api_key"],
        model=ai["model"],
        base_url=ai["base_url"],
    )
    return AITestResponse(ok=ok, provider=ai["provider"], model=ai["model"], message=msg)


@router.get("/export")
def export_backup(
    format: str = Query(default="json", pattern="^(json|csv)$"),
    db: Session = Depends(get_db),
    effective_user: User = Depends(get_effective_user),
):
    accounts = (
        db.query(Account)
        .filter(Account.user_id == effective_user.id)
        .order_by(Account.id.asc())
        .all()
    )
    acct_ids = [a.id for a in accounts]
    acct_map = {a.id: a.name for a in accounts}
    txs = (
        db.query(Transaction)
        .filter(Transaction.account_id.in_(acct_ids))
        .order_by(Transaction.trade_date.asc(), Transaction.id.asc())
        .all()
        if acct_ids
        else []
    )
    divs = (
        db.query(Dividend)
        .filter(Dividend.account_id.in_(acct_ids))
        .order_by(Dividend.pay_date.asc(), Dividend.id.asc())
        .all()
        if acct_ids
        else []
    )

    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")

    if format == "csv":
        rows = []
        for t in txs:
            rows.append(
                {
                    "account_name": _csv_safe(acct_map.get(t.account_id, "")),
                    "trade_date": t.trade_date.isoformat(),
                    "tx_type": t.tx_type,
                    "market": t.market,
                    "symbol": t.symbol,
                    "name": _csv_safe(t.name or ""),
                    "is_etf": t.is_etf,
                    "quantity": t.quantity,
                    "price": t.price,
                    "currency": t.currency,
                    "fx_rate": t.fx_rate,
                    "fee": t.fee,
                    "tax": t.tax,
                    "actual_twd_amount": t.actual_twd_amount if t.actual_twd_amount is not None else "",
                    "margin_ratio": t.margin_ratio if t.margin_ratio is not None else "",
                    "self_funded_amount": t.self_funded_amount if t.self_funded_amount is not None else "",
                    "loan_amount": t.loan_amount if t.loan_amount is not None else "",
                    "interest_rate": t.interest_rate if t.interest_rate is not None else "",
                    "collateral_haircut": t.collateral_haircut if t.collateral_haircut is not None else "",
                    "target_symbol": t.target_symbol or "",
                    "target_name": _csv_safe(t.target_name or ""),
                    "note": _csv_safe(t.note or ""),
                }
            )
        for d in divs:
            rows.append(
                {
                    "account_name": _csv_safe(acct_map.get(d.account_id, "")),
                    "trade_date": d.pay_date.isoformat(),
                    "tx_type": "CASH_DIVIDEND" if d.dividend_type == "CASH" else "STOCK_DIVIDEND",
                    "market": d.market,
                    "symbol": d.symbol,
                    "name": _csv_safe(d.name or ""),
                    "is_etf": False,
                    "quantity": d.stock_shares if d.dividend_type == "STOCK" else 1,
                    "price": d.gross_amount if d.dividend_type == "CASH" else 0,
                    "currency": d.currency,
                    "fx_rate": d.fx_rate,
                    "fee": 0,
                    "tax": d.tax_amount,
                    "actual_twd_amount": d.net_amount_twd if d.dividend_type == "CASH" else "",
                    "margin_ratio": "",
                    "self_funded_amount": "",
                    "loan_amount": "",
                    "interest_rate": "",
                    "collateral_haircut": "",
                    "target_symbol": "",
                    "target_name": "",
                    "note": _csv_safe(d.note or ""),
                }
            )
        df = pd.DataFrame(rows)
        buf = io.StringIO()
        df.to_csv(buf, index=False)
        return Response(
            content=buf.getvalue().encode("utf-8-sig"),
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="portfolio_backup_{stamp}.csv"'},
        )

    payload = {
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "accounts": [
            {
                "id": a.id,
                "name": a.name,
                "account_type": a.account_type,
                "currency": a.currency,
                "tw_fee_rate": a.tw_fee_rate,
                "tw_fee_discount": a.tw_fee_discount,
                "tw_min_fee": a.tw_min_fee,
                "tw_odd_lot_min_fee": a.tw_odd_lot_min_fee,
                "tw_tax_rate": a.tw_tax_rate,
                "tw_etf_tax_rate": a.tw_etf_tax_rate,
                "us_fee_rate": a.us_fee_rate,
                "us_min_fee": a.us_min_fee,
                "us_fee_free": a.us_fee_free,
                "us_dividend_tax_rate": a.us_dividend_tax_rate,
                "default_margin_rate": a.default_margin_rate,
                "default_pledge_rate": a.default_pledge_rate,
                "maintenance_alert_threshold": a.maintenance_alert_threshold,
                "note": a.note,
            }
            for a in accounts
        ],
        "transactions": [
            {
                "id": t.id,
                "account_name": acct_map.get(t.account_id, ""),
                "trade_date": t.trade_date.isoformat(),
                "tx_type": t.tx_type,
                "market": t.market,
                "symbol": t.symbol,
                "name": t.name,
                "is_etf": t.is_etf,
                "quantity": t.quantity,
                "price": t.price,
                "currency": t.currency,
                "fx_rate": t.fx_rate,
                "fee": t.fee,
                "tax": t.tax,
                "actual_twd_amount": t.actual_twd_amount,
                "margin_ratio": t.margin_ratio,
                "self_funded_amount": t.self_funded_amount,
                "loan_amount": t.loan_amount,
                "interest_rate": t.interest_rate,
                "collateral_haircut": t.collateral_haircut,
                "target_symbol": t.target_symbol,
                "target_name": t.target_name,
                "note": t.note,
            }
            for t in txs
        ],
        "dividends": [
            {
                "id": d.id,
                "account_name": acct_map.get(d.account_id, ""),
                "pay_date": d.pay_date.isoformat(),
                "dividend_type": d.dividend_type,
                "market": d.market,
                "symbol": d.symbol,
                "name": d.name,
                "currency": d.currency,
                "gross_amount": d.gross_amount,
                "tax_amount": d.tax_amount,
                "net_amount": d.net_amount,
                "fx_rate": d.fx_rate,
                "net_amount_twd": d.net_amount_twd,
                "stock_shares": d.stock_shares,
                "note": d.note,
            }
            for d in divs
        ],
    }
    return Response(
        content=json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"),
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="portfolio_backup_{stamp}.json"'},
    )


@router.get("/export-holdings")
def export_current_holdings(
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    """Export current open holdings as a clean, easy-to-read UTF-8 CSV."""
    from app.routers.portfolio import get_portfolio_summary

    summary = get_portfolio_summary(
        background_tasks=background_tasks,
        force_refresh=False,
        db=db,
        provider=provider,
        effective_user=effective_user,
    )

    columns = [
        "市場",
        "代號",
        "公司名稱",
        "部位",
        "券商",
        "股數",
        "幣別",
        "買進均價",
        "現價",
        "即時市值(台幣)",
        "未實現損益(台幣)",
        "報酬率(%)",
        "權重(%)",
    ]
    rows = []
    sorted_holdings = sorted(summary.holdings, key=lambda h: h.market_value_twd, reverse=True)
    for h in sorted_holdings:
        qty = int(h.quantity) if float(h.quantity).is_integer() else round(float(h.quantity), 4)
        rows.append(
            {
                "市場": "台股" if h.market == "TW" else "美股",
                "代號": _csv_safe(h.symbol),
                "公司名稱": _csv_safe(h.name or h.symbol),
                "部位": "融資" if h.position_type == "MARGIN" else "現股",
                "券商": _csv_safe(h.account_name),
                "股數": qty,
                "幣別": h.currency,
                "買進均價": round(float(h.avg_cost_orig), 4),
                "現價": round(float(h.current_price), 2),
                "即時市值(台幣)": round(float(h.market_value_twd)),
                "未實現損益(台幣)": round(float(h.unrealized_pnl_twd)),
                "報酬率(%)": round(float(h.unrealized_return_pct), 2),
                "權重(%)": round(float(h.weight_pct), 2),
            }
        )

    df = pd.DataFrame(rows, columns=columns)
    buf = io.StringIO()
    df.to_csv(buf, index=False)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    return Response(
        content=buf.getvalue().encode("utf-8-sig"),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="current_holdings_{stamp}.csv"'},
    )


@router.post("/restore", response_model=RestoreBackupResponse)
async def restore_backup(
    file: UploadFile = File(...),
    replace_existing: bool = Query(default=False),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    """Restore accounts, transactions, and dividends for the effective user from an exported JSON backup."""
    from app.routers.transactions import _validate_accounting_integrity

    max_bytes = get_settings().max_upload_bytes
    raw = await file.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"檔案大小超過上限（{max_bytes // (1024 * 1024)} MB）",
        )
    try:
        payload = json.loads(raw.decode("utf-8-sig"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"無法解析 JSON 備份檔：{exc}") from exc

    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="備份檔格式無效，應為 JSON 物件")

    raw_accounts = payload.get("accounts") or []
    raw_txs = payload.get("transactions") or []
    raw_divs = payload.get("dividends") or []
    if not isinstance(raw_accounts, list) or not isinstance(raw_txs, list) or not isinstance(raw_divs, list):
        raise HTTPException(status_code=400, detail="備份檔缺少 accounts / transactions / dividends 陣列欄位")

    def _safe_float(val: object, field_name: str, default: float = 0.0, allow_none: bool = False):
        if val is None or val == "":
            return None if allow_none else default
        try:
            num = float(val)  # type: ignore[arg-type]
        except (TypeError, ValueError) as exc:
            raise ValueError(f"{field_name} 數值格式錯誤") from exc
        if num != num or num in (float("inf"), float("-inf")):
            raise ValueError(f"{field_name} 數值不可為 NaN/Infinity")
        return num

    existing_accts = {
        a.name: a
        for a in db.query(Account).filter(Account.user_id == effective_user.id).all()
    }

    if replace_existing and existing_accts:
        acct_ids = [a.id for a in existing_accts.values()]
        db.query(Transaction).filter(Transaction.account_id.in_(acct_ids)).delete(synchronize_session=False)
        db.query(Dividend).filter(Dividend.account_id.in_(acct_ids)).delete(synchronize_session=False)

    restored_accts = 0
    try:
        for idx, a in enumerate(raw_accounts, start=1):
            if not isinstance(a, dict):
                raise ValueError(f"第 {idx} 筆帳戶格式錯誤")
            name = str(a.get("name") or "").strip()
            if not name:
                continue
            acct_type = str(a.get("account_type") or "TW_BROKER").upper()
            if acct_type not in VALID_ACCOUNT_TYPES:
                raise ValueError(f"第 {idx} 筆帳戶類型無效：{acct_type}")
            acct_cur = str(a.get("currency") or "TWD").upper()
            if acct_cur not in ("TWD", "USD"):
                raise ValueError(f"第 {idx} 筆帳戶幣別無效：{acct_cur}")

            if name in existing_accts:
                acct = existing_accts[name]
                for fld in (
                    "tw_fee_rate",
                    "tw_fee_discount",
                    "tw_min_fee",
                    "tw_odd_lot_min_fee",
                    "us_fee_rate",
                    "us_min_fee",
                    "us_dividend_tax_rate",
                    "default_margin_rate",
                    "default_pledge_rate",
                    "maintenance_alert_threshold",
                ):
                    if fld in a and a[fld] is not None:
                        val = _safe_float(a[fld], fld)
                        if val < 0:
                            raise ValueError(f"帳戶「{name}」欄位 {fld} 不可為負數")
                        setattr(acct, fld, val)
                if "us_fee_free" in a and a["us_fee_free"] is not None:
                    acct.us_fee_free = bool(a["us_fee_free"])
                if "note" in a:
                    acct.note = a["note"]
                # Always enforce statutory Taiwan transaction tax rates
                acct.tw_tax_rate = 0.003
                acct.tw_etf_tax_rate = 0.001
            else:
                acct = Account(
                    user_id=effective_user.id,
                    name=name,
                    account_type=acct_type,
                    currency=acct_cur,
                    tw_fee_rate=_safe_float(a.get("tw_fee_rate"), "tw_fee_rate", 0.001425),
                    tw_fee_discount=_safe_float(a.get("tw_fee_discount"), "tw_fee_discount", 0.28),
                    tw_min_fee=_safe_float(a.get("tw_min_fee"), "tw_min_fee", 20.0),
                    tw_odd_lot_min_fee=_safe_float(a.get("tw_odd_lot_min_fee"), "tw_odd_lot_min_fee", 1.0),
                    tw_tax_rate=0.003,
                    tw_etf_tax_rate=0.001,
                    us_fee_rate=_safe_float(a.get("us_fee_rate"), "us_fee_rate", 0.0),
                    us_min_fee=_safe_float(a.get("us_min_fee"), "us_min_fee", 0.0),
                    us_fee_free=bool(a.get("us_fee_free", True)),
                    us_dividend_tax_rate=_safe_float(a.get("us_dividend_tax_rate"), "us_dividend_tax_rate", 0.30),
                    default_margin_rate=_safe_float(a.get("default_margin_rate"), "default_margin_rate", 0.0625),
                    default_pledge_rate=_safe_float(a.get("default_pledge_rate"), "default_pledge_rate", 0.025),
                    maintenance_alert_threshold=_safe_float(a.get("maintenance_alert_threshold"), "maintenance_alert_threshold", 150.0),
                    note=a.get("note"),
                )
                db.add(acct)
                db.flush()
                existing_accts[name] = acct
                restored_accts += 1

        default_acct = get_or_create_default_account(db, effective_user.id, commit=False)
        existing_accts.setdefault(default_acct.name, default_acct)

        restored_txs = 0
        for idx, t in enumerate(raw_txs, start=1):
            if not isinstance(t, dict):
                raise ValueError(f"第 {idx} 筆交易格式錯誤")
            try:
                td = date.fromisoformat(str(t["trade_date"]))
            except Exception as exc:
                raise ValueError(f"第 {idx} 筆交易日期格式錯誤") from exc
            tx_type = str(t.get("tx_type", "BUY")).upper()
            if tx_type not in VALID_TX_TYPES:
                raise ValueError(f"第 {idx} 筆交易類型無效：{tx_type}")
            mkt = str(t.get("market", "TW")).upper()
            if mkt not in ("TW", "US"):
                raise ValueError(f"第 {idx} 筆交易市場無效：{mkt}")
            cur = str(t.get("currency", "TWD")).upper()
            if cur not in ("TWD", "USD"):
                raise ValueError(f"第 {idx} 筆交易幣別無效：{cur}")
            sym = normalize_symbol(str(t.get("symbol", "")))
            if not sym:
                raise ValueError(f"第 {idx} 筆交易缺少股票代號")
            qty = _safe_float(t.get("quantity"), f"第 {idx} 筆交易股數", 0.0)
            loan_amt = _safe_float(t.get("loan_amount"), f"第 {idx} 筆交易借款金額", allow_none=True)
            if not (tx_type == "PLEDGE_RELEASE" and qty == 0 and (loan_amt or 0.0) > 0):
                if qty <= 0:
                    raise ValueError(f"第 {idx} 筆交易股數必須大於 0")
            price = _safe_float(t.get("price"), f"第 {idx} 筆交易單價", 0.0)
            fee = _safe_float(t.get("fee"), f"第 {idx} 筆交易手續費", 0.0)
            tax = _safe_float(t.get("tax"), f"第 {idx} 筆交易稅金", 0.0)
            fx = _safe_float(t.get("fx_rate"), f"第 {idx} 筆交易匯率", 1.0)
            if price < 0 or fee < 0 or tax < 0 or fx <= 0:
                raise ValueError(f"第 {idx} 筆交易金額、費用或匯率數值不合法")

            acct = existing_accts.get(str(t.get("account_name") or "").strip(), default_acct)
            db.add(
                Transaction(
                    account_id=acct.id,
                    trade_date=td,
                    tx_type=tx_type,
                    market=mkt,
                    symbol=sym,
                    name=t.get("name"),
                    is_etf=bool(t.get("is_etf", False)),
                    quantity=qty,
                    price=price,
                    currency=cur,
                    fx_rate=fx,
                    fee=fee,
                    tax=tax,
                    actual_twd_amount=_safe_float(t.get("actual_twd_amount"), "actual_twd_amount", allow_none=True),
                    margin_ratio=_safe_float(t.get("margin_ratio"), "margin_ratio", allow_none=True),
                    self_funded_amount=_safe_float(t.get("self_funded_amount"), "self_funded_amount", allow_none=True),
                    loan_amount=loan_amt,
                    interest_rate=_safe_float(t.get("interest_rate"), "interest_rate", allow_none=True),
                    collateral_haircut=_safe_float(t.get("collateral_haircut"), "collateral_haircut", allow_none=True),
                    target_symbol=normalize_symbol(str(t["target_symbol"])) if t.get("target_symbol") else None,
                    target_name=t.get("target_name"),
                    note=t.get("note"),
                )
            )
            restored_txs += 1

        restored_divs = 0
        for idx, d in enumerate(raw_divs, start=1):
            if not isinstance(d, dict):
                raise ValueError(f"第 {idx} 筆股利格式錯誤")
            try:
                pd_date = date.fromisoformat(str(d["pay_date"]))
            except Exception as exc:
                raise ValueError(f"第 {idx} 筆股利日期格式錯誤") from exc
            div_type = str(d.get("dividend_type", "CASH")).upper()
            if div_type not in ("CASH", "STOCK"):
                raise ValueError(f"第 {idx} 筆股利類型無效：{div_type}")
            mkt = str(d.get("market", "TW")).upper()
            cur = str(d.get("currency", "TWD")).upper()
            sym = normalize_symbol(str(d.get("symbol", "")))
            if not sym:
                raise ValueError(f"第 {idx} 筆股利缺少股票代號")
            acct = existing_accts.get(str(d.get("account_name") or "").strip(), default_acct)
            db.add(
                Dividend(
                    account_id=acct.id,
                    pay_date=pd_date,
                    dividend_type=div_type,
                    market=mkt if mkt in ("TW", "US") else "TW",
                    symbol=sym,
                    name=d.get("name"),
                    currency=cur if cur in ("TWD", "USD") else "TWD",
                    gross_amount=_safe_float(d.get("gross_amount"), "gross_amount", 0.0),
                    tax_amount=_safe_float(d.get("tax_amount"), "tax_amount", 0.0),
                    net_amount=_safe_float(d.get("net_amount"), "net_amount", 0.0),
                    fx_rate=_safe_float(d.get("fx_rate"), "fx_rate", 1.0),
                    net_amount_twd=_safe_float(d.get("net_amount_twd"), "net_amount_twd", 0.0),
                    stock_shares=_safe_float(d.get("stock_shares"), "stock_shares", 0.0),
                    note=d.get("note"),
                )
            )
            restored_divs += 1

        db.flush()
        _validate_accounting_integrity(db, effective_user.id, provider=provider)
    except HTTPException:
        db.rollback()
        raise
    except ValueError as exc:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    db.commit()
    return RestoreBackupResponse(
        restored_accounts=restored_accts,
        restored_transactions=restored_txs,
        restored_dividends=restored_divs,
        message=f"還原成功：匯入 {restored_txs} 筆交易、{restored_divs} 筆股利紀錄",
    )
