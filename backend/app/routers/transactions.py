import asyncio
import logging
import os
from datetime import date
from typing import List, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, Query, Request, UploadFile, status
from fastapi.responses import Response
from sqlalchemy.orm import Session

from app.auth import check_rate_limit, get_current_user, get_effective_user
from app.config import get_settings
from app.database import SessionLocal, get_db
from app.models import Account, AppSetting, Dividend, Transaction, User
from app.routers.accounts import get_default_account_or_none, require_default_account
from app.routers.settings import VALID_TX_TYPES, get_effective_ai_config
from app.schemas import (
    AICommitRequest,
    AIParseResponse,
    DividendCreate,
    DividendRead,
    DividendUpdate,
    ImportCommitResponse,
    ImportPreviewResponse,
    TransactionBulkUpdate,
    TransactionBulkUpdateResponse,
    TransactionCreate,
    TransactionRead,
    TransactionUpdate,
)
from app.services.accounting import (
    AccountingError,
    calculate_fee_and_tax,
    compute_accounting_state,
    floor_twd,
    normalize_symbol,
)
from app.services.ai_importer import UploadItem, parse_arbitrary_table
from app.services.dividend_sync import sync_dividends_from_market
from app.services.importer import (
    generate_template_csv,
    generate_template_xlsx,
    parse_upload_dataframe,
    validate_import_rows,
)
from app.services.market_data import (
    MarketDataProvider,
    get_market_data_provider,
    resolve_known_company_name,
)
from app.services.portfolio_builder import (
    orm_to_account_configs,
    orm_to_dividend_records,
    orm_to_tx_records,
    today_taipei,
)
from app.services.splits import load_splits_and_ref_closes, normalize_records_for_splits

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/transactions", tags=["transactions"])


async def _read_upload_limited(upload: UploadFile, max_bytes: Optional[int] = None) -> bytes:
    limit = max_bytes if max_bytes is not None else get_settings().max_upload_bytes
    data = await upload.read(limit + 1)
    if len(data) > limit:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"檔案大小超過上限（{limit // (1024 * 1024)} MB）",
        )
    return data


def _safe_sync_dividends(db: Session, provider: MarketDataProvider, user_id: int) -> None:
    try:
        sync_dividends_from_market(db, provider, user_id=user_id)
    except Exception as exc:
        db.rollback()
        logger.warning("Dividend sync failed after transaction change (user_id=%s): %s", user_id, exc)


def _run_dividend_sync_bg(provider: MarketDataProvider, user_id: int) -> None:
    bg_db = SessionLocal()
    try:
        sync_dividends_from_market(bg_db, provider, user_id=user_id)
    except Exception as exc:
        bg_db.rollback()
        logger.warning("Background dividend sync failed (user_id=%s): %s", user_id, exc)
    finally:
        bg_db.close()


def _schedule_dividend_sync(
    background_tasks: Optional[BackgroundTasks],
    db: Session,
    provider: MarketDataProvider,
    user_id: int,
) -> None:
    """Run dividend sync in background after HTTP response in runtime; sync directly in pytest."""
    if os.environ.get("PYTEST_CURRENT_TEST") or background_tasks is None:
        _safe_sync_dividends(db, provider, user_id)
        return
    background_tasks.add_task(_run_dividend_sync_bg, provider, user_id)


def _user_accounts(db: Session, user_id: int) -> List[Account]:
    return db.query(Account).filter(Account.user_id == user_id).order_by(Account.id.asc()).all()


def _validate_accounting_integrity(
    db: Session,
    user_id: int,
    provider: Optional[MarketDataProvider] = None,
) -> None:
    """Run strict FIFO + lock validation scoped to a single user (before commit)."""
    user_accts = _user_accounts(db, user_id)
    acct_ids = [a.id for a in user_accts]
    if not acct_ids:
        return
    accounts = orm_to_account_configs(user_accts)
    txs = orm_to_tx_records(db.query(Transaction).filter(Transaction.account_id.in_(acct_ids)).all())
    divs = orm_to_dividend_records(db.query(Dividend).filter(Dividend.account_id.in_(acct_ids)).all())
    if txs:
        today = today_taipei()
        splits_map, ref_closes = load_splits_and_ref_closes(db, provider, txs, as_of_date=today)
        txs, divs = normalize_records_for_splits(
            txs, divs, splits_map, ref_closes=ref_closes, as_of_date=today
        )
    try:
        compute_accounting_state(accounts, txs, divs, strict=True)
    except AccountingError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("", response_model=List[TransactionRead])
