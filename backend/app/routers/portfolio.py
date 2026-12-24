import hashlib
import logging
import os
import threading
import time
from datetime import date, datetime, timedelta
from typing import Dict, List, Literal, Optional, Tuple

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, status
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.auth import get_current_user, get_effective_user
from app.database import SessionLocal, get_db
from app.models import Account, Dividend, MarketPriceCache, Transaction, User
from app.routers.settings import get_user_preferences
from app.schemas import (
    BenchmarkResponse,
    HistoryResponse,
    LiveQuoteResponse,
    PortfolioSummaryResponse,
    RealizedStatsResponse,
    StockSearchItem,
)
from app.services.accounting import compute_accounting_state, normalize_symbol
from app.services.dividend_sync import (
    _fetch_dividends_safe,
    get_last_dividend_sync_ts,
    sync_dividends_from_market,
)
from app.services.history import (
    BENCHMARK_PRESETS,
    compute_benchmark_comparison,
    compute_historical_equity_curve,
    pad_history_to_full_window,
    resolve_range_start,
)
from app.services.market_data import (
    MarketDataProvider,
    get_market_data_provider,
    is_tw_symbol,
    resolve_known_company_name,
)
from app.services.portfolio_builder import (
    build_portfolio_summary,
    build_realized_stats,
    is_us_regular_session_opened,
    now_taipei,
    orm_to_account_configs,
    orm_to_dividend_records,
    orm_to_tx_records,
    prev_weekday,
    resolve_effective_tw_session_date,
    today_taipei,
)
from app.services.splits import load_splits_and_ref_closes, normalize_records_for_splits
from app.services.tw_calendar import load_tw_non_trading_dates

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/portfolio", tags=["portfolio"])
_AUTO_DIV_SYNC_TTL = 3600.0  # 1 hour per user (avoid repeated DB dividend reconciliations on live polls)

# Full-range ("ALL") computed history cache: (user_id, fingerprint) -> (ts, full_history, effective_end_date, first_date)
_FULL_HISTORY_CACHE: Dict[Tuple[int, str], Tuple[float, HistoryResponse, date, date]] = {}
_FULL_HISTORY_CACHE_LOCK = threading.Lock()
_FULL_HISTORY_USER_LOCKS: Dict[int, threading.Lock] = {}
_FULL_HISTORY_TTL = 180.0
_BENCHMARK_CACHE: Dict[Tuple[int, str, str, date, date, int], Tuple[float, BenchmarkResponse]] = {}
_BENCHMARK_CACHE_LOCK = threading.Lock()
_BENCHMARK_CACHE_TTL = 180.0


def _get_history_user_lock(user_id: int) -> threading.Lock:
    with _FULL_HISTORY_CACHE_LOCK:
        lock = _FULL_HISTORY_USER_LOCKS.get(user_id)
        if lock is None:
            lock = threading.Lock()
            _FULL_HISTORY_USER_LOCKS[user_id] = lock
        return lock


def _run_summary_dividend_sync_bg(provider: MarketDataProvider, user_id: int) -> None:
    db = SessionLocal()
    try:
        sync_dividends_from_market(db, provider, user_id=user_id)
    except Exception as exc:
        db.rollback()
        logger.warning("Background summary dividend sync failed (user_id=%s): %s", user_id, exc)
    finally:
        db.close()


def _slice_history_response(
    full_hist: HistoryResponse,
    range_key: str,
    effective_end_date: date,
    first_date: date,
) -> HistoryResponse:
    rk = range_key.upper()
    display_start = resolve_range_start(rk, effective_end_date, first_date)
    if rk == "ALL" or display_start <= first_date:
        return HistoryResponse(
            range_key=rk,
            starts_at_inception=True,
            points=list(full_hist.points),
        )
    return HistoryResponse(
        range_key=rk,
        starts_at_inception=False,
        points=[p for p in full_hist.points if p.date >= display_start],
    )


