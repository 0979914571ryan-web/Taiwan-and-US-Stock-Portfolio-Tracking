"""
Automatic Dividend Fetch & Sync Service.

Fetches historical ex-dividend cash payouts per share via MarketDataProvider (yfinance +
persistent SQLite MarketDividendCache), computes exact entitled share counts as of the
day prior to each ex-dividend date (including both CASH & MARGIN positions, with
deterministic stock-split normalization), applies US dividend withholding tax & historical
USD/TWD exchange rates, and reconciles auto-synced cash dividend records cleanly whenever
transactions or account dividend-tax rates change.
"""

from __future__ import annotations

import inspect
import logging
import re
import threading
import time
from datetime import date, timedelta
from typing import Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from app.models import Account, Dividend, Transaction, User
from app.services.accounting import EPS, compute_accounting_state, floor_twd, normalize_symbol
from app.services.market_data import MarketDataProvider, is_tw_symbol
from app.services.portfolio_builder import (
    orm_to_account_configs,
    orm_to_dividend_records,
    orm_to_tx_records,
    today_taipei,
)
from app.services.splits import load_splits_and_ref_closes, normalize_records_for_splits

logger = logging.getLogger(__name__)

_PER_SHARE_RE = re.compile(r"每股\s*([0-9]+(?:\.[0-9]+)?)")
_SYNC_LOCK = threading.RLock()
_LAST_USER_SYNC_TS: Dict[int, float] = {}


def get_last_dividend_sync_ts(user_id: int) -> float:
    return _LAST_USER_SYNC_TS.get(user_id, 0.0)


def _is_auto_dividend(div: Dividend) -> bool:
    return (
        div.dividend_type == "CASH"
        and bool(div.note)
        and div.note.startswith(("自動抓取", "除息日 "))
    )


def _parse_per_share_from_note(note: Optional[str]) -> Optional[float]:
    if not note:
        return None
    m = _PER_SHARE_RE.search(note)
    if not m:
        return None
    try:
        val = float(m.group(1))
        return val if val > 0 else None
    except ValueError:
        return None


def _lookup_fx_on_or_before(fx_series: Dict[date, float], target_date: date, fallback: float) -> float:
    if not fx_series:
        return fallback
    if target_date in fx_series and fx_series[target_date] > 0:
        return fx_series[target_date]
    prior_dates = [d for d in fx_series.keys() if d <= target_date]
    if prior_dates:
        return fx_series[max(prior_dates)]
    return fx_series[min(fx_series.keys())]


def _held_shares_on_date(
    accounts_cfg,
    tx_records,
    div_records,
    sym: str,
    entitle_date: date,
) -> Dict[int, float]:
    state = compute_accounting_state(
        accounts_cfg, tx_records, div_records, as_of_date=entitle_date, strict=False
    )
    shares_by_acct: Dict[int, float] = {}
    for (acct_id, lot_sym, _pos_type), lots in state.lots.items():
        if lot_sym != sym:
            continue
        qty = sum(l.remaining_qty for l in lots if l.remaining_qty > EPS)
        if qty > EPS:
            shares_by_acct[acct_id] = shares_by_acct.get(acct_id, 0.0) + qty
    return shares_by_acct


def _fetch_dividends_safe(
    provider: MarketDataProvider,
    db: Session,
    sym: str,
    mkt: str,
    start_date: date,
    end_date: date,
) -> Dict[date, float]:
    fn = provider.get_dividend_history
    try:
        params = inspect.signature(fn).parameters
        if "db" in params:
            return fn(sym, mkt, start_date, end_date, db=db)  # type: ignore[call-arg]
    except (TypeError, ValueError):
        pass
    return fn(sym, mkt, start_date, end_date)


