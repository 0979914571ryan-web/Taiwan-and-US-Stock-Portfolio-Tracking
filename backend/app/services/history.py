"""
Dynamic Historical Equity Curve & Benchmark Comparison Engine.

Key features:
- Zero reliance on scheduled daily snapshots: dynamically replays historical transactions
  and dividends against cached historical closing prices + historical USD/TWD FX rates.
- Cross-market holiday alignment using pandas Forward-Fill (ffill) across Taiwan & US markets.
- Rigorous GIPS-compliant Daily Time-Weighted Rate of Return (TWR / 淨值法):
  isolates pure investment performance from external cash inflows/outflows (buys, sells,
  margin repayments, pledge loans/releases), so adding or removing capital cannot inflate
  or distort benchmark comparison returns.
- Institutional risk-adjusted benchmark analytics: Alpha, CAGR, Max Drawdown,
  Annualized Volatility, Sharpe Ratio, Beta, Win Rate, Tracking Error & Information Ratio.
"""

from __future__ import annotations

import math
from datetime import date, timedelta
from typing import Dict, List, Optional, Set, Tuple

import numpy as np
import pandas as pd

from app.schemas import BenchmarkPoint, BenchmarkResponse, HistoryPoint, HistoryResponse
from app.services.accounting import (
    AccountConfig,
    AccountingState,
    DividendRecord,
    EPS,
    TxRecord,
    _tx_priority,
    apply_dividend,
    apply_transaction,
    normalize_symbol,
)
from app.services.margin import calculate_accrued_interest


BENCHMARK_PRESETS: Dict[str, str] = {
    "^TWII": "台灣加權指數 (TAIEX)",
    "0050.TW": "元大台灣50 (0050)",
    "^GSPC": "S&P 500 指數",
    "^SOX": "費城半導體指數 (SOX)",
}

RISK_FREE_RATE_ANNUAL = 0.015  # 1.5% TWD benchmark risk-free rate


def resolve_range_start(range_key: str, as_of_date: date, first_tx_date: date) -> date:
    key = range_key.upper()
    if key == "1M":
        start = as_of_date - timedelta(days=30)
    elif key == "3M":
        start = as_of_date - timedelta(days=90)
    elif key == "6M":
        start = as_of_date - timedelta(days=180)
    elif key == "YTD":
        start = date(as_of_date.year, 1, 1)
    elif key == "1Y":
        start = as_of_date - timedelta(days=365)
    else:  # ALL
        start = first_tx_date
    return max(first_tx_date, start)


def resolve_window_start_unclamped(
    range_key: str,
    as_of_date: date,
    fallback_start: Optional[date] = None,
) -> date:
    """Resolve the full calendar start date of a range window without clamping to first_tx_date."""
    key = range_key.upper()
    if key == "1M":
        return as_of_date - timedelta(days=30)
    if key == "3M":
        return as_of_date - timedelta(days=90)
    if key == "6M":
        return as_of_date - timedelta(days=180)
    if key == "YTD":
        return date(as_of_date.year, 1, 1)
    if key == "1Y":
        return as_of_date - timedelta(days=365)
    if fallback_start is not None:
        return fallback_start
    return as_of_date - timedelta(days=365)


def _zero_history_point(d: date) -> HistoryPoint:
    return HistoryPoint(
        date=d,
        total_market_value_twd=0.0,
        total_debt_twd=0.0,
        net_assets_twd=0.0,
        invested_capital_twd=0.0,
        daily_pnl_twd=0.0,
        daily_return_pct=0.0,
        daily_mv_pnl_twd=0.0,
        daily_mv_return_pct=0.0,
        daily_paper_pnl_twd=0.0,
        daily_paper_return_pct=0.0,
        cum_realized_pnl_twd=0.0,
        cum_cash_dividends_twd=0.0,
        daily_cash_flow_twd=0.0,
        return_excl_div_pct=0.0,
        return_incl_div_pct=0.0,
        nav_excl_div=1.0,
        nav_incl_div=1.0,
    )