def _compute_history_fingerprint(
    accounts_orm: List[Account],
    raw_txs,
    raw_divs,
    prefs: Dict[str, object],
    today: date,
    after_tw_open: bool,
    quotes: Dict[str, object],
    usd_twd: float,
) -> str:
    h = hashlib.sha256()
    h.update(f"d={today.isoformat()}|o={int(after_tw_open)}|fx={usd_twd:.4f}|".encode())
    h.update(f"p={prefs.get('cost_basis_method')}:{int(bool(prefs.get('include_accrued_interest')))}|".encode())
    for a in sorted(accounts_orm, key=lambda x: x.id):
        h.update(
            f"a:{a.id}:{a.tw_fee_rate}:{a.tw_fee_discount}:{a.tw_min_fee}:{a.tw_odd_lot_min_fee}:"
            f"{a.us_fee_free}:{a.us_fee_rate}:{a.us_min_fee}:{a.default_margin_rate}:{a.default_pledge_rate};".encode()
        )
    for t in sorted(raw_txs, key=lambda x: x.id):
        h.update(
            f"t:{t.id}:{t.account_id}:{t.trade_date.isoformat()}:{t.symbol}:{t.market}:{t.tx_type}:"
            f"{t.quantity}:{t.price}:{t.fee}:{t.tax}:{t.fx_rate}:{t.margin_ratio}:{t.interest_rate}:"
            f"{t.loan_amount}:{t.target_symbol}:{int(t.is_etf)};".encode()
        )
    for d in sorted(raw_divs, key=lambda x: x.id):
        h.update(
            f"v:{d.id}:{d.account_id}:{d.pay_date.isoformat()}:{d.symbol}:{d.dividend_type}:"
            f"{d.net_amount_twd}:{d.stock_shares};".encode()
        )
    for sym in sorted(quotes.keys()):
        q = quotes[sym]
        h.update(f"q:{sym}:{getattr(q, 'price', 0.0):.6f}:{getattr(q, 'prev_close', 0.0):.6f};".encode())
    return h.hexdigest()


def _load_portfolio_data(
    db: Session,
    user_id: int,
    provider: MarketDataProvider | None = None,
    as_of_date: date | None = None,
    price_series: Dict[str, Dict[date, float]] | None = None,
):
    accounts_orm = db.query(Account).filter(Account.user_id == user_id).all()
    acct_ids = [a.id for a in accounts_orm]
    accounts = orm_to_account_configs(accounts_orm)
    if not acct_ids:
        return accounts, [], []
    txs = orm_to_tx_records(db.query(Transaction).filter(Transaction.account_id.in_(acct_ids)).all())
    divs = orm_to_dividend_records(db.query(Dividend).filter(Dividend.account_id.in_(acct_ids)).all())
    if txs:
        today = as_of_date or today_taipei()
        splits_map, ref_closes = load_splits_and_ref_closes(
            db, provider, txs, as_of_date=today, price_series=price_series
        )
        txs, divs = normalize_records_for_splits(
            txs, divs, splits_map, ref_closes=ref_closes, as_of_date=today
        )
    return accounts, txs, divs