def sync_dividends_from_market(
    db: Session,
    provider: MarketDataProvider,
    as_of_date: date | None = None,
    user_id: Optional[int] = None,
) -> Dict[str, int]:
    """
    Thread-safe dividend sync & reconciliation for held/traded symbols.
    - Adds newly entitled ex-dividend payouts.
    - Updates amounts immediately when share quantity / trade date / tax rate / split changes.
    - Removes stale or duplicate auto-synced dividends when a transaction is deleted,
      edited past the ex-dividend date, or sold before the ex-dividend date (manual dividends untouched).
    """
    with _SYNC_LOCK:
        today = as_of_date or today_taipei()
        if user_id is None:
            totals = {"added": 0, "updated": 0, "removed": 0, "skipped": 0}
            user_ids = [u.id for u in db.query(User.id).all()]
            for uid in user_ids:
                res = sync_dividends_from_market(db, provider, as_of_date=today, user_id=uid)
                totals["added"] += res["added"]
                totals["updated"] += res["updated"]
                totals["removed"] += res.get("removed", 0)
                totals["skipped"] += res["skipped"]
            return totals

        accounts_orm = db.query(Account).filter(Account.user_id == user_id).all()
        if not accounts_orm:
            _LAST_USER_SYNC_TS[user_id] = time.time()
            return {"added": 0, "updated": 0, "removed": 0, "skipped": 0}
        acct_ids = [a.id for a in accounts_orm]
        txs_orm = db.query(Transaction).filter(Transaction.account_id.in_(acct_ids)).all()
        divs_orm = (
            db.query(Dividend)
            .filter(Dividend.account_id.in_(acct_ids))
            .order_by(Dividend.id.asc())
            .all()
        )

        if not txs_orm:
            removed = 0
            for d in divs_orm:
                if _is_auto_dividend(d):
                    db.delete(d)
                    removed += 1
            if removed > 0:
                db.commit()
            _LAST_USER_SYNC_TS[user_id] = time.time()
            return {"added": 0, "updated": 0, "removed": removed, "skipped": 0}

        accounts_cfg = orm_to_account_configs(accounts_orm)
        tx_records = orm_to_tx_records(txs_orm)
        div_records = orm_to_dividend_records(divs_orm)
        splits_map, ref_closes = load_splits_and_ref_closes(db, provider, tx_records, as_of_date=today)
        tx_records, div_records = normalize_records_for_splits(
            tx_records, div_records, splits_map, ref_closes=ref_closes, as_of_date=today
        )

        # Identify earliest trade date & metadata per (symbol, market)
        sym_first_date: Dict[Tuple[str, str], date] = {}
        sym_name: Dict[str, str] = {}
        has_us = False
        for t in tx_records:
            sym = normalize_symbol(t.symbol)
            mkt = t.market.upper()
            if mkt == "US":
                has_us = True
            key = (sym, mkt)
            if key not in sym_first_date or t.trade_date < sym_first_date[key]:
                sym_first_date[key] = t.trade_date
            if t.name:
                sym_name[sym] = t.name
            if t.target_symbol:
                tsym = normalize_symbol(t.target_symbol)
                tmkt = "TW" if is_tw_symbol(tsym) else "US"
                if tmkt == "US":
                    has_us = True
                tkey = (tsym, tmkt)
                if tkey not in sym_first_date or t.trade_date < sym_first_date[tkey]:
                    sym_first_date[tkey] = t.trade_date
                if t.target_name:
                    sym_name[tsym] = t.target_name

        min_date = min(sym_first_date.values())

        # Fetch historical FX if any US symbols exist
        fx_series: Dict[date, float] = {}
        fallback_fx = 32.2
        if has_us:
            _, fx_series = provider.get_historical_closes(db, [], min_date, today)
            _, live_fx, _ = provider.get_quotes([], force_refresh=False)
            if live_fx > 0:
                fallback_fx = live_fx

        # Group existing cash dividends by (account_id, symbol, pay_date) & deduplicate any duplicate auto rows
        grouped_existing: Dict[Tuple[int, str, date], List[Dividend]] = {}
        for d in divs_orm:
            if d.dividend_type != "CASH":
                continue
            k = (d.account_id, normalize_symbol(d.symbol), d.pay_date)
            grouped_existing.setdefault(k, []).append(d)

        existing_map: Dict[Tuple[int, str, date], Dividend] = {}
        removed = 0
        for k, rows in grouped_existing.items():
            # Keep manual rows first if any exist; otherwise keep first auto row and delete duplicates
            manual_rows = [r for r in rows if not _is_auto_dividend(r)]
            auto_rows = [r for r in rows if _is_auto_dividend(r)]
            if manual_rows:
                existing_map[k] = manual_rows[0]
                for dup_auto in auto_rows:
                    db.delete(dup_auto)
                    removed += 1
            else:
                existing_map[k] = auto_rows[0]
                for dup_auto in auto_rows[1:]:
                    db.delete(dup_auto)
                    removed += 1

        added = 0
        updated = 0
        skipped = 0
        processed_keys: set[Tuple[int, str, date]] = set()

        # Pass 1: Fetch & upsert dividends from market data (with SQLite MarketDividendCache fallback)
        for (sym, mkt), first_dt in sym_first_date.items():
            div_events = _fetch_dividends_safe(provider, db, sym, mkt, first_dt, today)
            if not div_events:
                continue

            for ex_date, per_share in sorted(div_events.items()):
                entitle_date = ex_date - timedelta(days=1)
                if entitle_date < first_dt:
                    continue

                shares_by_acct = _held_shares_on_date(
                    accounts_cfg, tx_records, div_records, sym, entitle_date
                )

                for acct_id, held_qty in shares_by_acct.items():
                    if held_qty <= EPS:
                        continue
                    acct = accounts_cfg.get(acct_id)
                    if acct is None:
                        continue

                    currency = "USD" if mkt == "US" else "TWD"
                    gross = round(held_qty * per_share, 2)
                    if gross <= 0:
                        continue

                    tax_rate = acct.us_dividend_tax_rate if mkt == "US" else 0.0
                    tax = round(gross * tax_rate, 2)
                    net = floor_twd(max(0.0, gross - tax)) if currency == "TWD" else round(max(0.0, gross - tax), 2)
                    fx = _lookup_fx_on_or_before(fx_series, ex_date, fallback_fx) if currency == "USD" else 1.0
                    net_twd = floor_twd(net * fx)
                    auto_note = f"除息日 {ex_date.isoformat()} · 每股 {per_share:g} {currency} × {held_qty:g} 股"
                    resolved_nm = sym_name.get(sym, sym)

                    key = (acct_id, sym, ex_date)
                    processed_keys.add(key)
                    existing = existing_map.get(key)
                    if existing is not None:
                        if _is_auto_dividend(existing):
                            if (
                                abs(existing.gross_amount - gross) > 0.01
                                or abs(existing.tax_amount - tax) > 0.01
                                or abs(existing.net_amount_twd - net_twd) > 0.01
                                or existing.note != auto_note
                                or existing.name != resolved_nm
                            ):
                                existing.name = resolved_nm
                                existing.gross_amount = gross
                                existing.tax_amount = tax
                                existing.net_amount = net
                                existing.fx_rate = fx
                                existing.net_amount_twd = net_twd
                                existing.note = auto_note
                                updated += 1
                            else:
                                skipped += 1
                        else:
                            # Respect manually entered dividend record
                            skipped += 1
                    else:
                        new_div = Dividend(
                            account_id=acct_id,
                            pay_date=ex_date,
                            dividend_type="CASH",
                            market=mkt,
                            symbol=sym,
                            name=resolved_nm,
                            currency=currency,
                            gross_amount=gross,
                            tax_amount=tax,
                            net_amount=net,
                            fx_rate=fx,
                            net_amount_twd=net_twd,
                            stock_shares=0.0,
                            note=auto_note,
                        )
                        db.add(new_div)
                        existing_map[key] = new_div
                        added += 1

        # Pass 2: Strictly reconcile ALL remaining auto-synced dividends against current transactions
        for key, existing in list(existing_map.items()):
            if key in processed_keys or not _is_auto_dividend(existing):
                continue

            acct_id, sym, pay_dt = key
            entitle_date = pay_dt - timedelta(days=1)
            shares_by_acct = _held_shares_on_date(
                accounts_cfg, tx_records, div_records, sym, entitle_date
            )
            held_qty = shares_by_acct.get(acct_id, 0.0)

            if held_qty <= EPS:
                db.delete(existing)
                removed += 1
                continue

            per_share = _parse_per_share_from_note(existing.note)
            acct = accounts_cfg.get(acct_id)
            if per_share is not None and acct is not None:
                mkt = existing.market.upper()
                currency = "USD" if mkt == "US" else "TWD"
                gross = round(held_qty * per_share, 2)
                tax_rate = acct.us_dividend_tax_rate if mkt == "US" else 0.0
                tax = round(gross * tax_rate, 2)
                net = floor_twd(max(0.0, gross - tax)) if currency == "TWD" else round(max(0.0, gross - tax), 2)
                fx = existing.fx_rate if existing.fx_rate and existing.fx_rate > 0 else 1.0
                net_twd = floor_twd(net * fx)
                auto_note = f"除息日 {pay_dt.isoformat()} · 每股 {per_share:g} {currency} × {held_qty:g} 股"
                if (
                    abs(existing.gross_amount - gross) > 0.01
                    or abs(existing.tax_amount - tax) > 0.01
                    or abs(existing.net_amount_twd - net_twd) > 0.01
                    or existing.note != auto_note
                ):
                    existing.gross_amount = gross
                    existing.tax_amount = tax
                    existing.net_amount = net
                    existing.net_amount_twd = net_twd
                    existing.note = auto_note
                    updated += 1

        if added > 0 or updated > 0 or removed > 0:
            db.commit()

        _LAST_USER_SYNC_TS[user_id] = time.time()
        return {"added": added, "updated": updated, "removed": removed, "skipped": skipped}
