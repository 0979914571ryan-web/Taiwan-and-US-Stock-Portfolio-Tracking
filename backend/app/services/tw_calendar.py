"""
Taiwan Stock Exchange (TWSE) Settlement Calendar Helper.

Derives actual historical TWSE non-trading weekdays (including unexpected typhoon
closures such as 2026-07-10) directly from cached `^TWII` trading dates in
`MarketPriceCache`, with fixed Taiwan national holidays as fallback for dates
beyond the cached range.
"""

from __future__ import annotations

import os
import threading
import time
from datetime import date, timedelta
from typing import Dict, Optional, Set, Tuple

from sqlalchemy.orm import Session

from app.models import MarketPriceCache
from app.services.market_data import MarketDataProvider

_TW_CAL_CACHE: Dict[Tuple[Optional[date], Optional[date]], Tuple[float, Set[date], Optional[date]]] = {}
_TW_CAL_LOCK = threading.Lock()
_TW_CAL_TTL = 600.0  # 10 minutes


# Fixed annual Taiwan holidays used only for future dates beyond cached TWSE history
TW_FIXED_HOLIDAYS_MD: Set[Tuple[int, int]] = {
    (1, 1),   # 元旦
    (2, 28),  # 和平紀念日
    (5, 1),   # 勞動節
    (10, 10), # 國慶日
    (12, 25), # 行憲紀念日
}


def tw_settlement_date(
    trade_date: date,
    tw_non_trading_dates: Optional[Set[date]] = None,
    max_known_calendar_date: Optional[date] = None,
    settlement_days: int = 2,
) -> date:
    """
    Compute Taiwan T+N trading-day settlement date.
    Skips weekends, actual TWSE non-trading dates (holidays & typhoon days),
    and fixed annual Taiwan holidays for dates beyond `max_known_calendar_date`.
    """
    cur = trade_date
    added = 0
    holidays = tw_non_trading_dates or set()
    while added < settlement_days:
        cur += timedelta(days=1)
        if cur.weekday() >= 5:
            continue
        if cur in holidays:
            continue
        if (
            (max_known_calendar_date is None or cur > max_known_calendar_date)
            and (cur.month, cur.day) in TW_FIXED_HOLIDAYS_MD
        ):
            continue
        added += 1
    return cur


def calculate_margin_interest_days(
    start_date: date,
    as_of_date: date,
    market: str = "TW",
    tw_non_trading_dates: Optional[Set[date]] = None,
    max_known_calendar_date: Optional[date] = None,
) -> int:
    """
    Compute margin interest day count (算頭不算尾):
    - TW market: (T+2 trading-day settlement of as_of_date) - (T+2 trading-day settlement of start_date).
    - Non-TW market: calendar days from start_date to as_of_date.
    """
    if as_of_date <= start_date:
        return 0
    if market.upper() == "TW":
        start_settle = tw_settlement_date(start_date, tw_non_trading_dates, max_known_calendar_date, 2)
        end_settle = tw_settlement_date(as_of_date, tw_non_trading_dates, max_known_calendar_date, 2)
        return max(0, (end_settle - start_settle).days)
    return max(0, (as_of_date - start_date).days)


def load_tw_non_trading_dates(
    db: Session,
    provider: Optional[MarketDataProvider] = None,
    start_date: Optional[date] = None,
    end_date: Optional[date] = None,
) -> Tuple[Set[date], Optional[date]]:
    """
    Build the set of actual TWSE non-trading weekdays from cached `^TWII` history.
    If `start_date` precedes the cached `^TWII` span (or cache is empty) and `provider`
    is supplied, fetches and caches `^TWII` history automatically.
    """
    use_cache = not bool(os.environ.get("PYTEST_CURRENT_TEST"))
    cache_key = (start_date, end_date)
    now_ts = time.time()
    if use_cache:
        with _TW_CAL_LOCK:
            hit = _TW_CAL_CACHE.get(cache_key)
            if hit is not None and (now_ts - hit[0]) < _TW_CAL_TTL:
                return set(hit[1]), hit[2]

    rows = (
        db.query(MarketPriceCache.price_date)
        .filter(MarketPriceCache.symbol == "^TWII")
        .distinct()
        .all()
    )
    tw_dates = sorted(r[0] for r in rows)

    if provider is not None and start_date is not None:
        fetch_end = end_date or date.today()
        need_fetch = (
            not tw_dates
            or tw_dates[0] > start_date
            or tw_dates[-1] < fetch_end - timedelta(days=2)
        )
        if need_fetch:
            try:
                bench = provider.get_benchmark_history(
                    db, "^TWII", start_date - timedelta(days=10), fetch_end
                )
                if bench:
                    tw_dates = sorted(set(tw_dates) | set(bench.keys()))
            except Exception:
                pass

    if not tw_dates:
        return set(), None

    min_d = tw_dates[0]
    max_d = tw_dates[-1]
    tw_set = set(tw_dates)

    non_trading: Set[date] = set()
    cur = min_d
    while cur <= max_d:
        if cur.weekday() < 5 and cur not in tw_set:
            non_trading.add(cur)
        cur += timedelta(days=1)

    if use_cache:
        with _TW_CAL_LOCK:
            if len(_TW_CAL_CACHE) > 32:
                _TW_CAL_CACHE.clear()
            _TW_CAL_CACHE[cache_key] = (now_ts, set(non_trading), max_d)

    return non_trading, max_d