def pad_history_to_full_window(
    history: HistoryResponse,
    range_key: str,
    as_of_date: date,
) -> HistoryResponse:
    """
    Ensure `history.points` covers the full requested calendar window `[window_start, end_date]`
    for benchmark comparison charts when the portfolio had NO transactions prior to the
    first point (i.e. `starts_at_inception=True` or completely empty history).

    CRITICAL: Never prepend zero-value points when `starts_at_inception=False` (sub-period slice
    where the user already held positions before the window, e.g. `desired_start` is a weekend
    and the first sliced trading day is Monday), otherwise opening Net Equity would be treated
    as instant profit from NT$0 and cause a massive vertical spike.
    """
    rk = range_key.upper()
    if history.points:
        if not history.starts_at_inception:
            return history
        end_d = history.points[-1].date
        first_pt_date = history.points[0].date
        desired_start = resolve_window_start_unclamped(rk, end_d, fallback_start=first_pt_date)
        if desired_start >= first_pt_date:
            return history
        end_before = first_pt_date - timedelta(days=1)
        b_dates = [ts.date() for ts in pd.date_range(start=desired_start, end=end_before, freq="B")]
        lead_dates_set = set(b_dates)
        lead_dates_set.add(desired_start)
        lead_dates = sorted(d for d in lead_dates_set if d < first_pt_date)
        if not lead_dates:
            return history
        leading_points = [_zero_history_point(d) for d in lead_dates]
        return HistoryResponse(
            range_key=rk,
            starts_at_inception=False,
            points=leading_points + list(history.points),
        )

    end_d = as_of_date
    desired_start = resolve_window_start_unclamped(rk, end_d, fallback_start=end_d - timedelta(days=365))
    if desired_start > end_d:
        desired_start = end_d
    b_dates = [ts.date() for ts in pd.date_range(start=desired_start, end=end_d, freq="B")]
    all_dates_set = set(b_dates)
    all_dates_set.add(desired_start)
    all_dates_set.add(end_d)
    all_dates = sorted(all_dates_set)
    return HistoryResponse(
        range_key=rk,
        starts_at_inception=False,
        points=[_zero_history_point(d) for d in all_dates],
    )


def build_aligned_price_frame(
    price_series: Dict[str, Dict[date, float]],
    start_date: date,
    end_date: date,
    extra_dates: Optional[List[date]] = None,
    bfill_limit: Optional[int] = 5,
    unbounded_bfill_keys: Optional[set[str]] = None,
) -> pd.DataFrame:
    """
    Build a cross-market holiday-aligned daily DataFrame of prices (indexed by python date).
    Uses business days (Mon-Fri) unioned with any transaction dates & end_date,
    then forward-fills across TW/US market holidays so curves remain smooth with no gaps.

    For stock symbols, backfill is capped at `bfill_limit` trading days so a newly listed or
    unmapped ticker with only today's live quote never leaks future prices months backward.
    """
    if start_date > end_date:
        return pd.DataFrame()

    b_dates = [ts.date() for ts in pd.date_range(start=start_date, end=end_date, freq="B")]
    all_dates_set = set(b_dates)
    all_dates_set.add(start_date)
    all_dates_set.add(end_date)
    if extra_dates:
        for d in extra_dates:
            if start_date <= d <= end_date:
                all_dates_set.add(d)

    for series in price_series.values():
        for d in series.keys():
            if start_date <= d <= end_date:
                all_dates_set.add(d)

    sorted_dates = sorted(all_dates_set)
    df = pd.DataFrame(index=sorted_dates)
    unbounded = unbounded_bfill_keys or {"__USDTWD__"}

    for sym, series in price_series.items():
        if not series:
            df[sym] = np.nan
            continue
        s = pd.Series(series).sort_index()
        combined_idx = sorted(set(sorted_dates) | set(s.index))
        reindexed = s.reindex(combined_idx).ffill()
        if sym in unbounded or bfill_limit is None:
            aligned = reindexed.bfill().reindex(sorted_dates)
        else:
            aligned = reindexed.bfill(limit=bfill_limit).reindex(sorted_dates)
        df[sym] = aligned.values

    return df


