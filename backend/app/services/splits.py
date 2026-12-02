"""
Deterministic Stock Split & Corporate Action Normalization Service.

Strict Design Rule:
- Users ALWAYS enter original raw trade data (exact share count and execution price
  on `trade_date`, exactly as printed on their broker confirmation slip).
- No fragile price-guessing heuristics! Any transaction or stock dividend dated strictly
  before a split / stock-dividend effective date (`event_date < split_date <= as_of_date`)
  is unconditionally normalized into current post-split share units:
      quantity_adj = quantity * cum_ratio
      price_adj    = price / cum_ratio
  while total cost basis, brokerage fees, taxes, actual TWD amounts, and margin/pledge
  loan amounts remain 100% unchanged.
- Original ORM rows in the database are NEVER mutated.
"""

from __future__ import annotations

from dataclasses import replace
from datetime import date
from typing import Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from app.services.accounting import DividendRecord, EPS, TxRecord, normalize_symbol
from app.services.market_data import MarketDataProvider, is_tw_symbol

# Verified major TW & US stock splits (effective date -> split multiplier)
# Used as fallback if live provider cannot fetch splits for a symbol.
KNOWN_STOCK_SPLITS: Dict[str, Dict[date, float]] = {
    # Taiwan ETFs & Stocks
    "0050": {date(2025, 6, 11): 4.0},     # 1拆4 (halted 6/11..6/17, resumed 6/18)
    "00663L": {date(2025, 6, 4): 7.0},    # 1拆7 (halted 6/4..6/10, resumed 6/11)
    "0052": {date(2025, 11, 19): 7.0},    # 1拆7 (halted 11/19..11/25, resumed 11/26)
    "2327": {date(2025, 8, 14): 4.0},     # 1拆4 (halted 8/14..8/22, resumed 8/25)
    # US Major Stocks
    "NVDA": {date(2021, 7, 20): 4.0, date(2024, 6, 10): 10.0},
    "AVGO": {date(2024, 7, 15): 10.0},
    "SMCI": {date(2024, 10, 1): 10.0},
    "CMG": {date(2024, 6, 26): 50.0},
    "WMT": {date(2024, 2, 26): 3.0},
    "AMZN": {date(2022, 6, 6): 20.0},
    "GOOG": {date(2022, 7, 18): 20.0},
    "GOOGL": {date(2022, 7, 18): 20.0},
    "TSLA": {date(2020, 8, 31): 5.0, date(2022, 8, 25): 3.0},
    "AAPL": {date(2020, 8, 31): 4.0},
    "SHOP": {date(2022, 6, 29): 10.0},
    "NFLX": {date(2025, 11, 17): 10.0},
}


def get_cumulative_split_factor(
    symbol_splits: Dict[date, float],
    event_date: date,
    as_of_date: date,
) -> float:
    """Product of all split ratios strictly after event_date and on/before as_of_date."""
    factor = 1.0
    for split_dt, ratio in symbol_splits.items():
        if event_date < split_dt <= as_of_date and ratio > 0:
            factor *= ratio
    return factor


def _dedupe_splits(raw_splits: Dict[date, float], window_days: int = 30) -> Dict[date, float]:
    """Deduplicate split events within `window_days` (handles TW halt-start vs resume dates)."""
    cleaned: Dict[date, float] = {}
    for sdt in sorted(raw_splits.keys()):
        ratio = raw_splits[sdt]
        if ratio <= 0 or abs(ratio - 1.0) <= 1e-4:
            continue
        if any(abs((sdt - existing_dt).days) <= window_days for existing_dt in cleaned.keys()):
            continue
        cleaned[sdt] = ratio
    return cleaned


