import logging
import time
from datetime import date, datetime, timedelta
from typing import Dict, List, Literal, Tuple

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.auth import get_current_user, get_effective_user
from app.database import get_db
from app.models import Account, Dividend, Transaction, User
from app.routers.settings import get_user_preferences
from app.schemas import (
    BenchmarkResponse,
    HistoryResponse,
    PortfolioSummaryResponse,
    RealizedStatsResponse,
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
)
from app.services.market_data import MarketDataProvider, get_market_data_provider, is_tw_symbol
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
_AUTO_DIV_SYNC_TTL = 600.0  # 10 minutes per user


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
    force_refresh: bool = Query(default=False),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    now_ts = time.time()
    last_ts = get_last_dividend_sync_ts(effective_user.id)
    if force_refresh or (now_ts - last_ts > _AUTO_DIV_SYNC_TTL):
        try:
            sync_dividends_from_market(db, provider, user_id=effective_user.id)
        except Exception as exc:
            db.rollback()
            logger.warning("Summary auto dividend sync failed (user_id=%s): %s", effective_user.id, exc)

    today = today_taipei()
    accounts, txs, divs = _load_portfolio_data(db, effective_user.id, provider=provider, as_of_date=today)
    prefs = get_user_preferences(db, effective_user.id)
    cost_method = str(prefs["cost_basis_method"])
    inc_interest = bool(prefs["include_accrued_interest"])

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
    effective_session_date = resolve_effective_tw_session_date()
    us_opened_today = is_us_regular_session_opened(effective_session_date)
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
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    return get_portfolio_summary(
        force_refresh=True,
        db=db,
        provider=provider,
        effective_user=effective_user,
    )


@router.get("/history", response_model=HistoryResponse)
def get_portfolio_history(
    range: str = Query(default="ALL", pattern="^(1M|3M|6M|YTD|1Y|ALL|1m|3m|6m|ytd|1y|all)$"),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    accounts_orm = db.query(Account).filter(Account.user_id == effective_user.id).all()
    acct_ids = [a.id for a in accounts_orm]
    accounts = orm_to_account_configs(accounts_orm)
    if not acct_ids:
        return HistoryResponse(range_key=range.upper(), points=[])

    raw_txs = orm_to_tx_records(db.query(Transaction).filter(Transaction.account_id.in_(acct_ids)).all())
    raw_divs = orm_to_dividend_records(db.query(Dividend).filter(Dividend.account_id.in_(acct_ids)).all())
    if not raw_txs and not raw_divs:
        return HistoryResponse(range_key=range.upper(), points=[])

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
    price_series, fx_series = provider.get_historical_closes(db, symbols_with_market, first_date, today)
    quotes, usd_twd, _ = provider.get_quotes(symbols_with_market, force_refresh=False)

    # Determine effective end date so pre-market / weekend / holiday sessions do not stamp
    # yesterday's close onto today and create a bogus 0-P&L bar while 今日漲跌損益 shows the latest session.
    hist_max_dates = [max(s.keys()) for s in price_series.values() if s]
    latest_hist_date = max(hist_max_dates) if hist_max_dates else None
    has_event_today = any(d == today for d in all_dates)

    # Between 00:00-08:59 Asia/Taipei time or on weekends, neither TW (09:00) nor US (21:30/22:30)
    # has opened a new session for `today` yet (US overnight session belongs to the previous weekday).
    if not has_event_today and (today.weekday() >= 5 or now_taipei().hour < 9):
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

    prefs = get_user_preferences(db, effective_user.id)
    margin_dates = [
        t.trade_date for t in txs if t.market.upper() == "TW" and t.tx_type.startswith("MARGIN")
    ]
    tw_holidays, max_tw_cal_date = (
        load_tw_non_trading_dates(db, provider=provider, start_date=min(margin_dates), end_date=effective_end_date)
        if margin_dates
        else (set(), None)
    )
    return compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=divs,
        price_series=price_series,
        fx_series=fx_series,
        range_key=range.upper(),
        as_of_date=effective_end_date,
        fallback_fx=usd_twd,
        cost_basis_method=str(prefs["cost_basis_method"]),
        include_accrued_interest=bool(prefs["include_accrued_interest"]),
        tw_non_trading_dates=tw_holidays,
        max_known_calendar_date=max_tw_cal_date,
    )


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


@router.get("/benchmark/presets")
def get_benchmark_presets(_: User = Depends(get_current_user)):
    return [{"symbol": k, "name": v} for k, v in BENCHMARK_PRESETS.items()]


@router.get("/benchmark", response_model=BenchmarkResponse)
def get_benchmark_comparison(
    symbol: str = Query(default="^TWII"),
    range: str = Query(default="1Y", pattern="^(1M|3M|6M|YTD|1Y|ALL|1m|3m|6m|ytd|1y|all)$"),
    include_dividends: bool = Query(default=True),
    db: Session = Depends(get_db),
    provider: MarketDataProvider = Depends(get_market_data_provider),
    effective_user: User = Depends(get_effective_user),
):
    history = get_portfolio_history(
        range=range,
        db=db,
        provider=provider,
        effective_user=effective_user,
    )
    if not history.points:
        return compute_benchmark_comparison(history, {}, symbol, range.upper(), include_dividends)

    start_d = history.points[0].date
    end_d = history.points[-1].date
    bench_prices = dict(provider.get_benchmark_history(db, symbol, start_d, end_d))
    bench_divs = None
    sym_upper = symbol.strip().upper()
    is_tw_bench = (sym_upper == "^TWII") or is_tw_symbol(sym_upper)
    if include_dividends and not sym_upper.startswith("^"):
        bench_mkt = "TW" if is_tw_bench else "US"
        try:
            bench_divs = dict(_fetch_dividends_safe(provider, db, sym_upper, bench_mkt, start_d, end_d))
        except Exception:
            bench_divs = None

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
        if bench_divs:
            bench_divs = {d: dv * _fx_for_date(d) for d, dv in bench_divs.items()}

    return compute_benchmark_comparison(
        history=history,
        benchmark_prices=bench_prices,
        benchmark_symbol=symbol,
        range_key=range.upper(),
        include_dividends=include_dividends,
        benchmark_dividends=bench_divs,
    )