def compute_historical_equity_curve(
    accounts: Dict[int, AccountConfig],
    transactions: List[TxRecord],
    dividends: List[DividendRecord],
    price_series: Dict[str, Dict[date, float]],
    fx_series: Dict[date, float],
    range_key: str = "ALL",
    as_of_date: Optional[date] = None,
    fallback_fx: float = 32.0,
    cost_basis_method: str = "FIFO",
    include_accrued_interest: bool = True,
    tw_non_trading_dates: Optional[Set[date]] = None,
    max_known_calendar_date: Optional[date] = None,
) -> HistoryResponse:
    """
    Dynamically recalculate daily portfolio valuation and GIPS Time-Weighted Return (TWR)
    from inception to as_of_date, then slice to the requested range_key.
    """
    today = as_of_date or date.today()

    if not transactions and not dividends:
        return HistoryResponse(range_key=range_key.upper(), points=[])

    # Build chronologically sorted event stream
    events: List[Tuple[date, int, int, str, object]] = []
    tx_dates: List[date] = []
    for tx in transactions:
        if tx.trade_date > today:
            continue
        events.append((tx.trade_date, _tx_priority(tx.tx_type), tx.id, "TX", tx))
        tx_dates.append(tx.trade_date)

    for div in dividends:
        if div.pay_date > today:
            continue
        prio = 0 if div.dividend_type == "STOCK" else 5
        events.append((div.pay_date, prio, div.id, "DIV", div))
        tx_dates.append(div.pay_date)

    if not events:
        return HistoryResponse(range_key=range_key.upper(), points=[])

    events.sort(key=lambda e: (e[0], e[1], e[2]))
    first_date = events[0][0]

    # Align prices + FX across TW/US holidays
    combined_prices = dict(price_series)
    combined_prices["__USDTWD__"] = fx_series if fx_series else {first_date: fallback_fx}

    price_df = build_aligned_price_frame(
        combined_prices,
        start_date=first_date,
        end_date=today,
        extra_dates=tx_dates,
        bfill_limit=5,
        unbounded_bfill_keys={"__USDTWD__"},
    )

    state = AccountingState()
    event_idx = 0
    total_events = len(events)

    all_points: List[HistoryPoint] = []
    display_start = resolve_range_start(range_key, today, first_date)

    # Track last known native trade price per symbol as graceful fallback if historical quote missing
    last_tx_price: Dict[str, float] = {}

    # Daily TWR (Unitized NAV) state
    prev_equity = 0.0
    prev_paper_equity = 0.0
    prev_d: Optional[date] = None
    nav_excl = 1.0
    nav_incl = 1.0

    for d in price_df.index:
        day_cf = 0.0
        day_gross_cf = 0.0
        day_inflow = 0.0
        day_div = 0.0

        # Apply all events on or before date d and collect exact external cash flows
        while event_idx < total_events and events[event_idx][0] <= d:
            _, _, _, kind, obj = events[event_idx]
            if kind == "TX":
                tx = obj  # type: ignore[assignment]
                sym = normalize_symbol(tx.symbol)
                if tx.price > 0:
                    last_tx_price[sym] = tx.price
                prev_realized_len = len(state.realized_events)
                tx_cf = apply_transaction(
                    state,
                    tx,
                    accounts.get(tx.account_id),
                    strict=False,
                    cost_basis_method=cost_basis_method,
                    include_accrued_interest=include_accrued_interest,
                    tw_non_trading_dates=tw_non_trading_dates,
                    max_known_calendar_date=max_known_calendar_date,
                )
                tx_fx = tx.fx_rate if (tx.fx_rate and tx.fx_rate > 0) else 1.0
                tx_fee_tax_twd = (
                    (tx.fee + tx.tax) * tx_fx
                    if tx.tx_type in ("BUY", "SELL", "MARGIN_BUY", "MARGIN_SELL")
                    else 0.0
                )
                tx_settled_int_twd = sum(
                    e.realized_interest_twd for e in state.realized_events[prev_realized_len:]
                )
                day_cf += tx_cf
                day_gross_cf += tx_cf - tx_fee_tax_twd - tx_settled_int_twd
                if tx_cf > 0:
                    day_inflow += tx_cf
            else:
                div = obj  # type: ignore[assignment]
                apply_dividend(state, div)
                if div.dividend_type == "CASH" and div.net_amount_twd > 0:
                    day_div += div.net_amount_twd
            event_idx += 1

        # Current FX rate on date d
        fx_val = price_df.at[d, "__USDTWD__"] if "__USDTWD__" in price_df.columns else np.nan
        fx_rate = float(fx_val) if pd.notna(fx_val) and fx_val > 0 else fallback_fx

        # Mark-to-market open lots + compute accrued interest
        total_mv_twd = 0.0
        total_prev_mv_twd = 0.0
        total_margin_loan = 0.0
        total_accrued_int = 0.0

        for (_, symbol, pos_type), lots in state.lots.items():
            for lot in lots:
                if lot.remaining_qty <= EPS:
                    continue
                quote_val = price_df.at[d, symbol] if symbol in price_df.columns else np.nan
                if pd.notna(quote_val) and quote_val > 0:
                    native_price = float(quote_val)
                else:
                    native_price = last_tx_price.get(symbol, lot.unit_price_orig)

                if prev_d is not None and symbol in price_df.columns:
                    prev_quote_val = price_df.at[prev_d, symbol]
                    prev_native_price = (
                        float(prev_quote_val)
                        if pd.notna(prev_quote_val) and prev_quote_val > 0
                        else native_price
                    )
                else:
                    prev_native_price = native_price

                fx_mult = fx_rate if lot.market == "US" else 1.0
                total_mv_twd += lot.remaining_qty * native_price * fx_mult
                total_prev_mv_twd += lot.remaining_qty * prev_native_price * fx_mult

                if pos_type == "MARGIN" and lot.remaining_loan_twd > EPS:
                    total_margin_loan += lot.remaining_loan_twd
                    if include_accrued_interest:
                        total_accrued_int += calculate_accrued_interest(
                            lot.remaining_loan_twd,
                            lot.interest_rate,
                            lot.trade_date,
                            d,
                            market=lot.market,
                            is_margin=True,
                            tw_non_trading_dates=tw_non_trading_dates,
                            max_known_calendar_date=max_known_calendar_date,
                        )

        total_pledge_loan = 0.0
        for pledges in state.pledge_lots.values():
            for p in pledges:
                if p.remaining_loan_twd > EPS:
                    total_pledge_loan += p.remaining_loan_twd
                    if include_accrued_interest:
                        total_accrued_int += calculate_accrued_interest(
                            p.remaining_loan_twd, p.interest_rate, p.trade_date, d
                        )

        total_loan = total_margin_loan + total_pledge_loan
        total_debt = total_loan + total_accrued_int
        net_assets = total_mv_twd - total_debt
        paper_equity = total_mv_twd - total_loan

        # Rigorous GIPS Daily TWR:
        # - Actual daily P&L (`pnl_excl`): net of brokerage fees, securities tax, and daily accrued interest.
        # - Paper daily P&L (`pnl_paper`): pure price & FX mark-to-market change (excl. fees, taxes, and interest).
        pnl_excl = net_assets - day_cf - prev_equity
        pnl_incl = pnl_excl + day_div
        pnl_paper = paper_equity - day_gross_cf - prev_paper_equity

        if prev_equity > 1.0:
            capital_base = prev_equity + max(day_cf, 0.0)
        else:
            capital_base = max(day_cf, day_inflow, 0.0)

        if prev_paper_equity > 1.0:
            paper_base = prev_paper_equity + max(day_gross_cf, 0.0)
        else:
            paper_base = max(day_gross_cf, 0.0)

        r_excl = 0.0
        r_incl = 0.0
        r_paper = 0.0
        if capital_base > 1.0:
            r_excl = max(-0.999, pnl_excl / capital_base)
            r_incl = max(-0.999, pnl_incl / capital_base)
            nav_excl *= 1.0 + r_excl
            nav_incl *= 1.0 + r_incl
        if paper_base > 1.0:
            r_paper = max(-0.999, pnl_paper / paper_base)

        # Holdings market-value day change (exact same methodology as 今日漲跌損益):
        # sum(open_qty * (close_d - prev_close) * fx_d) / sum(open_qty * prev_close * fx_d)
        pnl_mv = total_mv_twd - total_prev_mv_twd
        r_mv = (pnl_mv / total_prev_mv_twd) if total_prev_mv_twd > EPS else 0.0

        prev_equity = net_assets
        prev_paper_equity = paper_equity
        prev_d = d

        ret_excl_pct = (nav_excl - 1.0) * 100.0
        ret_incl_pct = (nav_incl - 1.0) * 100.0
        invested = state.net_contributed_twd

        if d >= display_start:
            all_points.append(
                HistoryPoint(
                    date=d,
                    total_market_value_twd=round(total_mv_twd, 2),
                    total_debt_twd=round(total_debt, 2),
                    net_assets_twd=round(net_assets, 2),
                    invested_capital_twd=round(invested, 2),
                    return_excl_div_pct=round(ret_excl_pct, 2),
                    return_incl_div_pct=round(ret_incl_pct, 2),
                    nav_excl_div=round(nav_excl, 6),
                    nav_incl_div=round(nav_incl, 6),
                    daily_cash_flow_twd=round(day_cf, 2),
                    cum_cash_dividends_twd=round(state.total_cash_dividends_twd, 2),
                    daily_pnl_twd=round(pnl_excl, 2),
                    daily_pnl_incl_div_twd=round(pnl_incl, 2),
                    daily_return_pct=round(r_excl * 100.0, 2),
                    daily_return_incl_div_pct=round(r_incl * 100.0, 2),
                    daily_paper_pnl_twd=round(pnl_paper, 2),
                    daily_paper_return_pct=round(r_paper * 100.0, 2),
                    daily_mv_pnl_twd=round(pnl_mv, 2),
                    daily_mv_return_pct=round(r_mv * 100.0, 2),
                )
            )

    return HistoryResponse(
        range_key=range_key.upper(),
        starts_at_inception=(display_start <= first_date),
        points=all_points,
    )


