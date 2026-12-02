import logging
import os
from typing import List, Optional
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.auth import get_effective_user
from app.database import SessionLocal, get_db
from app.models import Account, Dividend, Transaction, User
from app.schemas import AccountCreate, AccountRead, AccountUpdate
from app.services.accounting import calculate_fee_and_tax
from app.services.dividend_sync import sync_dividends_from_market
from app.services.market_data import MarketDataProvider, get_market_data_provider
from app.services.portfolio_builder import orm_to_account_configs

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/accounts", tags=["accounts"])

_FEE_FIELDS = (
    "tw_fee_rate",
    "tw_fee_discount",
    "tw_min_fee",
    "tw_odd_lot_min_fee",
    "us_fee_free",
    "us_fee_rate",
    "us_min_fee",
)


def _run_account_dividend_sync_bg(provider: MarketDataProvider, user_id: int) -> None:
    db = SessionLocal()
    try:
        sync_dividends_from_market(db, provider, user_id=user_id)
    except Exception as exc:
        db.rollback()
        logger.warning("Background dividend sync failed after account tax change (user_id=%s): %s", user_id, exc)
    finally:
        db.close()


def _schedule_account_dividend_sync(
    background_tasks: Optional[BackgroundTasks],
    db: Session,
    provider: MarketDataProvider,
    user_id: int,
) -> None:
    if os.environ.get("PYTEST_CURRENT_TEST") or background_tasks is None:
        try:
            sync_dividends_from_market(db, provider, user_id=user_id)
        except Exception as exc:
            db.rollback()
            logger.warning("Dividend sync failed after tax rate change (user_id=%s): %s", user_id, exc)
    else:
        background_tasks.add_task(_run_account_dividend_sync_bg, provider, user_id)


def _sync_account_transactions_after_param_change(
    db: Session,
    account: Account,
    fee_changed: bool,
    margin_rate_changed: bool,
    pledge_rate_changed: bool,
) -> int:
    """Recalculate existing transactions under this broker when explicitly requested (apply_to_existing=True)."""
    if not (fee_changed or margin_rate_changed or pledge_rate_changed):
        return 0
    txs = db.query(Transaction).filter(Transaction.account_id == account.id).all()
    if not txs:
        return 0
    acct_cfg = orm_to_account_configs([account])[account.id]
    updated = 0
    for tx in txs:
        touched = False
        if fee_changed and tx.tx_type in ("BUY", "SELL", "MARGIN_BUY", "MARGIN_SELL"):
            # Preserve manually entered bank debit/credit amount (actual_twd_amount) if explicitly recorded
            if tx.actual_twd_amount is None:
                auto_fee, auto_tax = calculate_fee_and_tax(
                    acct_cfg,
                    tx.tx_type,
                    (tx.market or "TW").upper(),
                    tx.quantity,
                    tx.price,
                    is_etf=bool(tx.is_etf),
                )
                tx.fee = auto_fee
                tx.tax = auto_tax
                touched = True
        if margin_rate_changed and tx.tx_type == "MARGIN_BUY":
            tx.interest_rate = account.default_margin_rate
            touched = True
        if pledge_rate_changed and tx.tx_type == "PLEDGE_SET":
            tx.interest_rate = account.default_pledge_rate
            touched = True
        if touched:
            updated += 1
    return updated


def get_default_account_or_none(db: Session, user_id: int) -> Optional[Account]:
    """Return the first configured broker account for a user, or None if not yet set up."""
    return (
        db.query(Account)
        .filter(Account.user_id == user_id)
        .order_by(Account.id.asc())
        .first()
    )


def require_default_account(db: Session, user_id: int) -> Account:
    """Return the first configured broker account, or raise 400 guiding the user to Settings."""
    acct = get_default_account_or_none(db, user_id)
    if acct is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="請先至「系統設定」建立至少一個券商與手續費參數，再新增或匯入交易",
        )
    return acct


def get_or_create_default_account(db: Session, user_id: int, commit: bool = True) -> Account:
    """Fallback used only by backup restore when restoring transactions without an account list."""
    acct = get_default_account_or_none(db, user_id)
    if acct is not None:
        return acct
    acct = Account(
        user_id=user_id,
        name="主要投資帳戶",
        account_type="TW_BROKER",
        currency="TWD",
        tw_fee_rate=0.001425,
        tw_fee_discount=0.28,
        tw_min_fee=20.0,
        tw_odd_lot_min_fee=1.0,
        tw_tax_rate=0.003,
        tw_etf_tax_rate=0.001,
        us_fee_rate=0.0,
        us_min_fee=0.0,
        us_fee_free=True,
        us_dividend_tax_rate=0.30,
        default_margin_rate=0.0625,
        default_pledge_rate=0.025,
        maintenance_alert_threshold=150.0,
    )
    db.add(acct)
    if commit:
        db.commit()
        db.refresh(acct)
    else:
        db.flush()
    return acct


@router.get("/default", response_model=Optional[AccountRead])
def get_default_account(
    db: Session = Depends(get_db),
    effective_user: User = Depends(get_effective_user),
):
    return get_default_account_or_none(db, effective_user.id)