@router.get("/summary", response_model=PortfolioSummaryResponse)
def get_portfolio_summary(
    background_tasks: BackgroundTasks,
    force_refresh: bool = Query(default=False),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    now_ts = time.time()
    last_ts = get_last_dividend_sync_ts(effective_user.id)
    if force_refresh or (now_ts - last_ts > _AUTO_DIV_SYNC_TTL):
        if os.environ.get("PYTEST_CURRENT_TEST") or background_tasks is None:
            try:
                sync_dividends_from_market(db, provider, user_id=effective_user.id)
            except Exception as exc:
                db.rollback()
                logger.warning("Summary auto dividend sync failed (user_id=%s): %s", effective_user.id, exc)
        else:
            background_tasks.add_task(_run_summary_dividend_sync_bg, provider, effective_user.id)

    today = today_taipei()
    accounts, txs, divs = _load_portfolio_data(db, effective_user.id, provider=provider, as_of_date=today)
    prefs = get_user_preferences(db, effective_user.id)
    cost_method = str(prefs["cost_basis_method"])
    inc_interest = bool(prefs["include_accrued_interest"])

    margin_dates = [
        t.trade_date for t in txs if t.market.upper() == "TW" and t.tx_type.startswith("MARGIN")
    ]
    cal_start = min(margin_dates) if margin_dates else (today - timedelta(days=14))
    tw_holidays, max_tw_cal_date = load_tw_non_trading_dates(
        db, provider=provider, start_date=cal_start, end_date=today
    )

    state = compute_accounting_state(
        accounts,
        txs,
        divs,
        as_of_date=today,
        strict=False,
        cost_basis_method=cost_method,
        include_accrued_interest=inc_interest,
        tw_non_trading_dates=tw_holidays,
        max_known_calendar_date=max_tw_cal_date,
    )

    # Collect active symbols
    symbols_with_market: List[Tuple[str, str]] = []
    seen = set()
    for (_, sym, _), lots in state.lots.items():
        if lots and sym not in seen:
            symbols_with_market.append((sym, lots[0].market))
            seen.add(sym)

    quotes, usd_twd, updated_at = provider.get_quotes(symbols_with_market, force_refresh=force_refresh)
    effective_session_date = resolve_effective_tw_session_date(tw_non_trading_dates=tw_holidays)
    us_opened_today = is_us_regular_session_opened(effective_session_date)

    # DB historical fallback: if any quote still has price == prev_close (e.g. TWSE MIS on weekends/holidays
    # when yfinance was transiently unavailable), backfill prev_close from MarketPriceCache so Friday's
    # session P&L is still displayed accurately.
    flat_syms = [
        sym
        for sym, _ in symbols_with_market
        if sym in quotes and quotes[sym].price > 0 and abs(quotes[sym].price - quotes[sym].prev_close) <= 1e-6
    ]
    if flat_syms:
        recent_rows = (
            db.query(MarketPriceCache.symbol, MarketPriceCache.price_date, MarketPriceCache.close_price)
            .filter(
                MarketPriceCache.symbol.in_(flat_syms),
                MarketPriceCache.price_date >= effective_session_date - timedelta(days=14),
                MarketPriceCache.price_date <= effective_session_date,
            )
            .order_by(MarketPriceCache.symbol.asc(), MarketPriceCache.price_date.desc())
            .all()
        )
        by_sym_closes: Dict[str, List[Tuple[date, float]]] = {}
        for r_sym, r_date, r_close in recent_rows:
            if r_close and r_close > 0:
                by_sym_closes.setdefault(r_sym, []).append((r_date, float(r_close)))
        for sym in flat_syms:
            closes = by_sym_closes.get(sym, [])
            if len(closes) >= 2 and abs(closes[0][1] - quotes[sym].price) <= 1e-4:
                prior_close = closes[1][1]
                if prior_close > 0 and abs(prior_close - quotes[sym].price) > 1e-6:
                    quotes[sym].prev_close = prior_close

    return build_portfolio_summary(
        accounts=accounts,
        state=state,
        quotes=quotes,
        usd_twd_rate=usd_twd,
        quotes_updated_at=updated_at,
        as_of_date=today,
        include_accrued_interest=inc_interest,
        tw_non_trading_dates=tw_holidays,
        max_known_calendar_date=max_tw_cal_date,
        exclude_us_day_change=(not us_opened_today),
        day_change_date=effective_session_date,
    )


@router.post("/refresh", response_model=PortfolioSummaryResponse)
def refresh_quotes(
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    return get_portfolio_summary(
        force_refresh=True,
        background_tasks=background_tasks,
        db=db,
        provider=provider,
        effective_user=effective_user,
    )


def _build_history_for_user_id(
    db: Session,
    provider: MarketDataProvider,
    user_id: int,
    range_upper: str,
) -> HistoryResponse:
    accounts_orm = db.query(Account).filter(Account.user_id == user_id).all()
    acct_ids = [a.id for a in accounts_orm]
    accounts = orm_to_account_configs(accounts_orm)
    if not acct_ids:
        return HistoryResponse(range_key=range_upper, points=[])

    raw_txs = orm_to_tx_records(db.query(Transaction).filter(Transaction.account_id.in_(acct_ids)).all())
    raw_divs = orm_to_dividend_records(db.query(Dividend).filter(Dividend.account_id.in_(acct_ids)).all())
    if not raw_txs and not raw_divs:
        return HistoryResponse(range_key=range_upper, points=[])

    today = today_taipei()
    all_dates = [t.trade_date for t in raw_txs] + [d.pay_date for d in raw_divs]
    first_date = min(all_dates)

    sym_set = {(normalize_symbol(t.symbol), t.market.upper()) for t in raw_txs}
    for t in raw_txs:
        if t.target_symbol:
            tsym = normalize_symbol(t.target_symbol)
            tmkt = "TW" if is_tw_symbol(tsym) else "US"
            sym_set.add((tsym, tmkt))
    symbols_with_market = list(sym_set)

    prefs = get_user_preferences(db, user_id)
    quotes, usd_twd, _ = provider.get_quotes(symbols_with_market, force_refresh=False)
    after_tw_open = now_taipei().hour >= 9
    use_cache = not bool(os.environ.get("PYTEST_CURRENT_TEST"))
    fp = _compute_history_fingerprint(
        accounts_orm, raw_txs, raw_divs, prefs, today, after_tw_open, quotes, usd_twd
    )
    cache_key = (user_id, fp)

    if use_cache:
        now_ts = time.time()
        with _FULL_HISTORY_CACHE_LOCK:
            hit = _FULL_HISTORY_CACHE.get(cache_key)
            if hit is not None and (now_ts - hit[0]) < _FULL_HISTORY_TTL:
                return _slice_history_response(hit[1], range_upper, hit[2], hit[3])

    user_lock = _get_history_user_lock(user_id)
    with user_lock:
        if use_cache:
            now_ts = time.time()
            with _FULL_HISTORY_CACHE_LOCK:
                hit = _FULL_HISTORY_CACHE.get(cache_key)
                if hit is not None and (now_ts - hit[0]) < _FULL_HISTORY_TTL:
                    return _slice_history_response(hit[1], range_upper, hit[2], hit[3])

        price_series, fx_series = provider.get_historical_closes(db, symbols_with_market, first_date, today)
        # Copy series dicts before overlaying live quotes so we never mutate provider's in-memory cache
        price_series = {k: dict(v) for k, v in price_series.items()}
        fx_series = dict(fx_series)

        # Determine effective end date so pre-market / weekend / holiday sessions do not stamp
        # yesterday's close onto today and create a bogus 0-P&L bar while 今日漲跌損益 shows the latest session.
        hist_max_dates = [max(s.keys()) for s in price_series.values() if s]
        latest_hist_date = max(hist_max_dates) if hist_max_dates else None
        has_event_today = any(d == today for d in all_dates)

        # Between 00:00-08:59 Asia/Taipei time or on weekends, neither TW (09:00) nor US (21:30/22:30)
        # has opened a new session for `today` yet (US overnight session belongs to the previous weekday).
        if not has_event_today and (today.weekday() >= 5 or not after_tw_open):
            effective_end_date = max(prev_weekday(today), first_date)
        else:
            effective_end_date = today

        # Also roll back to latest_hist_date on weekday holidays when live quotes haven't moved at all
        if (
            latest_hist_date is not None
            and latest_hist_date < effective_end_date
            and not any(d > latest_hist_date for d in all_dates)
        ):
            compared = 0
            any_moved = False
            for sym, q in quotes.items():
                if q.price > 0 and sym in price_series and latest_hist_date in price_series[sym]:
                    compared += 1
                    if abs(q.price - price_series[sym][latest_hist_date]) > 1e-4:
                        any_moved = True
                        break
            if compared > 0 and not any_moved:
                effective_end_date = latest_hist_date

        # Find immediate prior trading date strictly before effective_end_date to align prev_close accurately
        prior_hist_dates = [
            d for s in price_series.values() for d in s.keys() if d < effective_end_date
        ]
        if prior_hist_dates:
            prev_trading_date = max(prior_hist_dates)
        else:
            prev_trading_date = prev_weekday(effective_end_date)

        # Check whether US regular session has opened for effective_end_date yet.
        # If not (e.g. TW daytime/evening 09:00-21:30/22:30 TWT), US quotes still reflect prev_trading_date's
        # close — keep yesterday's US move on prev_trading_date and carry flat onto effective_end_date (0 today).
        us_opened_for_end = is_us_regular_session_opened(effective_end_date)
        sym_market_map = {sym: mkt for sym, mkt in symbols_with_market}

        # Overlay latest live quotes onto effective_end_date and align prev_close on prev_trading_date
        # so the latest bar of 每日損益 stays synchronized with 今日漲跌損益.
        for sym, q in quotes.items():
            if q.price <= 0:
                continue
            series = price_series.setdefault(sym, {})
            is_us = sym_market_map.get(sym, "TW") == "US"
            if is_us and not us_opened_for_end:
                if prev_trading_date >= first_date:
                    series[prev_trading_date] = q.price
                series[effective_end_date] = q.price
            else:
                has_prior_hist = any(d < effective_end_date for d in series.keys())
                if q.prev_close > 0:
                    if not has_prior_hist and first_date <= prev_trading_date:
                        series[first_date] = q.prev_close
                    # Only backfill prev_trading_date if missing from historical cache
                    # (avoid overwriting real historical closes on ex-dividend dates)
                    if prev_trading_date >= first_date and prev_trading_date not in series:
                        series[prev_trading_date] = q.prev_close
                series[effective_end_date] = q.price
        if usd_twd > 0:
            fx_series[effective_end_date] = usd_twd

        # Normalize pre-split raw trade inputs to post-split basis using aligned historical closes
        splits_map, ref_closes = load_splits_and_ref_closes(
            db, provider, raw_txs, as_of_date=effective_end_date, price_series=price_series
        )
        txs, divs = normalize_records_for_splits(
            raw_txs, raw_divs, splits_map, ref_closes=ref_closes, as_of_date=effective_end_date
        )

        margin_dates = [
            t.trade_date for t in txs if t.market.upper() == "TW" and t.tx_type.startswith("MARGIN")
        ]
        tw_holidays, max_tw_cal_date = (
            load_tw_non_trading_dates(db, provider=provider, start_date=min(margin_dates), end_date=effective_end_date)
            if margin_dates
            else (set(), None)
        )
        full_hist = compute_historical_equity_curve(
            accounts=accounts,
            transactions=txs,
            dividends=divs,
            price_series=price_series,
            fx_series=fx_series,
            range_key="ALL",
            as_of_date=effective_end_date,
            fallback_fx=usd_twd,
            cost_basis_method=str(prefs["cost_basis_method"]),
            include_accrued_interest=bool(prefs["include_accrued_interest"]),
            tw_non_trading_dates=tw_holidays,
            max_known_calendar_date=max_tw_cal_date,
        )

        if use_cache:
            with _FULL_HISTORY_CACHE_LOCK:
                if len(_FULL_HISTORY_CACHE) > 64:
                    _FULL_HISTORY_CACHE.clear()
                _FULL_HISTORY_CACHE[cache_key] = (time.time(), full_hist, effective_end_date, first_date)

        return _slice_history_response(full_hist, range_upper, effective_end_date, first_date)


@router.get("/history", response_model=HistoryResponse)
def get_portfolio_history(
    range: str = Query(default="ALL", pattern="^(1M|3M|6M|YTD|1Y|ALL|1m|3m|6m|ytd|1y|all)$"),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    return _build_history_for_user_id(db, provider, effective_user.id, range.upper())


@router.get("/realized-stats", response_model=RealizedStatsResponse)
def get_realized_stats(
    granularity: Literal["monthly", "yearly"] = Query(default="monthly"),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    today = today_taipei()
    accounts, txs, divs = _load_portfolio_data(db, effective_user.id, provider=provider)
    prefs = get_user_preferences(db, effective_user.id)
    margin_dates = [
        t.trade_date for t in txs if t.market.upper() == "TW" and t.tx_type.startswith("MARGIN")
    ]
    tw_holidays, max_tw_cal_date = (
        load_tw_non_trading_dates(db, provider=provider, start_date=min(margin_dates), end_date=today)
        if margin_dates
        else (set(), None)
    )
    state = compute_accounting_state(
        accounts,
        txs,
        divs,
        strict=False,
        cost_basis_method=str(prefs["cost_basis_method"]),
        include_accrued_interest=bool(prefs["include_accrued_interest"]),
        tw_non_trading_dates=tw_holidays,
        max_known_calendar_date=max_tw_cal_date,
    )
    return build_realized_stats(state, granularity=granularity)


@router.get("/stocks/search", response_model=List[StockSearchItem])
def search_stocks(
    q: str = Query(default="", max_length=64),
    limit: int = Query(default=12, ge=1, le=30),
    include_users: bool = Query(default=False),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    cleaned = q.strip()
    if not cleaned:
        return []
    items: List[StockSearchItem] = []
    if include_users:
        matched_users = (
            db.query(User)
            .filter(
                User.id != effective_user.id,
                func.lower(User.username).contains(cleaned.lower()),
            )
            .order_by(User.username.asc())
            .limit(min(5, limit))
            .all()
        )
        for u in matched_users:
            items.append(
                StockSearchItem(
                    symbol=u.username,
                    name="用戶投組",
                    market="USER",
                    is_etf=False,
                    exchange="USER",
                )
            )
    rem = max(0, limit - len(items))
    if rem > 0:
        items.extend(StockSearchItem(**item) for item in provider.search_stocks(cleaned, limit=rem))
    return items


@router.get("/quote", response_model=LiveQuoteResponse)
def get_single_quote(
    symbol: str = Query(..., min_length=1, max_length=32),
    market: Optional[Literal["TW", "US"]] = Query(default=None),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    _: User = Depends(get_current_user),
):
    sym = normalize_symbol(symbol)
    if sym.endswith(".TW"):
        sym = sym[:-3]
        mkt = "TW"
    elif sym.endswith(".TWO"):
        sym = sym[:-4]
        mkt = "TW"
    else:
        mkt = market or ("TW" if (sym in ("^TWII", "^TWOII") or is_tw_symbol(sym)) else "US")

    quotes, usd_twd, updated_at = provider.get_quotes([(sym, mkt)], force_refresh=False)
    q = quotes.get(sym)
    if q is None or q.price <= 0:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"查無 {sym} 的即時報價，請確認代號或手動輸入價格",
        )
    name = (
        (q.company_name or "").strip()
        or BENCHMARK_PRESETS.get(sym)
        or resolve_known_company_name(sym)
        or sym
    )
    return LiveQuoteResponse(
        symbol=sym,
        name=name,
        market="TW" if mkt == "TW" else "US",
        currency="TWD" if mkt == "TW" else "USD",
        price=round(q.price, 4),
        prev_close=round(q.prev_close if q.prev_close > 0 else q.price, 4),
        usd_twd_rate=round(usd_twd, 4),
        source=q.source,
        updated_at=q.updated_at or updated_at,
    )


@router.get("/benchmark/presets")
def get_benchmark_presets(_: User = Depends(get_current_user)):
    return [{"symbol": k, "name": v} for k, v in BENCHMARK_PRESETS.items()]


_BENCHMARK_ALIASES: Dict[str, str] = {
    "加權指數": "^TWII",
    "台灣加權指數": "^TWII",
    "大盤": "^TWII",
    "TWII": "^TWII",
    "標普500": "^GSPC",
    "S&P500": "^GSPC",
    "S&P 500": "^GSPC",
    "SP500": "^GSPC",
    "GSPC": "^GSPC",
    "費城半導體": "^SOX",
    "費半": "^SOX",
    "SOX": "^SOX",
    "那斯達克": "^IXIC",
    "納斯達克": "^IXIC",
    "NASDAQ": "^IXIC",
}


def _resolve_benchmark_symbol(raw_symbol: str, provider: MarketDataProvider) -> str:
    cleaned = raw_symbol.strip()
    if not cleaned:
        return ""
    alias_hit = _BENCHMARK_ALIASES.get(cleaned.upper()) or _BENCHMARK_ALIASES.get(cleaned)
    if alias_hit:
        return alias_hit
    # Handle "2330 台積電" or "台積電 2330"
    parts = cleaned.split()
    if len(parts) >= 2:
        if all(c.isalnum() or c in ".-^" for c in parts[0]):
            return parts[0].upper()
        if all(c.isalnum() or c in ".-^" for c in parts[-1]):
            return parts[-1].upper()
    # If input contains CJK characters (e.g. "台積電", "元大台灣50"), search directory
    if any("\u4e00" <= ch <= "\u9fff" for ch in cleaned):
        hits = provider.search_stocks(cleaned, limit=5)
        if hits:
            return str(hits[0]["symbol"]).strip().upper()
    return cleaned.upper()


def _resolve_target_user(db: Session, raw_symbol: str) -> Optional[User]:
    cleaned = raw_symbol.strip()
    if cleaned.lower().startswith("user:"):
        cleaned = cleaned[5:].strip()
    elif cleaned.startswith("@"):
        cleaned = cleaned[1:].strip()
    if cleaned.endswith("用戶投組"):
        cleaned = cleaned[:-4].strip()
    if not cleaned:
        return None
    if cleaned.upper() in _BENCHMARK_ALIASES or cleaned in _BENCHMARK_ALIASES:
        return None
    if cleaned.startswith("^") or cleaned.upper().endswith(".TW") or cleaned.upper().endswith(".TWO"):
        return None
    return (
        db.query(User)
        .filter(func.lower(User.username) == cleaned.lower())
        .first()
    )


@router.get("/benchmark", response_model=BenchmarkResponse)
def get_benchmark_comparison(
    symbol: str = Query(default="^TWII"),
    range: str = Query(default="6M", pattern="^(1M|3M|6M|YTD|1Y|ALL|1m|3m|6m|ytd|1y|all)$"),
    include_dividends: bool = Query(default=False),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    # Strictly compare price-only (不含息) on BOTH real portfolio and shadow benchmark
    # so price indices (^TWII / ^GSPC / ^SOX) and ETFs stay 100% apples-to-apples.
    _ = include_dividends
    effective_include_dividends = False

    history = _build_history_for_user_id(db, provider, effective_user.id, range.upper())
    effective_end = (
        history.points[-1].date
        if history.points
        else resolve_effective_tw_session_date()
    )
    history = pad_history_to_full_window(history, range_key=range, as_of_date=effective_end)

    target_user = _resolve_target_user(db, symbol)
    if target_user is not None:
        target_history = _build_history_for_user_id(db, provider, target_user.id, "ALL")
        bench_prices = {
            pt.date: float(pt.nav_excl_div)
            for pt in target_history.points
            if pt.nav_excl_div and pt.nav_excl_div > 0
        }
        if not bench_prices:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"找不到用戶「{target_user.username}」的交易紀錄，無法進行績效對比",
            )
        if history.points:
            window_start_d = history.points[0].date
            first_target_d = min(bench_prices.keys())
            if first_target_d > window_start_d:
                anchor_d = first_target_d - timedelta(days=1)
                if anchor_d >= window_start_d and anchor_d not in bench_prices:
                    bench_prices[anchor_d] = 1.0
        return compute_benchmark_comparison(
            history=history,
            benchmark_prices=bench_prices,
            benchmark_symbol=target_user.username,
            benchmark_name_override=f"{target_user.username}（用戶投組）",
            range_key=range.upper(),
            include_dividends=effective_include_dividends,
            benchmark_dividends=None,
        )

    normalized_symbol = _resolve_benchmark_symbol(symbol, provider)

    start_d = history.points[0].date
    end_d = history.points[-1].date
    bench_prices = dict(provider.get_benchmark_history(db, normalized_symbol, start_d, end_d))
    if not bench_prices:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"找不到此股票或查無可用基準資料：{normalized_symbol}",
        )
    sym_upper = normalized_symbol
    is_tw_bench = (sym_upper in ("^TWII", "^TWOII")) or is_tw_symbol(sym_upper)

    # Convert USD-denominated benchmarks (^GSPC, ^SOX, ^IXIC, QQQ, VOO, SPY, etc.) into TWD
    # using historical USD/TWD FX so Shadow Portfolio compares apples-to-apples against TWD net assets.
    if not is_tw_bench and bench_prices:
        _, fx_series = provider.get_historical_closes(db, [], start_d, end_d)
        _, live_fx, _ = provider.get_quotes([], force_refresh=False)
        fx_map = dict(fx_series)
        if live_fx > 0:
            fx_map[end_d] = live_fx
        sorted_fx_dates = sorted(fx_map.keys())
        fallback_fx = live_fx if live_fx > 0 else 32.2

        def _fx_for_date(target_d: date) -> float:
            if target_d in fx_map and fx_map[target_d] > 0:
                return fx_map[target_d]
            prior = [d for d in sorted_fx_dates if d <= target_d]
            if prior:
                return fx_map[prior[-1]]
            return fx_map[sorted_fx_dates[0]] if sorted_fx_dates else fallback_fx

        bench_prices = {d: px * _fx_for_date(d) for d, px in bench_prices.items()}

    return compute_benchmark_comparison(
        history=history,
        benchmark_prices=bench_prices,
        benchmark_symbol=symbol,
        range_key=range.upper(),
        include_dividends=effective_include_dividends,
        benchmark_dividends=None,
    )