def _compute_cagr_pct(final_wealth: float, calendar_days: int) -> Optional[float]:
    if calendar_days < 30 or final_wealth <= 0:
        return None
    years = calendar_days / 365.0
    try:
        cagr = (math.pow(final_wealth, 1.0 / years) - 1.0) * 100.0
        return round(cagr, 2) if math.isfinite(cagr) else None
    except (ValueError, OverflowError):
        return None


def _compute_xirr_pct(
    dated_flows: List[Tuple[date, float]],
    end_date: date,
    final_value: float,
) -> Optional[float]:
    """
    Compute annualized Money-Weighted Return (XIRR %) using robust bisection.
    `dated_flows` uses investor perspective: positive = cash invested into portfolio,
    negative = cash withdrawn from portfolio. Terminal value `final_value` is treated
    as an ending cash withdrawal (`-final_value`) on `end_date`.
    """
    if not dated_flows:
        return None
    start_date = dated_flows[0][0]
    cal_days = (end_date - start_date).days
    if cal_days < 30:
        return None

    # Build NPV flows from investor perspective: outflow = -CF, inflow = +final_value
    cfs: List[Tuple[float, float]] = []
    for d, amt in dated_flows:
        if abs(amt) > EPS:
            cfs.append(((d - start_date).days / 365.0, -amt))
    if abs(final_value) > EPS:
        cfs.append((cal_days / 365.0, final_value))

    if not any(v < 0 for _, v in cfs) or not any(v > 0 for _, v in cfs):
        return None

    def npv(rate: float) -> float:
        base = 1.0 + rate
        if base <= 1e-6:
            return float("inf")
        total = 0.0
        for t_yr, amt in cfs:
            try:
                total += amt / math.pow(base, t_yr)
            except OverflowError:
                return float("inf") if amt > 0 else float("-inf")
        return total

    # Find bracket [lo, hi] where npv changes sign
    grid = [-0.95, -0.8, -0.5, -0.2, 0.0, 0.2, 0.5, 1.0, 2.0, 5.0, 15.0, 50.0]
    lo = hi = None
    prev_r = grid[0]
    prev_v = npv(prev_r)
    for r in grid[1:]:
        v = npv(r)
        if math.isfinite(prev_v) and math.isfinite(v):
            if abs(v) < 1e-6:
                return round(r * 100.0, 2)
            if prev_v * v < 0:
                lo, hi = prev_r, r
                break
        prev_r, prev_v = r, v

    if lo is None or hi is None:
        return None

    f_lo = npv(lo)
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        f_mid = npv(mid)
        if not math.isfinite(f_mid):
            return None
        if abs(f_mid) < 1e-5 or (hi - lo) < 1e-7:
            return round(mid * 100.0, 2)
        if f_lo * f_mid <= 0:
            hi = mid
        else:
            lo = mid
            f_lo = f_mid

    return round(0.5 * (lo + hi) * 100.0, 2)