@router.put("/default", response_model=AccountRead)
def update_default_account(
    payload: AccountUpdate,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    account = require_default_account(db, effective_user.id)
    updates = payload.model_dump(exclude_unset=True)
    apply_to_existing = bool(updates.pop("apply_to_existing", False))
    # Enforce statutory Taiwan securities transaction tax rates (not user-customizable)
    updates["tw_tax_rate"] = 0.003
    updates["tw_etf_tax_rate"] = 0.001
    tax_changed = (
        "us_dividend_tax_rate" in updates
        and updates["us_dividend_tax_rate"] != account.us_dividend_tax_rate
    )
    fee_changed = any(
        f in updates and updates[f] != getattr(account, f) for f in _FEE_FIELDS
    )
    margin_rate_changed = (
        "default_margin_rate" in updates
        and updates["default_margin_rate"] != account.default_margin_rate
    )
    pledge_rate_changed = (
        "default_pledge_rate" in updates
        and updates["default_pledge_rate"] != account.default_pledge_rate
    )
    for field, val in updates.items():
        setattr(account, field, val)
    if apply_to_existing:
        _sync_account_transactions_after_param_change(
            db, account, fee_changed, margin_rate_changed, pledge_rate_changed
        )
    db.commit()
    db.refresh(account)
    if tax_changed:
        _schedule_account_dividend_sync(background_tasks, db, provider, effective_user.id)
    return account


@router.get("", response_model=List[AccountRead])
def list_accounts(
    db: Session = Depends(get_db),
    effective_user: User = Depends(get_effective_user),
):
    return (
        db.query(Account)
        .filter(Account.user_id == effective_user.id)
        .order_by(Account.id.asc())
        .all()
    )


@router.post("", response_model=AccountRead, status_code=status.HTTP_201_CREATED)
def create_account(
    payload: AccountCreate,
    db: Session = Depends(get_db),
    effective_user: User = Depends(get_effective_user),
):
    name = payload.name.strip()
    existing = (
        db.query(Account)
        .filter(Account.user_id == effective_user.id, Account.name == name)
        .first()
    )
    if existing:
        raise HTTPException(status_code=400, detail=f"帳戶名稱「{name}」已存在")

    data = payload.model_dump()
    data["name"] = name
    data["user_id"] = effective_user.id
    data["tw_tax_rate"] = 0.003
    data["tw_etf_tax_rate"] = 0.001
    account = Account(**data)
    db.add(account)
    db.commit()
    db.refresh(account)
    return account


@router.put("/{account_id}", response_model=AccountRead)
def update_account(
    account_id: int,
    payload: AccountUpdate,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    account = (
        db.query(Account)
        .filter(Account.id == account_id, Account.user_id == effective_user.id)
        .first()
    )
    if not account:
        raise HTTPException(status_code=404, detail="找不到指定帳戶")

    updates = payload.model_dump(exclude_unset=True)
    apply_to_existing = bool(updates.pop("apply_to_existing", False))
    # Enforce statutory Taiwan securities transaction tax rates (not user-customizable)
    updates["tw_tax_rate"] = 0.003
    updates["tw_etf_tax_rate"] = 0.001
    tax_changed = (
        "us_dividend_tax_rate" in updates
        and updates["us_dividend_tax_rate"] != account.us_dividend_tax_rate
    )
    fee_changed = any(
        f in updates and updates[f] != getattr(account, f) for f in _FEE_FIELDS
    )
    margin_rate_changed = (
        "default_margin_rate" in updates
        and updates["default_margin_rate"] != account.default_margin_rate
    )
    pledge_rate_changed = (
        "default_pledge_rate" in updates
        and updates["default_pledge_rate"] != account.default_pledge_rate
    )
    if "name" in updates and updates["name"]:
        updates["name"] = updates["name"].strip()
        conflict = (
            db.query(Account)
            .filter(
                Account.user_id == effective_user.id,
                Account.name == updates["name"],
                Account.id != account_id,
            )
            .first()
        )
        if conflict:
            raise HTTPException(status_code=400, detail=f"帳戶名稱「{updates['name']}」已被使用")

    for field, val in updates.items():
        setattr(account, field, val)

    if apply_to_existing:
        _sync_account_transactions_after_param_change(
            db, account, fee_changed, margin_rate_changed, pledge_rate_changed
        )

    db.commit()
    db.refresh(account)
    if tax_changed:
        _schedule_account_dividend_sync(background_tasks, db, provider, effective_user.id)
    return account


@router.delete("/{account_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_account(
    account_id: int,
    db: Session = Depends(get_db),
    effective_user: User = Depends(get_effective_user),
):
    account = (
        db.query(Account)
        .filter(Account.id == account_id, Account.user_id == effective_user.id)
        .first()
    )
    if not account:
        raise HTTPException(status_code=404, detail="找不到指定帳戶")
    tx_count = db.query(Transaction).filter(Transaction.account_id == account_id).count()
    div_count = db.query(Dividend).filter(Dividend.account_id == account_id).count()
    if tx_count > 0 or div_count > 0:
        raise HTTPException(
            status_code=400,
            detail=f"「{account.name}」尚有 {tx_count} 筆交易與 {div_count} 筆股利紀錄，請先調整或移除相關紀錄後再刪除",
        )
    db.delete(account)
    db.commit()
    return None