def load_splits_and_ref_closes(
    db: Session,
    provider: Optional[MarketDataProvider],
    txs: List[TxRecord],
    as_of_date: Optional[date] = None,
    price_series: Optional[Dict[str, Dict[date, float]]] = None,
) -> Tuple[Dict[str, Dict[date, float]], Dict[str, Dict[date, float]]]:
    """
    Gather deduplicated stock splits for all symbols in `txs` by merging live provider
    split history (preferred) with verified KNOWN_STOCK_SPLITS fallback (±30-day dedup).
    """
    today = as_of_date or date.today()
    if not txs:
        return {}, price_series or {}

    sym_earliest: Dict[Tuple[str, str], date] = {}
    for t in txs:
        sym = normalize_symbol(t.symbol)
        mkt = t.market.upper()
        key = (sym, mkt)
        if key not in sym_earliest or t.trade_date < sym_earliest[key]:
            sym_earliest[key] = t.trade_date
        if t.target_symbol:
            tsym = normalize_symbol(t.target_symbol)
            tmkt = "TW" if is_tw_symbol(tsym) else "US"
            tkey = (tsym, tmkt)
            if tkey not in sym_earliest or t.trade_date < sym_earliest[tkey]:
                sym_earliest[tkey] = t.trade_date

    splits_map: Dict[str, Dict[date, float]] = {}
    for (sym, mkt), first_dt in sym_earliest.items():
        # A trade dated on or after `today` cannot have a split strictly after `first_dt` and <= `today`
        if first_dt >= today:
            continue
        merged: Dict[date, float] = {}
        # Prefer live provider splits first (matches yfinance historical Close basis 1:1)
        if provider is not None and hasattr(provider, "get_split_history"):
            try:
                fetched = provider.get_split_history(sym, mkt, first_dt, today)
                for sdt, ratio in (fetched or {}).items():
                    if first_dt < sdt <= today and ratio > 0 and abs(ratio - 1.0) > 1e-4:
                        merged[sdt] = ratio
            except Exception:
                pass
        # Fill in verified fallback splits only when no live split exists within ±30 days
        for sdt, ratio in KNOWN_STOCK_SPLITS.get(sym, {}).items():
            if first_dt < sdt <= today:
                if not any(abs((sdt - k).days) <= 30 for k in merged.keys()):
                    merged[sdt] = ratio

        deduped = _dedupe_splits(merged, window_days=30)
        if deduped:
            splits_map[sym] = deduped

    return splits_map, price_series or {}


def normalize_records_for_splits(
    transactions: List[TxRecord],
    dividends: List[DividendRecord],
    splits_map: Dict[str, Dict[date, float]],
    ref_closes: Optional[Dict[str, Dict[date, float]]] = None,
    as_of_date: Optional[date] = None,
) -> Tuple[List[TxRecord], List[DividendRecord]]:
    """
    Unconditionally normalize every pre-split raw transaction and pre-split stock dividend
    into current post-split share basis as of `as_of_date`.
    Total cost basis, brokerage fees, taxes, actual TWD amounts, and loan amounts remain
    100% unchanged. Original ORM rows in DB are never mutated.
    """
    if not splits_map:
        return transactions, dividends

    today = as_of_date or date.today()

    # Deduplicate Yahoo split ratios that overlap with user-recorded STOCK_DIVIDEND or CAPITAL_REDUCTION
    # so we never double-count TW stock dividends (1.0 < ratio < 1.5) or reverse-split capital reductions (ratio < 1.0).
    user_stock_div_dates: Dict[str, List[date]] = {}
    for d in dividends:
        if d.dividend_type == "STOCK" and d.stock_shares > EPS:
            user_stock_div_dates.setdefault(normalize_symbol(d.symbol), []).append(d.pay_date)

    user_cap_red_dates: Dict[str, List[date]] = {}
    for t in transactions:
        if t.tx_type == "CAPITAL_REDUCTION":
            user_cap_red_dates.setdefault(normalize_symbol(t.symbol), []).append(t.trade_date)

    effective_splits: Dict[str, Dict[date, float]] = {}
    for sym, evs in splits_map.items():
        filtered: Dict[date, float] = {}
        sd_dates = user_stock_div_dates.get(sym, [])
        cr_dates = user_cap_red_dates.get(sym, [])
        for sdt, ratio in evs.items():
            if 1.0 < ratio < 1.5 and any(abs((sdt - d).days) <= 30 for d in sd_dates):
                continue
            if ratio < 1.0 and any(abs((sdt - d).days) <= 30 for d in cr_dates):
                continue
            filtered[sdt] = ratio
        if filtered:
            effective_splits[sym] = filtered

    if not effective_splits:
        return transactions, dividends

    norm_txs: List[TxRecord] = []
    for tx in transactions:
        # For MERGER_SWAP, quantity is denominated in target_symbol shares (post-swap), not old symbol shares
        sym = normalize_symbol(tx.target_symbol) if (tx.tx_type == "MERGER_SWAP" and tx.target_symbol) else normalize_symbol(tx.symbol)
        sym_splits = effective_splits.get(sym)
        if sym_splits:
            factor = get_cumulative_split_factor(sym_splits, tx.trade_date, today)
            if abs(factor - 1.0) >= 1e-6:
                norm_txs.append(
                    replace(
                        tx,
                        quantity=tx.quantity * factor,
                        price=(tx.price / factor) if (tx.price > EPS and tx.tx_type != "MERGER_SWAP") else tx.price,
                    )
                )
                continue
        norm_txs.append(tx)

    norm_divs: List[DividendRecord] = []
    for div in dividends:
        sym = normalize_symbol(div.symbol)
        sym_splits = effective_splits.get(sym)
        if div.dividend_type == "STOCK" and div.stock_shares > EPS and sym_splits:
            factor = get_cumulative_split_factor(sym_splits, div.pay_date, today)
            if abs(factor - 1.0) >= 1e-6:
                norm_divs.append(replace(div, stock_shares=div.stock_shares * factor))
                continue
        norm_divs.append(div)

    return norm_txs, norm_divs