def compute_benchmark_comparison(
    history: HistoryResponse,
    benchmark_prices: Dict[date, float],
    benchmark_symbol: str,
    range_key: str,
    include_dividends: bool = False,
    benchmark_dividends: Optional[Dict[date, float]] = None,
    benchmark_name_override: Optional[str] = None,
) -> BenchmarkResponse:
    """
    Shadow Portfolio Simulation (影子投組模擬法):
    - Mirrors EVERY external self-funded cash flow (in TWD) of the real portfolio
      on the exact same date & exact same TWD amount into the selected benchmark.
    - When slicing to a sub-period (e.g. 1Y/6M/3M/1M/YTD) where the portfolio already
      held opening Net Equity, initializes the Shadow Portfolio with that identical
      opening Net Equity on the start date and mirrors all subsequent cash flows.
    - Computes both TWD wealth comparison (真實總價值 vs 影子總價值 -> 實質超額損益 NT$)
      and Modified Dietz money-weighted return % (shared time-weighted capital base,
      so adding a new transaction on day t never inflates Alpha), plus XIRR and
      risk-adjusted metrics (Max Drawdown, Volatility, Sharpe, Beta, Win Rate).
    """
    raw_sym = benchmark_symbol.strip()
    sym = raw_sym if benchmark_name_override else raw_sym.upper()
    bench_name = benchmark_name_override or BENCHMARK_PRESETS.get(sym, sym)

    if not history.points:
        return BenchmarkResponse(
            benchmark_symbol=sym,
            benchmark_name=bench_name,
            range_key=range_key.upper(),
            include_dividends=include_dividends,
            methodology="SHADOW_PORTFOLIO",
            portfolio_period_return_pct=0.0,
            benchmark_period_return_pct=0.0,
            alpha_pct=0.0,
            points=[],
        )

    dates = [p.date for p in history.points]
    bench_df = build_aligned_price_frame(
        {sym: benchmark_prices},
        start_date=dates[0],
        end_date=dates[-1],
        extra_dates=dates,
        bfill_limit=None,
        unbounded_bfill_keys={sym},
    )

    first_pt = history.points[0]
    base_nav = first_pt.nav_incl_div if include_dividends else first_pt.nav_excl_div
    if base_nav <= EPS:
        base_ret = first_pt.return_incl_div_pct if include_dividends else first_pt.return_excl_div_pct
        base_nav = max(EPS, 1.0 + base_ret / 100.0)

    base_bench_val = (
        bench_df.at[dates[0], sym]
        if (sym in bench_df.columns and dates[0] in bench_df.index)
        else np.nan
    )
    base_bench = float(base_bench_val) if pd.notna(base_bench_val) and base_bench_val > 0 else None

    bench_divs = benchmark_dividends if (include_dividends and benchmark_dividends) else {}

    is_inception_window = bool(history.starts_at_inception and abs(first_pt.daily_cash_flow_twd) > EPS)
    base_real_cum_div = (
        0.0
        if is_inception_window and first_pt.cum_cash_dividends_twd <= EPS
        else first_pt.cum_cash_dividends_twd
    )

    # Shadow Portfolio state
    shadow_units = 0.0
    shadow_cash = 0.0
    cum_shadow_div = 0.0
    net_window_invested = 0.0
    peak_positive_invested = 0.0
    window_cash_flows: List[Tuple[date, float]] = []
    cash_flow_events = 0

    # Unitized wealth series for pure market risk metrics (MDD, Vol, Sharpe, Beta, Win Rate).
    # Keep all leading empty-cash days in `points` (do NOT trim the selected date range),
    # but only start tracking unitized benchmark wealth / drawdowns once capital enters the window.
    port_unit_wealths: List[float] = []
    bench_unit_wealths: List[float] = []
    has_entered = False
    first_active_date: Optional[date] = None
    port_peak = 0.0
    bench_peak = 0.0
    port_mdd = 0.0
    bench_mdd = 0.0
    prev_bench_price: Optional[float] = None
    prev_bench_date: Optional[date] = None
    cur_bench_unit_wealth = 1.0

    points: List[BenchmarkPoint] = []
    start_d = dates[0]

    for idx, pt in enumerate(history.points):
        # 1. Benchmark price on date pt.date
        cur_b_price: Optional[float] = None
        if base_bench is not None and sym in bench_df.columns and pt.date in bench_df.index:
            b_val = bench_df.at[pt.date, sym]
            if pd.notna(b_val) and float(b_val) > 0:
                cur_b_price = float(b_val)
        if cur_b_price is None:
            cur_b_price = prev_bench_price or base_bench

        # 2. Credit benchmark cash dividends (when include_dividends=True) on ex-dividend dates
        day_b_div_per_share = 0.0
        if bench_divs and prev_bench_date is not None and cur_b_price is not None:
            for div_dt, per_share in bench_divs.items():
                if prev_bench_date < div_dt <= pt.date and per_share > 0:
                    day_b_div_per_share += per_share
            if day_b_div_per_share > 0 and shadow_units > EPS:
                cum_shadow_div += shadow_units * day_b_div_per_share

        # 3. Mirror external cash flow into Shadow Portfolio
        if idx == 0:
            opening_cf = first_pt.daily_cash_flow_twd if is_inception_window else first_pt.net_assets_twd
            if abs(opening_cf) > EPS:
                net_window_invested += opening_cf
                peak_positive_invested = max(peak_positive_invested, net_window_invested)
                window_cash_flows.append((pt.date, opening_cf))
                if is_inception_window:
                    cash_flow_events += 1
                if cur_b_price is not None and cur_b_price > EPS:
                    if opening_cf > 0:
                        shadow_units += opening_cf / cur_b_price
                    else:
                        shadow_cash += opening_cf
                else:
                    shadow_cash += opening_cf
        else:
            cf = pt.daily_cash_flow_twd
            if abs(cf) > EPS:
                cash_flow_events += 1
                net_window_invested += cf
                peak_positive_invested = max(peak_positive_invested, net_window_invested)
                window_cash_flows.append((pt.date, cf))

                if cur_b_price is not None and cur_b_price > EPS:
                    if cf > 0:
                        # Repay any prior excess-withdrawal deficit first, then buy benchmark units
                        rem = cf
                        if shadow_cash < 0:
                            repay = min(-shadow_cash, rem)
                            shadow_cash += repay
                            rem -= repay
                        if rem > EPS:
                            shadow_units += rem / cur_b_price
                    else:
                        # Withdraw exact same TWD amount from Shadow Portfolio
                        withdraw = -cf
                        if shadow_cash > 0:
                            take_cash = min(shadow_cash, withdraw)
                            shadow_cash -= take_cash
                            withdraw -= take_cash
                        if withdraw > EPS:
                            shadow_mv = shadow_units * cur_b_price
                            if shadow_mv >= withdraw:
                                shadow_units -= withdraw / cur_b_price
                            else:
                                shadow_units = 0.0
                                shadow_cash -= withdraw - shadow_mv
                else:
                    shadow_cash += cf

        # 4. Evaluate Real Portfolio & Shadow Portfolio Total Wealth in TWD
        window_real_div = max(0.0, pt.cum_cash_dividends_twd - base_real_cum_div) if include_dividends else 0.0
        window_shadow_div = cum_shadow_div if include_dividends else 0.0

        real_val = pt.net_assets_twd + window_real_div
        shadow_mv_now = (shadow_units * cur_b_price) if (cur_b_price is not None and cur_b_price > EPS) else 0.0
        shadow_val = shadow_mv_now + shadow_cash + window_shadow_div

        real_profit = real_val - net_window_invested
        shadow_profit = shadow_val - net_window_invested
        excess_val = real_val - shadow_val

        # 5. Modified Dietz Time-Weighted Average Capital Base (shared by BOTH Real & Shadow)
        # Anchor span_start at the first actual cash flow date in the window so an empty
        # zero-holding opening period does not dilute weights of subsequent contributions.
        span_start = window_cash_flows[0][0] if window_cash_flows else start_d
        total_span = (pt.date - span_start).days
        if total_span <= 0:
            avg_cap = max(abs(window_cash_flows[0][1]) if window_cash_flows else 0.0, peak_positive_invested)
        else:
            avg_cap = 0.0
            weighted_inflows = 0.0
            for cf_idx, (cf_d, cf_amt) in enumerate(window_cash_flows):
                if cf_idx == 0:
                    weight = 1.0
                else:
                    weight = max(0.0, (pt.date - cf_d).days / float(total_span))
                avg_cap += weight * cf_amt
                if cf_amt > 0:
                    weighted_inflows += weight * cf_amt
            # Guard against degenerate/negative denominator if large profit withdrawn early,
            # using time-weighted inflows so a brand-new buy on day t (weight=0) never distorts avg_cap
            floor_cap = max(weighted_inflows * 0.2, 1.0) if weighted_inflows > EPS else 1.0
            avg_cap = max(avg_cap, floor_cap)

        if avg_cap > 1.0:
            port_ret_pct = (real_profit / avg_cap) * 100.0
            shadow_ret_pct = (shadow_profit / avg_cap) * 100.0
        else:
            port_ret_pct = 0.0
            shadow_ret_pct = 0.0

        # 6. Unitized NAV wealths for pure risk metrics (Drawdown, Volatility, Sharpe, Beta, Win Rate)
        is_active_today = abs(pt.net_assets_twd) > EPS or abs(pt.daily_cash_flow_twd) > EPS
        if not has_entered and is_active_today:
            has_entered = True
            first_active_date = pt.date
            # Before entering, wealth is 1.0 so Day-1 intraday drawdown is captured accurately
            port_peak = 1.0
            bench_peak = 1.0

        if not has_entered:
            p_unit_w = 1.0
            b_unit_w = 1.0
            p_dd = 0.0
            b_dd = 0.0
        else:
            cur_nav = pt.nav_incl_div if include_dividends else pt.nav_excl_div
            if cur_nav <= EPS:
                cur_ret = pt.return_incl_div_pct if include_dividends else pt.return_excl_div_pct
                cur_nav = max(EPS, 1.0 + cur_ret / 100.0)
            p_unit_w = cur_nav / base_nav

            if cur_b_price is not None and cur_b_price > EPS:
                if prev_bench_price is None:
                    cur_bench_unit_wealth = 1.0
                else:
                    b_daily_ret = (cur_b_price + day_b_div_per_share - prev_bench_price) / prev_bench_price
                    cur_bench_unit_wealth *= max(0.001, 1.0 + b_daily_ret)
                prev_bench_price = cur_b_price
                prev_bench_date = pt.date
            b_unit_w = cur_bench_unit_wealth

            port_peak = max(port_peak, p_unit_w)
            bench_peak = max(bench_peak, b_unit_w)
            p_dd = ((p_unit_w / port_peak) - 1.0) * 100.0 if port_peak > EPS else 0.0
            b_dd = ((b_unit_w / bench_peak) - 1.0) * 100.0 if bench_peak > EPS else 0.0
            port_mdd = min(port_mdd, p_dd)
            bench_mdd = min(bench_mdd, b_dd)

        port_unit_wealths.append(p_unit_w)
        bench_unit_wealths.append(b_unit_w)

        points.append(
            BenchmarkPoint(
                date=pt.date,
                portfolio_return_pct=round(port_ret_pct, 2),
                benchmark_return_pct=round(shadow_ret_pct, 2),
                portfolio_value_twd=round(real_val, 2),
                shadow_value_twd=round(shadow_val, 2),
                excess_value_twd=round(excess_val, 2),
                portfolio_drawdown_pct=round(p_dd, 2),
                benchmark_drawdown_pct=round(b_dd, 2),
                excess_return_pct=round(port_ret_pct - shadow_ret_pct, 2),
            )
        )

    final_pt = points[-1]
    final_port = final_pt.portfolio_return_pct
    final_bench = final_pt.benchmark_return_pct
    alpha = round(final_port - final_bench, 2)

    final_real_val = final_pt.portfolio_value_twd
    final_shadow_val = final_pt.shadow_value_twd
    final_excess_val = round(final_real_val - final_shadow_val, 2)
    final_real_profit = round(final_real_val - net_window_invested, 2)
    final_shadow_profit = round(final_shadow_val - net_window_invested, 2)

    active_cal_days = (dates[-1] - first_active_date).days if first_active_date is not None else 0
    port_xirr = _compute_xirr_pct(window_cash_flows, dates[-1], final_real_val)
    shadow_xirr = (
        _compute_xirr_pct(window_cash_flows, dates[-1], final_shadow_val)
        if base_bench is not None
        else None
    )
    port_cagr = _compute_cagr_pct(port_unit_wealths[-1], active_cal_days) if has_entered else None
    bench_cagr = (
        _compute_cagr_pct(bench_unit_wealths[-1], active_cal_days)
        if (has_entered and base_bench is not None)
        else None
    )

    # Risk-adjusted analytics from aligned unitized daily returns
    port_vol: Optional[float] = None
    bench_vol: Optional[float] = None
    port_sharpe: Optional[float] = None
    bench_sharpe: Optional[float] = None
    beta_val: Optional[float] = None
    win_rate: Optional[float] = None
    tracking_err: Optional[float] = None
    info_ratio: Optional[float] = None

    if len(port_unit_wealths) >= 2:
        p_arr = np.array(port_unit_wealths, dtype=float)
        b_arr = np.array(bench_unit_wealths, dtype=float)
        raw_p_rets = p_arr[1:] / np.maximum(p_arr[:-1], EPS) - 1.0
        raw_b_rets = b_arr[1:] / np.maximum(b_arr[:-1], EPS) - 1.0
        # Only include intervals where capital was invested entering day i (prev day had holdings)
        # so leading or mid-window empty-cash periods never dilute volatility, drag down Sharpe,
        # or distort Beta / Win Rate / TE / IR.
        in_market_mask = np.array(
            [abs(history.points[i - 1].net_assets_twd) > EPS for i in range(1, len(history.points))],
            dtype=bool,
        )
        p_rets = raw_p_rets[in_market_mask]
        b_rets = raw_b_rets[in_market_mask]
        n_obs = len(p_rets)

        active_mask = (np.abs(p_rets) > 1e-9) | (np.abs(b_rets) > 1e-9)
        if n_obs > 0 and np.any(active_mask):
            wins = np.sum(p_rets[active_mask] > b_rets[active_mask])
            win_rate = round(float(wins) / float(np.sum(active_mask)) * 100.0, 1)

        if n_obs >= 5:
            p_std = float(np.std(p_rets, ddof=1))
            b_std = float(np.std(b_rets, ddof=1))
            port_vol = round(p_std * math.sqrt(252.0) * 100.0, 2)
            bench_vol = round(b_std * math.sqrt(252.0) * 100.0, 2) if base_bench is not None else None

            if n_obs >= 20:
                rf_daily = RISK_FREE_RATE_ANNUAL / 252.0
                if p_std > 1e-9:
                    port_sharpe = round(float(np.mean(p_rets - rf_daily)) / p_std * math.sqrt(252.0), 2)
                if base_bench is not None and b_std > 1e-9:
                    bench_sharpe = round(float(np.mean(b_rets - rf_daily)) / b_std * math.sqrt(252.0), 2)
                    b_var = float(np.var(b_rets, ddof=1))
                    if b_var > 1e-12:
                        cov = float(np.cov(p_rets, b_rets, ddof=1)[0, 1])
                        beta_val = round(cov / b_var, 2)

                excess_daily = p_rets - b_rets
                te_daily = float(np.std(excess_daily, ddof=1))
                if te_daily > 1e-9:
                    tracking_err = round(te_daily * math.sqrt(252.0) * 100.0, 2)
                    info_ratio = round(float(np.mean(excess_daily)) / te_daily * math.sqrt(252.0), 2)

    return BenchmarkResponse(
        benchmark_symbol=sym,
        benchmark_name=bench_name,
        range_key=range_key.upper(),
        include_dividends=include_dividends,
        methodology="SHADOW_PORTFOLIO",
        start_date=dates[0],
        end_date=dates[-1],
        trading_days=len(points),
        cash_flow_events_count=cash_flow_events,
        portfolio_period_return_pct=final_port,
        benchmark_period_return_pct=final_bench,
        alpha_pct=alpha,
        portfolio_final_value_twd=final_real_val,
        shadow_final_value_twd=final_shadow_val,
        excess_value_twd=final_excess_val,
        net_invested_twd=round(net_window_invested, 2),
        portfolio_profit_twd=final_real_profit,
        shadow_profit_twd=final_shadow_profit,
        portfolio_xirr_pct=port_xirr,
        shadow_xirr_pct=shadow_xirr,
        portfolio_cagr_pct=port_cagr,
        benchmark_cagr_pct=bench_cagr,
        portfolio_max_drawdown_pct=round(port_mdd, 2),
        benchmark_max_drawdown_pct=round(bench_mdd, 2),
        portfolio_volatility_pct=port_vol,
        benchmark_volatility_pct=bench_vol,
        portfolio_sharpe=port_sharpe,
        benchmark_sharpe=bench_sharpe,
        beta=beta_val,
        win_rate_pct=win_rate,
        tracking_error_pct=tracking_err,
        information_ratio=info_ratio,
        points=points,
    )