def list_transactions(
    account_id: Optional[int] = Query(default=None),
    symbol: Optional[str] = Query(default=None),
    tx_type: Optional[str] = Query(default=None),
    market: Optional[str] = Query(default=None),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    user_accts = _user_accounts(db, effective_user.id)
    acct_ids = [a.id for a in user_accts]
    if not acct_ids:
        return []
    q = db.query(Transaction).filter(Transaction.account_id.in_(acct_ids))
    if account_id is not None:
        q = q.filter(Transaction.account_id == account_id)
    if symbol:
        q = q.filter(Transaction.symbol == normalize_symbol(symbol))
    if tx_type:
        q = q.filter(Transaction.tx_type == tx_type.upper())
    if market:
        q = q.filter(Transaction.market == market.upper())

    txs = q.order_by(Transaction.trade_date.desc(), Transaction.id.desc()).all()

    # Automatically enrich and cache missing company names (when name is blank or equals symbol)
    missing_pairs = list(
        {
            (normalize_symbol(t.symbol), (t.market or "TW").upper())
            for t in txs
            if not (t.name or "").strip() or (t.name or "").strip().upper() == normalize_symbol(t.symbol)
        }
    )
    resolved_names = provider.resolve_company_names(missing_pairs) if missing_pairs else {}
    dirty = False
    if resolved_names:
        for t in txs:
            norm = normalize_symbol(t.symbol)
            if (not (t.name or "").strip() or (t.name or "").strip().upper() == norm) and norm in resolved_names:
                t.name = resolved_names[norm]
                dirty = True
        if dirty:
            try:
                db.commit()
            except Exception:
                db.rollback()

    acct_map = {a.id: a.name for a in user_accts}
    result = []
    for t in txs:
        item = TransactionRead.model_validate(t)
        item.account_name = acct_map.get(t.account_id, "")
        result.append(item)
    return result


@router.post("", response_model=TransactionRead, status_code=status.HTTP_201_CREATED)
def create_transaction(
    payload: TransactionCreate,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    if payload.account_id is not None:
        account = (
            db.query(Account)
            .filter(Account.id == payload.account_id, Account.user_id == effective_user.id)
            .first()
        )
        if not account:
            raise HTTPException(status_code=404, detail="找不到指定帳戶")
    else:
        account = require_default_account(db, effective_user.id)

    acct_cfg = orm_to_account_configs([account])[account.id]
    auto_fee, auto_tax = calculate_fee_and_tax(
        acct_cfg,
        payload.tx_type,
        payload.market.upper(),
        payload.quantity,
        payload.price,
        is_etf=payload.is_etf,
    )
    fee = payload.fee if payload.fee is not None else auto_fee
    tax = payload.tax if payload.tax is not None else auto_tax

    norm_sym = normalize_symbol(payload.symbol)
    raw_name = (payload.name or "").strip()
    resolved_name = raw_name if (raw_name and raw_name.upper() != norm_sym) else (resolve_known_company_name(norm_sym) or norm_sym)

    norm_target_sym = normalize_symbol(payload.target_symbol) if (payload.target_symbol or "").strip() else None
    raw_target_name = (payload.target_name or "").strip()
    resolved_target_name = (
        (raw_target_name if (raw_target_name and raw_target_name.upper() != norm_target_sym) else (resolve_known_company_name(norm_target_sym) or norm_target_sym))
        if norm_target_sym
        else None
    )

    cur = payload.currency.upper()
    if cur == "USD":
        fx_rate = (
            payload.fx_rate
            if (payload.fx_rate is not None and payload.fx_rate > 0)
            else round(provider.get_fx_rate_for_date(db, payload.trade_date), 4)
        )
    else:
        fx_rate = 1.0

    tx = Transaction(
        account_id=account.id,
        trade_date=payload.trade_date,
        tx_type=payload.tx_type,
        market=payload.market.upper(),
        symbol=norm_sym,
        name=resolved_name,
        is_etf=payload.is_etf,
        quantity=payload.quantity,
        price=payload.price,
        currency=cur,
        fx_rate=fx_rate,
        fee=fee,
        tax=tax,
        actual_twd_amount=payload.actual_twd_amount,
        margin_ratio=payload.margin_ratio,
        self_funded_amount=payload.self_funded_amount,
        loan_amount=payload.loan_amount,
        interest_rate=payload.interest_rate,
        collateral_haircut=payload.collateral_haircut,
        target_symbol=norm_target_sym,
        target_name=resolved_target_name,
        note=payload.note,
    )
    db.add(tx)
    db.flush()
    try:
        _validate_accounting_integrity(db, effective_user.id, provider=provider)
    except HTTPException:
        db.rollback()
        raise

    db.commit()
    db.refresh(tx)
    _schedule_dividend_sync(background_tasks, db, provider, effective_user.id)
    out = TransactionRead.model_validate(tx)
    out.account_name = account.name
    return out


@router.put("/bulk", response_model=TransactionBulkUpdateResponse)
def bulk_update_transactions(
    payload: TransactionBulkUpdate,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    """Atomically bulk-update selected transactions (broker, fee/tax recalc or override, rates, haircut, note)."""
    user_accts = _user_accounts(db, effective_user.id)
    acct_map = {a.id: a for a in user_accts}
    user_acct_ids = list(acct_map.keys())
    if not user_acct_ids:
        raise HTTPException(status_code=404, detail="找不到帳戶資料")

    if payload.account_id is not None and payload.account_id not in acct_map:
        raise HTTPException(status_code=404, detail="找不到指定券商帳戶")

    unique_ids = list(dict.fromkeys(payload.transaction_ids))
    txs = (
        db.query(Transaction)
        .filter(Transaction.id.in_(unique_ids), Transaction.account_id.in_(user_acct_ids))
        .all()
    )
    if not txs:
        raise HTTPException(status_code=404, detail="找不到符合條件的交易紀錄")

    acct_configs = orm_to_account_configs(user_accts)

    for tx in txs:
        broker_changed = payload.account_id is not None
        if broker_changed:
            tx.account_id = payload.account_id

        cfg = acct_configs.get(tx.account_id)

        # Changing broker automatically applies ALL of that broker's fee, statutory tax, and interest rate settings
        # (unless the caller explicitly provides a manual override).
        if broker_changed or payload.recalculate_fee_tax:
            if cfg:
                auto_fee, auto_tax = calculate_fee_and_tax(
                    cfg,
                    tx.tx_type,
                    (tx.market or "TW").upper(),
                    tx.quantity,
                    tx.price,
                    is_etf=bool(tx.is_etf),
                )
                tx.fee = payload.fee if (not payload.recalculate_fee_tax and payload.fee is not None) else auto_fee
                tx.tax = payload.tax if (not payload.recalculate_fee_tax and payload.tax is not None) else auto_tax
                tx.actual_twd_amount = None
                if payload.interest_rate is None:
                    if tx.tx_type == "MARGIN_BUY":
                        tx.interest_rate = cfg.default_margin_rate
                    elif tx.tx_type == "PLEDGE_SET":
                        tx.interest_rate = cfg.default_pledge_rate
        else:
            if payload.fee is not None:
                tx.fee = payload.fee
                tx.actual_twd_amount = None
            if payload.tax is not None:
                tx.tax = payload.tax
                tx.actual_twd_amount = None

        if payload.interest_rate is not None and tx.tx_type in ("MARGIN_BUY", "PLEDGE_SET"):
            tx.interest_rate = payload.interest_rate

        if payload.collateral_haircut is not None and tx.tx_type == "COLLATERAL_SET":
            tx.collateral_haircut = payload.collateral_haircut

        if payload.clear_note:
            tx.note = ""
        elif payload.note is not None:
            tx.note = payload.note

    db.flush()
    try:
        _validate_accounting_integrity(db, effective_user.id, provider=provider)
    except HTTPException:
        db.rollback()
        raise

    db.commit()
    _schedule_dividend_sync(background_tasks, db, provider, effective_user.id)
    return TransactionBulkUpdateResponse(
        updated_count=len(txs),
        message=f"已批量更新 {len(txs)} 筆交易紀錄，並同步重算持倉與績效",
    )


@router.put("/{tx_id}", response_model=TransactionRead)
def update_transaction(
    tx_id: int,
    payload: TransactionUpdate,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    user_acct_ids = [a.id for a in _user_accounts(db, effective_user.id)]
    tx = (
        db.query(Transaction)
        .filter(Transaction.id == tx_id, Transaction.account_id.in_(user_acct_ids))
        .first()
        if user_acct_ids
        else None
    )
    if not tx:
        raise HTTPException(status_code=404, detail="找不到指定交易紀錄")

    updates = payload.model_dump(exclude_unset=True)
    if "account_id" in updates and updates["account_id"] is not None:
        if updates["account_id"] not in user_acct_ids:
            raise HTTPException(status_code=404, detail="找不到指定帳戶")
    if "symbol" in updates and updates["symbol"]:
        updates["symbol"] = normalize_symbol(updates["symbol"])
        if "name" not in updates or not (updates.get("name") or "").strip():
            updates["name"] = resolve_known_company_name(updates["symbol"]) or updates["symbol"]
    if "target_symbol" in updates:
        raw_ts = (updates["target_symbol"] or "").strip()
        if raw_ts:
            updates["target_symbol"] = normalize_symbol(raw_ts)
            if "target_name" not in updates or not (updates.get("target_name") or "").strip():
                updates["target_name"] = resolve_known_company_name(updates["target_symbol"]) or updates["target_symbol"]
        else:
            updates["target_symbol"] = None
            updates["target_name"] = None
    if "market" in updates and updates["market"]:
        updates["market"] = updates["market"].upper()
    if "currency" in updates and updates["currency"]:
        updates["currency"] = updates["currency"].upper()

    for field, val in updates.items():
        if field in ("fx_rate", "fee", "tax") and val is None:
            continue
        setattr(tx, field, val)

    if not (tx.tx_type == "PLEDGE_RELEASE" and (tx.loan_amount or 0.0) > 0) and tx.quantity <= 0:
        raise HTTPException(status_code=422, detail="股數必須大於 0")

    # Clear stale actual_twd_amount if broker or trade notional/fee/tax inputs changed without explicit override
    if (
        any(k in updates for k in ("account_id", "quantity", "price", "currency", "tx_type", "fee", "tax"))
        and "actual_twd_amount" not in updates
    ):
        tx.actual_twd_amount = None

    # Recalculate fee/tax using target broker config if trade inputs or broker changed without explicit override
    trade_inputs_changed = any(
        k in updates for k in ("account_id", "tx_type", "market", "quantity", "price", "is_etf")
    )
    if trade_inputs_changed and ("fee" not in updates or updates.get("fee") is None or "tax" not in updates or updates.get("tax") is None):
        target_acct = db.query(Account).filter(Account.id == tx.account_id).first()
        if target_acct:
            acct_cfg = orm_to_account_configs([target_acct])[target_acct.id]
            auto_fee, auto_tax = calculate_fee_and_tax(
                acct_cfg,
                tx.tx_type,
                tx.market.upper(),
                tx.quantity,
                tx.price,
                is_etf=bool(tx.is_etf),
            )
            if "fee" not in updates or updates.get("fee") is None:
                tx.fee = auto_fee
            if "tax" not in updates or updates.get("tax") is None:
                tx.tax = auto_tax

    # Auto-resolve historical FX rate if USD and trade_date/currency changed without explicit fx_rate
    if tx.currency == "USD" and ("fx_rate" not in updates or updates.get("fx_rate") is None):
        if "trade_date" in updates or "currency" in updates or not tx.fx_rate or tx.fx_rate <= 0:
            tx.fx_rate = round(provider.get_fx_rate_for_date(db, tx.trade_date), 4)
    elif tx.currency == "TWD":
        tx.fx_rate = 1.0

    db.flush()
    try:
        _validate_accounting_integrity(db, effective_user.id, provider=provider)
    except HTTPException:
        db.rollback()
        raise

    db.commit()
    db.refresh(tx)
    _schedule_dividend_sync(background_tasks, db, provider, effective_user.id)
    account = db.query(Account).filter(Account.id == tx.account_id).first()
    out = TransactionRead.model_validate(tx)
    out.account_name = account.name if account else ""
    return out


@router.delete("/all")
def delete_all_transactions(
    db: Session = Depends(get_db),
    effective_user: User = Depends(get_effective_user),
):
    """One-click clear all transactions and dividend records for the effective user."""
    user_acct_ids = [a.id for a in _user_accounts(db, effective_user.id)]
    if not user_acct_ids:
        return {"deleted_transactions": 0, "deleted_dividends": 0, "message": "目前沒有可清空的紀錄"}
    deleted_tx = (
        db.query(Transaction)
        .filter(Transaction.account_id.in_(user_acct_ids))
        .delete(synchronize_session=False)
    )
    deleted_div = (
        db.query(Dividend)
        .filter(Dividend.account_id.in_(user_acct_ids))
        .delete(synchronize_session=False)
    )
    db.commit()
    return {
        "deleted_transactions": deleted_tx,
        "deleted_dividends": deleted_div,
        "message": f"已清空 {deleted_tx} 筆交易與 {deleted_div} 筆股利紀錄",
    }


@router.delete("/{tx_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_transaction(
    tx_id: int,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    user_acct_ids = [a.id for a in _user_accounts(db, effective_user.id)]
    tx = (
        db.query(Transaction)
        .filter(Transaction.id == tx_id, Transaction.account_id.in_(user_acct_ids))
        .first()
        if user_acct_ids
        else None
    )
    if not tx:
        raise HTTPException(status_code=404, detail="找不到指定交易紀錄")
    db.delete(tx)
    db.flush()
    try:
        _validate_accounting_integrity(db, effective_user.id, provider=provider)
    except HTTPException:
        db.rollback()
        raise
    db.commit()
    _schedule_dividend_sync(background_tasks, db, provider, effective_user.id)
    return None


# ===== Dividend Endpoints =====
@router.post("/dividends/sync")
def sync_dividends(
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    """Automatically fetch cash dividends from market data based on holding dates."""
    result = sync_dividends_from_market(db, provider, user_id=effective_user.id)
    return {
        **result,
        "message": f"同步完成：新增 {result['added']} 筆、更新 {result['updated']} 筆、略過 {result['skipped']} 筆既有紀錄",
    }


@router.get("/dividends", response_model=List[DividendRead])
def list_dividends(
    account_id: Optional[int] = Query(default=None),
    symbol: Optional[str] = Query(default=None),
    db: Session = Depends(get_db),
    effective_user: User = Depends(get_effective_user),
):
    user_accts = _user_accounts(db, effective_user.id)
    acct_ids = [a.id for a in user_accts]
    if not acct_ids:
        return []
    q = db.query(Dividend).filter(Dividend.account_id.in_(acct_ids))
    if account_id is not None:
        q = q.filter(Dividend.account_id == account_id)
    if symbol:
        q = q.filter(Dividend.symbol == normalize_symbol(symbol))
    divs = q.order_by(Dividend.pay_date.desc(), Dividend.id.desc()).all()
    acct_map = {a.id: a.name for a in user_accts}
    result = []
    for d in divs:
        item = DividendRead.model_validate(d)
        if item.dividend_type == "CASH":
            item.net_amount_twd = floor_twd(item.net_amount_twd)
            if item.currency == "TWD":
                item.net_amount = floor_twd(item.net_amount)
        item.account_name = acct_map.get(d.account_id, "")
        result.append(item)
    return result


@router.post("/dividends", response_model=DividendRead, status_code=status.HTTP_201_CREATED)
def create_dividend(
    payload: DividendCreate,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    if payload.account_id is not None:
        account = (
            db.query(Account)
            .filter(Account.id == payload.account_id, Account.user_id == effective_user.id)
            .first()
        )
        if not account:
            raise HTTPException(status_code=404, detail="找不到指定帳戶")
    else:
        account = require_default_account(db, effective_user.id)

    cur = payload.currency.upper()
    if cur == "USD":
        fx = (
            payload.fx_rate
            if (payload.fx_rate is not None and payload.fx_rate > 0)
            else round(provider.get_fx_rate_for_date(db, payload.pay_date), 4)
        )
    else:
        fx = 1.0
    if payload.dividend_type == "CASH":
        gross = payload.gross_amount
        tax = (
            payload.tax_amount
            if payload.tax_amount is not None
            else (round(gross * account.us_dividend_tax_rate, 2) if payload.market.upper() == "US" else 0.0)
        )
        raw_net = payload.net_amount if payload.net_amount is not None else max(0.0, gross - tax)
        net = floor_twd(raw_net) if cur == "TWD" else round(raw_net, 2)
        raw_net_twd = payload.net_amount_twd if payload.net_amount_twd is not None else net * fx
        net_twd = floor_twd(raw_net_twd)
        stock_shares = 0.0
    else:
        gross = tax = net = net_twd = 0.0
        stock_shares = payload.stock_shares

    div = Dividend(
        account_id=account.id,
        pay_date=payload.pay_date,
        dividend_type=payload.dividend_type,
        market=payload.market.upper(),
        symbol=normalize_symbol(payload.symbol),
        name=(payload.name or "").strip() or normalize_symbol(payload.symbol),
        currency=cur,
        gross_amount=gross,
        tax_amount=tax,
        net_amount=net,
        fx_rate=fx,
        net_amount_twd=net_twd,
        stock_shares=stock_shares,
        note=payload.note,
    )
    db.add(div)
    db.commit()
    db.refresh(div)
    out = DividendRead.model_validate(div)
    out.account_name = account.name
    return out


@router.put("/dividends/{div_id}", response_model=DividendRead)
def update_dividend(
    div_id: int,
    payload: DividendUpdate,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    user_acct_ids = [a.id for a in _user_accounts(db, effective_user.id)]
    div = (
        db.query(Dividend)
        .filter(Dividend.id == div_id, Dividend.account_id.in_(user_acct_ids))
        .first()
        if user_acct_ids
        else None
    )
    if not div:
        raise HTTPException(status_code=404, detail="找不到指定股利紀錄")

    updates = payload.model_dump(exclude_unset=True)
    if "account_id" in updates:
        if updates["account_id"] is None or updates["account_id"] not in user_acct_ids:
            raise HTTPException(status_code=404, detail="找不到指定帳戶")
    if "symbol" in updates and updates["symbol"]:
        updates["symbol"] = normalize_symbol(updates["symbol"])
    if "market" in updates and updates["market"]:
        updates["market"] = updates["market"].upper()
    if "currency" in updates and updates["currency"]:
        updates["currency"] = updates["currency"].upper()
    for field, val in updates.items():
        if field == "fx_rate" and val is None:
            continue
        setattr(div, field, val)

    if div.currency == "USD" and ("fx_rate" not in updates or updates.get("fx_rate") is None):
        if "pay_date" in updates or "currency" in updates or not div.fx_rate or div.fx_rate <= 0:
            div.fx_rate = round(provider.get_fx_rate_for_date(db, div.pay_date), 4)
    elif div.currency == "TWD":
        div.fx_rate = 1.0

    if div.dividend_type == "CASH":
        if "net_amount" not in updates and ("gross_amount" in updates or "tax_amount" in updates):
            raw_net = max(0.0, div.gross_amount - div.tax_amount)
            div.net_amount = floor_twd(raw_net) if div.currency == "TWD" else round(raw_net, 2)
        elif div.currency == "TWD":
            div.net_amount = floor_twd(div.net_amount)
        if "net_amount_twd" not in updates:
            div.net_amount_twd = floor_twd(div.net_amount * (div.fx_rate if div.currency == "USD" else 1.0))
        else:
            div.net_amount_twd = floor_twd(div.net_amount_twd)

    db.flush()
    if div.dividend_type == "STOCK" or "dividend_type" in updates or "stock_shares" in updates or "account_id" in updates:
        try:
            _validate_accounting_integrity(db, effective_user.id, provider=provider)
        except HTTPException:
            db.rollback()
            raise

    db.commit()
    db.refresh(div)
    account = db.query(Account).filter(Account.id == div.account_id).first()
    out = DividendRead.model_validate(div)
    out.account_name = account.name if account else ""
    return out


@router.delete("/dividends/{div_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_dividend(
    div_id: int,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    user_acct_ids = [a.id for a in _user_accounts(db, effective_user.id)]
    div = (
        db.query(Dividend)
        .filter(Dividend.id == div_id, Dividend.account_id.in_(user_acct_ids))
        .first()
        if user_acct_ids
        else None
    )
    if not div:
        raise HTTPException(status_code=404, detail="找不到指定股利紀錄")
    was_stock = div.dividend_type == "STOCK"
    db.delete(div)
    db.flush()
    if was_stock:
        try:
            _validate_accounting_integrity(db, effective_user.id, provider=provider)
        except HTTPException:
            db.rollback()
            raise
    db.commit()
    return None


# ===== Batch Import Endpoints =====
@router.get("/import/template")
def download_import_template(
    format: str = Query(default="csv", pattern="^(csv|xlsx)$"),
    _: User = Depends(get_current_user),
):
    if format == "xlsx":
        content = generate_template_xlsx()
        return Response(
            content=content,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": 'attachment; filename="portfolio_import_template.xlsx"'},
        )
    content = generate_template_csv()
    return Response(
        content=content,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="portfolio_import_template.csv"'},
    )


@router.post("/import/preview", response_model=ImportPreviewResponse)
async def preview_import(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    effective_user: User = Depends(get_effective_user),
):
    content = await _read_upload_limited(file)
    try:
        df = parse_upload_dataframe(content, file.filename or "upload.csv")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"無法解析檔案：{exc}") from exc

    default_acct = require_default_account(db, effective_user.id)
    accounts = _user_accounts(db, effective_user.id)
    acct_configs = orm_to_account_configs(accounts)
    by_name = {a.name: acct_configs[a.id] for a in accounts}
    return validate_import_rows(df, by_name, default_account=acct_configs[default_acct.id])


@router.post("/import/commit", response_model=ImportCommitResponse)
async def commit_import(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    auto_create_accounts: bool = Query(default=True),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    content = await _read_upload_limited(file)
    try:
        df = parse_upload_dataframe(content, file.filename or "upload.csv")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"無法解析檔案：{exc}") from exc

    default_acct = get_default_account_or_none(db, effective_user.id)
    # Optionally auto-create missing accounts referenced in the file (scoped to effective_user)
    existing_accts = {a.name: a for a in _user_accounts(db, effective_user.id)}
    if auto_create_accounts and "account_name" in df.columns:
        for _, raw in df.iterrows():
            name = str(raw.get("account_name", "") or "").strip()
            if not name or name.lower() == "nan" or name in existing_accts:
                continue
            mkt = str(raw.get("market", "TW") or "TW").strip().upper()
            if mkt == "US":
                if "複委託" in name:
                    acct_type = "TW_SUB_BROKER"
                    fee_free = False
                    us_fee_rate = 0.0015
                    us_min_fee = 15.0
                else:
                    acct_type = "US_BROKER"
                    fee_free = True
                    us_fee_rate = 0.0
                    us_min_fee = 0.0
                currency = "USD"
            else:
                acct_type = "TW_BROKER"
                fee_free = False
                us_fee_rate = 0.0015
                us_min_fee = 15.0
                currency = "TWD"
            new_acct = Account(
                user_id=effective_user.id,
                name=name,
                account_type=acct_type,
                currency=currency,
                us_fee_free=fee_free,
                us_fee_rate=us_fee_rate,
                us_min_fee=us_min_fee,
            )
            db.add(new_acct)
            db.flush()
            existing_accts[name] = new_acct

    if default_acct is None:
        default_acct = next(iter(existing_accts.values()), None)
    if default_acct is None:
        raise HTTPException(
            status_code=400,
            detail="請先至「系統設定」建立至少一個券商與手續費參數，再匯入交易",
        )
    acct_configs = orm_to_account_configs(list(existing_accts.values()))
    by_name = {a.name: acct_configs[a.id] for a in existing_accts.values()}
    preview = validate_import_rows(df, by_name, default_account=acct_configs[default_acct.id])

    if preview.invalid_rows > 0:
        db.rollback()
        err_msgs = [f"第 {r.row_number} 列：{'; '.join(r.errors)}" for r in preview.rows if r.errors]
        raise HTTPException(
            status_code=400,
            detail=f"共有 {preview.invalid_rows} 列資料有誤，請修正後重試：" + " | ".join(err_msgs[:5]),
        )

    imported_tx = 0
    imported_div = 0

    for row in preview.rows:
        d = row.data
        acct_id = int(d["account_id"])  # type: ignore[arg-type]
        td = date.fromisoformat(str(d["trade_date"]))
        cur = str(d["currency"]).upper()
        fx_val = float(d["fx_rate"]) if d.get("fx_rate") else 0.0  # type: ignore[arg-type]
        if cur == "USD" and (fx_val <= 0 or d.get("fx_auto")):
            fx_val = round(provider.get_fx_rate_for_date(db, td), 4)
        elif cur != "USD":
            fx_val = 1.0
        if row.record_kind == "TRANSACTION":
            tx = Transaction(
                account_id=acct_id,
                trade_date=td,
                tx_type=str(d["tx_type"]),
                market=str(d["market"]),
                symbol=str(d["symbol"]),
                name=str(d["name"]),
                is_etf=bool(d["is_etf"]),
                quantity=float(d["quantity"]),  # type: ignore[arg-type]
                price=float(d["price"]),  # type: ignore[arg-type]
                currency=cur,
                fx_rate=fx_val,
                fee=float(d["fee"]),  # type: ignore[arg-type]
                tax=float(d["tax"]),  # type: ignore[arg-type]
                actual_twd_amount=d["actual_twd_amount"],  # type: ignore[arg-type]
                margin_ratio=d["margin_ratio"],  # type: ignore[arg-type]
                self_funded_amount=d["self_funded_amount"],  # type: ignore[arg-type]
                loan_amount=d["loan_amount"],  # type: ignore[arg-type]
                interest_rate=d["interest_rate"],  # type: ignore[arg-type]
                collateral_haircut=d["collateral_haircut"],  # type: ignore[arg-type]
                target_symbol=str(d["target_symbol"]) if d.get("target_symbol") else None,
                target_name=str(d["target_name"]) if d.get("target_name") else None,
                note=str(d["note"] or ""),
            )
            db.add(tx)
            imported_tx += 1
        else:
            tx_type = str(d["tx_type"])
            if tx_type == "CASH_DIVIDEND":
                acct_cfg = acct_configs[acct_id]
                gross = float(d["price"]) or float(d["actual_twd_amount"] or 0.0)  # type: ignore[arg-type]
                raw_tax = d.get("tax_explicit")
                if raw_tax is not None:
                    tax = float(raw_tax)  # type: ignore[arg-type]
                elif float(d["tax"] or 0.0) > 0:  # type: ignore[arg-type]
                    tax = float(d["tax"])  # type: ignore[arg-type]
                else:
                    tax = round(gross * acct_cfg.us_dividend_tax_rate, 2) if str(d["market"]).upper() == "US" else 0.0
                raw_net = max(0.0, gross - tax)
                net = floor_twd(raw_net) if cur == "TWD" else round(raw_net, 2)
                net_twd = floor_twd(float(d["actual_twd_amount"])) if d["actual_twd_amount"] else floor_twd(net * fx_val)  # type: ignore[arg-type]
                div = Dividend(
                    account_id=acct_id,
                    pay_date=td,
                    dividend_type="CASH",
                    market=str(d["market"]),
                    symbol=str(d["symbol"]),
                    name=str(d["name"]),
                    currency=cur,
                    gross_amount=gross,
                    tax_amount=tax,
                    net_amount=net,
                    fx_rate=fx_val,
                    net_amount_twd=net_twd,
                    stock_shares=0.0,
                    note=str(d["note"] or ""),
                )
            else:
                div = Dividend(
                    account_id=acct_id,
                    pay_date=td,
                    dividend_type="STOCK",
                    market=str(d["market"]),
                    symbol=str(d["symbol"]),
                    name=str(d["name"]),
                    currency=str(d["currency"]),
                    gross_amount=0.0,
                    tax_amount=0.0,
                    net_amount=0.0,
                    fx_rate=1.0,
                    net_amount_twd=0.0,
                    stock_shares=float(d["quantity"]),  # type: ignore[arg-type]
                    note=str(d["note"] or ""),
                )
            db.add(div)
            imported_div += 1

    db.flush()
    try:
        _validate_accounting_integrity(db, effective_user.id, provider=provider)
    except HTTPException:
        db.rollback()
        raise

    db.commit()
    _schedule_dividend_sync(background_tasks, db, provider, effective_user.id)
    return ImportCommitResponse(
        imported_transactions=imported_tx,
        imported_dividends=imported_div,
        errors=[],
    )


def _check_and_increment_ai_daily_quota(db: Session, user: User) -> None:
    """Enforce per-user daily AI parse quota for public deployments (admins exempt)."""
    if user.is_admin:
        return
    limit = get_settings().ai_daily_limit_per_user
    if limit <= 0:
        return
    key = f"ai_quota:{user.id}:{today_taipei().isoformat()}"
    row = db.query(AppSetting).filter(AppSetting.key == key).first()
    used = 0
    if row is not None:
        try:
            used = int(row.value)
        except ValueError:
            used = 0
    if used >= limit:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"今日 AI 匯入解析次數已達上限（每日 {limit} 次），請明日再試或改用手動新增交易",
        )
    if row is None:
        db.add(AppSetting(key=key, value="1"))
    else:
        row.value = str(used + 1)
    db.commit()


# ===== AI Smart Table Import Endpoints =====
@router.post("/import/ai-parse", response_model=AIParseResponse)
async def ai_parse_table(
    request: Request,
    files: Optional[List[UploadFile]] = File(default=None),
    file: Optional[UploadFile] = File(default=None),
    raw_text: Optional[str] = Form(default=None),
    user_hint: str = Form(default=""),
    use_ai: bool = Form(default=True),
    account_id: Optional[int] = Form(default=None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    effective_user: User = Depends(get_effective_user),
):
    check_rate_limit(request, scope="ai_parse", max_requests=15, window_seconds=60)
    if account_id is not None:
        target_acct = (
            db.query(Account)
            .filter(Account.id == account_id, Account.user_id == effective_user.id)
            .first()
        )
        if not target_acct:
            raise HTTPException(status_code=404, detail="找不到指定券商帳戶")
    else:
        target_acct = require_default_account(db, effective_user.id)
    acct_cfg = orm_to_account_configs([target_acct])[target_acct.id]
    ai_cfg = get_effective_ai_config(db)
    if use_ai:
        _check_and_increment_ai_daily_quota(db, current_user)

    max_bytes = get_settings().max_upload_bytes
    total_bytes = 0
    upload_items: List[UploadItem] = []
    if files:
        for f in files:
            content = await _read_upload_limited(f, max_bytes=max_bytes)
            total_bytes += len(content)
            if total_bytes > max_bytes * 2:
                raise HTTPException(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    detail="上傳檔案總大小超過上限（20 MB）",
                )
            if content:
                upload_items.append(
                    UploadItem(filename=f.filename or "upload", content=content, content_type=f.content_type or "")
                )
    if file is not None:
        content = await _read_upload_limited(file, max_bytes=max_bytes)
        if content:
            upload_items.append(
                UploadItem(filename=file.filename or "upload", content=content, content_type=file.content_type or "")
            )

    try:
        return await asyncio.to_thread(
            parse_arbitrary_table,
            default_account=acct_cfg,
            files=upload_items,
            raw_text=raw_text,
            user_hint=user_hint,
            ai_provider=ai_cfg["provider"],
            ai_api_key=ai_cfg["api_key"],
            ai_model=ai_cfg["model"],
            ai_base_url=ai_cfg["base_url"],
            use_ai=use_ai,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("AI table parse unexpected error: %s", exc)
        raise HTTPException(status_code=500, detail=f"AI 表格解析發生未預期錯誤：{exc}") from exc


@router.post("/import/ai-commit", response_model=ImportCommitResponse)
def ai_commit_rows(
    payload: AICommitRequest,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    if not payload.rows:
        raise HTTPException(status_code=400, detail="沒有可匯入的資料列")

    if payload.account_id is not None:
        target_acct = (
            db.query(Account)
            .filter(Account.id == payload.account_id, Account.user_id == effective_user.id)
            .first()
        )
        if not target_acct:
            raise HTTPException(status_code=404, detail="找不到指定券商帳戶")
    else:
        target_acct = require_default_account(db, effective_user.id)
    acct_cfg = orm_to_account_configs([target_acct])[target_acct.id]

    # Pre-validate ALL rows atomically before inserting anything
    allowed_ai_types = VALID_TX_TYPES | {"CASH_DIVIDEND", "STOCK_DIVIDEND"}
    row_errors: List[str] = []
    parsed_rows = []
    for idx, row in enumerate(payload.rows, start=1):
        errs: List[str] = []
        if row.errors:
            errs.extend(row.errors)
        td: Optional[date] = None
        try:
            td = date.fromisoformat(row.trade_date.strip())
        except ValueError:
            errs.append(f"日期格式無效：{row.trade_date}")

        sym = normalize_symbol(row.symbol)
        if not sym:
            errs.append("缺少股票代號")

        tx_type = row.tx_type.strip().upper()
        if tx_type not in allowed_ai_types:
            errs.append(f"不支援的交易類型：{tx_type}")

        if tx_type == "CASH_DIVIDEND":
            if (row.price or 0.0) <= 0 and not (row.actual_twd_amount and row.actual_twd_amount > 0):
                errs.append("現金股利金額必須大於 0")
        elif tx_type == "PLEDGE_RELEASE" and (row.loan_amount or 0.0) > 0:
            if row.quantity < 0:
                errs.append("解質股數不可為負數")
        else:
            if row.quantity <= 0:
                errs.append("股數必須大於 0")

        if row.price < 0:
            errs.append("單價不可為負數")
        if row.fee is not None and row.fee < 0:
            errs.append("手續費不可為負數")
        if row.tax is not None and row.tax < 0:
            errs.append("稅金不可為負數")
        if tx_type == "PLEDGE_SET" and not (row.loan_amount and row.loan_amount > 0):
            errs.append("股票質押必須填寫大於 0 的借款金額")

        if errs:
            row_errors.append(f"第 {idx} 列：{'; '.join(errs)}")
        else:
            parsed_rows.append((td, sym, tx_type, row))

    if row_errors:
        raise HTTPException(
            status_code=400,
            detail=f"共有 {len(row_errors)} 列資料有誤，已取消整批匯入：" + " | ".join(row_errors[:5]),
        )

    imported_tx = 0
    imported_div = 0

    for td, sym, tx_type, row in parsed_rows:
        assert td is not None
        mkt = row.market.upper()
        cur = row.currency.upper()
        if cur == "USD":
            fx = (
                row.fx_rate
                if (row.fx_rate and row.fx_rate > 0)
                else round(provider.get_fx_rate_for_date(db, td), 4)
            )
        else:
            fx = 1.0

        raw_name = (row.name or "").strip()
        resolved_name = raw_name if (raw_name and raw_name.upper() != sym) else (resolve_known_company_name(sym) or sym)

        if tx_type in ("CASH_DIVIDEND", "STOCK_DIVIDEND"):
            if tx_type == "CASH_DIVIDEND":
                gross = row.price if row.price > 0 else (row.actual_twd_amount or 0.0)
                tax = row.tax if row.tax is not None else (round(gross * acct_cfg.us_dividend_tax_rate, 2) if mkt == "US" else 0.0)
                raw_net = max(0.0, gross - tax)
                net = floor_twd(raw_net) if cur == "TWD" else round(raw_net, 2)
                net_twd = floor_twd(row.actual_twd_amount) if (row.actual_twd_amount and row.actual_twd_amount > 0) else floor_twd(net * fx)
                div = Dividend(
                    account_id=target_acct.id,
                    pay_date=td,
                    dividend_type="CASH",
                    market=mkt,
                    symbol=sym,
                    name=resolved_name,
                    currency=cur,
                    gross_amount=gross,
                    tax_amount=tax,
                    net_amount=net,
                    fx_rate=fx,
                    net_amount_twd=net_twd,
                    stock_shares=0.0,
                    note=row.note or "",
                )
            else:
                div = Dividend(
                    account_id=target_acct.id,
                    pay_date=td,
                    dividend_type="STOCK",
                    market=mkt,
                    symbol=sym,
                    name=resolved_name,
                    currency=cur,
                    gross_amount=0.0,
                    tax_amount=0.0,
                    net_amount=0.0,
                    fx_rate=1.0,
                    net_amount_twd=0.0,
                    stock_shares=row.quantity,
                    note=row.note or "",
                )
            db.add(div)
            imported_div += 1
        else:
            auto_fee, auto_tax = calculate_fee_and_tax(
                acct_cfg,
                tx_type,
                mkt,
                row.quantity,
                row.price,
                is_etf=row.is_etf,
            )
            resolved_fee = (
                auto_fee
                if (row.fee is None or (tx_type in ("BUY", "SELL", "MARGIN_BUY", "MARGIN_SELL") and row.fee <= 0 and auto_fee > 0))
                else row.fee
            )
            resolved_tax = (
                auto_tax
                if (row.tax is None or (mkt == "TW" and tx_type in ("SELL", "MARGIN_SELL") and row.tax <= 0 and auto_tax > 0))
                else row.tax
            )
            resolved_interest_rate = row.interest_rate
            if resolved_interest_rate is None:
                if tx_type == "MARGIN_BUY":
                    resolved_interest_rate = acct_cfg.default_margin_rate
                elif tx_type == "PLEDGE_SET":
                    resolved_interest_rate = acct_cfg.default_pledge_rate
            resolved_actual_twd = row.actual_twd_amount
            resolved_self_funded = row.self_funded_amount
            if tx_type == "MARGIN_BUY" and resolved_actual_twd is not None and row.quantity > 0 and row.price > 0:
                notional_twd = row.quantity * row.price * (fx if cur == "USD" else 1.0)
                if resolved_actual_twd < notional_twd * 0.9:
                    if resolved_self_funded is None:
                        resolved_self_funded = resolved_actual_twd
                    resolved_actual_twd = None
            tx = Transaction(
                account_id=target_acct.id,
                trade_date=td,
                tx_type=tx_type,
                market=mkt,
                symbol=sym,
                name=resolved_name,
                is_etf=row.is_etf,
                quantity=row.quantity,
                price=row.price,
                currency=cur,
                fx_rate=fx,
                fee=resolved_fee,
                tax=resolved_tax,
                actual_twd_amount=resolved_actual_twd,
                margin_ratio=row.margin_ratio,
                self_funded_amount=resolved_self_funded,
                loan_amount=row.loan_amount,
                interest_rate=resolved_interest_rate,
                collateral_haircut=row.collateral_haircut,
                note=row.note or "",
            )
            db.add(tx)
            imported_tx += 1

    db.flush()
    try:
        _validate_accounting_integrity(db, effective_user.id, provider=provider)
    except HTTPException:
        db.rollback()
        raise

    db.commit()
    _schedule_dividend_sync(background_tasks, db, provider, effective_user.id)
    return ImportCommitResponse(
        imported_transactions=imported_tx,
        imported_dividends=imported_div,
        errors=[],
    )
