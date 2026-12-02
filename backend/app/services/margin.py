"""
Pure Margin, Collateral, Stock Pledge & Leverage Risk Engine.

Computes:
- Daily accrued unrealized interest for open margin and pledge loans:
    * TW Margin: T+2 trading-day settlement to T+2 benchmark settlement (exclusive, 算頭不算尾),
      principal * annual_rate * days / 365, rounded to nearest integer TWD per lot
      (matches Taiwan brokerage statements such as Yuanta).
    * Stock Pledge / Non-TW: calendar days from disbursement date, principal * annual_rate * days / 365.
- Margin maintenance ratio (per account & overall), truncated (無條件捨去) to 2 decimals per TWSE convention:
    (margin_holdings_mv + sum(collateral_locked_mv * haircut)) / total_margin_loan * 100%
- Pledge maintenance ratio (per account & overall), truncated to 2 decimals:
    pledge_locked_mv / total_pledge_loan * 100%
- Buffer drop percentage to 130% margin call line:
    (1 - (1.30 * loan_amount / effective_collateral_mv)) * 100%
- Effective leverage:
    total_market_value / net_assets
- Estimated daily & monthly interest expense
- Red-light alert triggers when any account or overall ratio < configured alert threshold
"""

from __future__ import annotations

import math
from datetime import date
from typing import Dict, List, Optional, Set

from app.schemas import AccountRiskMetrics, LeverageRiskSummary, RiskAlert
from app.services.accounting import AccountConfig, AccountingState, EPS
from app.services.tw_calendar import calculate_margin_interest_days, tw_settlement_date


CALL_LINE_RATIO = 1.30


def floor_pct(value: float, decimals: int = 2) -> float:
    """Truncate (無條件捨去) percentage to `decimals` decimal places per TWSE maintenance ratio rule."""
    factor = 10 ** decimals
    return math.floor(value * factor + 1e-9) / factor


def calculate_accrued_interest(
    principal: float,
    annual_rate: float,
    start_date: date,
    as_of_date: date,
    market: str = "TW",
    is_margin: bool = False,
    tw_non_trading_dates: Optional[Set[date]] = None,
    max_known_calendar_date: Optional[date] = None,
) -> float:
    if principal <= EPS or annual_rate <= 0:
        return 0.0
    if is_margin and market.upper() == "TW":
        days = calculate_margin_interest_days(
            start_date,
            as_of_date,
            market=market,
            tw_non_trading_dates=tw_non_trading_dates,
            max_known_calendar_date=max_known_calendar_date,
        )
        return float(round(principal * annual_rate * days / 365.0))
    days = max(0, (as_of_date - start_date).days)
    return principal * annual_rate * days / 365.0


def calculate_maintenance_ratio(
    effective_collateral_mv: float,
    loan_amount: float,
) -> Optional[float]:
    if loan_amount <= EPS:
        return None
    return (effective_collateral_mv / loan_amount) * 100.0


def calculate_buffer_to_call_pct(
    effective_collateral_mv: float,
    loan_amount: float,
    call_ratio: float = CALL_LINE_RATIO,
) -> Optional[float]:
    """
    Percentage drop in collateral value required to hit the 130% margin call line:
    1 - (1.30 * loan_amount / effective_collateral_mv), returned as percentage (e.g. 22.5 -> 22.5%).
    Negative value indicates already below 130%.
    """
    if loan_amount <= EPS or effective_collateral_mv <= EPS:
        return None
    return (1.0 - (call_ratio * loan_amount / effective_collateral_mv)) * 100.0


def calculate_effective_leverage(
    total_market_value_twd: float,
    net_assets_twd: float,
) -> Optional[float]:
    if net_assets_twd <= EPS:
        return None
    return total_market_value_twd / net_assets_twd


def _symbol_price_twd(
    symbol: str,
    market: str,
    prices: Dict[str, float],
    usd_twd_rate: float,
    fallback_unit_twd: float = 0.0,
) -> float:
    price = prices.get(symbol)
    if price is None or price <= 0:
        return fallback_unit_twd
    if market.upper() == "US":
        return price * usd_twd_rate
    return price


def compute_leverage_risk(
    state: AccountingState,
    accounts: Dict[int, AccountConfig],
    prices: Dict[str, float],
    usd_twd_rate: float,
    as_of_date: date,
    total_market_value_twd: Optional[float] = None,
    include_accrued_interest: bool = True,
    tw_non_trading_dates: Optional[Set[date]] = None,
    max_known_calendar_date: Optional[date] = None,
) -> LeverageRiskSummary:
    """
    Compute per-account and portfolio-wide leverage and risk metrics.
    `prices` maps normalized symbol -> current price in its native currency (TWD for TW, USD for US).
    """
    # Per-account accumulators
    acct_margin_mv: Dict[int, float] = {aid: 0.0 for aid in accounts}
    acct_collat_eff_mv: Dict[int, float] = {aid: 0.0 for aid in accounts}
    acct_margin_loan: Dict[int, float] = {aid: 0.0 for aid in accounts}
    acct_margin_int: Dict[int, float] = {aid: 0.0 for aid in accounts}

    acct_pledge_mv: Dict[int, float] = {aid: 0.0 for aid in accounts}
    acct_pledge_loan: Dict[int, float] = {aid: 0.0 for aid in accounts}
    acct_pledge_int: Dict[int, float] = {aid: 0.0 for aid in accounts}

    acct_daily_int: Dict[int, float] = {aid: 0.0 for aid in accounts}

    computed_total_mv = 0.0

    # 1. Process open lots (both CASH and MARGIN)
    for (acct_id, symbol, pos_type), lots in state.lots.items():
        for lot in lots:
            if lot.remaining_qty <= EPS:
                continue
            fallback_unit = lot.remaining_cost_twd / lot.remaining_qty if lot.remaining_qty > EPS else 0.0
            unit_twd = _symbol_price_twd(symbol, lot.market, prices, usd_twd_rate, fallback_unit)
            mv_twd = lot.remaining_qty * unit_twd
            computed_total_mv += mv_twd

            if pos_type == "MARGIN":
                acct_margin_mv[acct_id] = acct_margin_mv.get(acct_id, 0.0) + mv_twd
                acct_margin_loan[acct_id] = acct_margin_loan.get(acct_id, 0.0) + lot.remaining_loan_twd
                accrued = (
                    calculate_accrued_interest(
                        lot.remaining_loan_twd,
                        lot.interest_rate,
                        lot.trade_date,
                        as_of_date,
                        market=lot.market,
                        is_margin=True,
                        tw_non_trading_dates=tw_non_trading_dates,
                        max_known_calendar_date=max_known_calendar_date,
                    )
                    if include_accrued_interest
                    else 0.0
                )
                acct_margin_int[acct_id] = acct_margin_int.get(acct_id, 0.0) + accrued
                acct_daily_int[acct_id] = acct_daily_int.get(acct_id, 0.0) + (
                    (lot.remaining_loan_twd * lot.interest_rate / 365.0)
                    if include_accrued_interest
                    else 0.0
                )

    # 2. Process collateral locks (現股抵繳) -> adds (mv * haircut) to effective margin collateral
    for (acct_id, symbol), locks in state.collateral_locks.items():
        meta = state.symbol_meta.get((acct_id, symbol), ("TW", symbol, "TWD"))
        market = meta[0]
        # Fallback price from existing CASH lot if quote missing
        cash_lots = state.lots.get((acct_id, symbol, "CASH"), [])
        fallback_unit = (
            sum(l.remaining_cost_twd for l in cash_lots) / sum(l.remaining_qty for l in cash_lots)
            if cash_lots and sum(l.remaining_qty for l in cash_lots) > EPS
            else 0.0
        )
        unit_twd = _symbol_price_twd(symbol, market, prices, usd_twd_rate, fallback_unit)
        for lock in locks:
            if lock.remaining_qty <= EPS:
                continue
            acct_collat_eff_mv[acct_id] = acct_collat_eff_mv.get(acct_id, 0.0) + (
                lock.remaining_qty * unit_twd * lock.haircut
            )

    # 3. Process stock pledges (股票質押)
    for (acct_id, symbol), pledges in state.pledge_lots.items():
        meta = state.symbol_meta.get((acct_id, symbol), ("TW", symbol, "TWD"))
        market = meta[0]
        cash_lots = state.lots.get((acct_id, symbol, "CASH"), [])
        fallback_unit = (
            sum(l.remaining_cost_twd for l in cash_lots) / sum(l.remaining_qty for l in cash_lots)
            if cash_lots and sum(l.remaining_qty for l in cash_lots) > EPS
            else 0.0
        )
        unit_twd = _symbol_price_twd(symbol, market, prices, usd_twd_rate, fallback_unit)
        for p in pledges:
            if p.remaining_qty > EPS:
                acct_pledge_mv[acct_id] = acct_pledge_mv.get(acct_id, 0.0) + (p.remaining_qty * unit_twd)
            if p.remaining_loan_twd > EPS:
                acct_pledge_loan[acct_id] = acct_pledge_loan.get(acct_id, 0.0) + p.remaining_loan_twd
                accrued = (
                    calculate_accrued_interest(
                        p.remaining_loan_twd, p.interest_rate, p.trade_date, as_of_date
                    )
                    if include_accrued_interest
                    else 0.0
                )
                acct_pledge_int[acct_id] = acct_pledge_int.get(acct_id, 0.0) + accrued
                acct_daily_int[acct_id] = acct_daily_int.get(acct_id, 0.0) + (
                    (p.remaining_loan_twd * p.interest_rate / 365.0)
                    if include_accrued_interest
                    else 0.0
                )

    account_metrics: List[AccountRiskMetrics] = []
    alerts: List[RiskAlert] = []

    for aid, acct in accounts.items():
        m_mv = acct_margin_mv.get(aid, 0.0)
        c_mv = acct_collat_eff_mv.get(aid, 0.0)
        m_loan = acct_margin_loan.get(aid, 0.0)
        m_int = acct_margin_int.get(aid, 0.0)
        eff_m_mv = m_mv + c_mv

        p_mv = acct_pledge_mv.get(aid, 0.0)
        p_loan = acct_pledge_loan.get(aid, 0.0)
        p_int = acct_pledge_int.get(aid, 0.0)

        m_ratio = calculate_maintenance_ratio(eff_m_mv, m_loan)
        m_buf = calculate_buffer_to_call_pct(eff_m_mv, m_loan)
        p_ratio = calculate_maintenance_ratio(p_mv, p_loan)
        p_buf = calculate_buffer_to_call_pct(p_mv, p_loan)

        daily_i = acct_daily_int.get(aid, 0.0)
        threshold = acct.maintenance_alert_threshold
        is_alert = False

        m_ratio_disp = floor_pct(m_ratio, 2) if m_ratio is not None else None
        p_ratio_disp = floor_pct(p_ratio, 2) if p_ratio is not None else None

        if m_ratio_disp is not None and m_ratio_disp < threshold:
            is_alert = True
            alerts.append(
                RiskAlert(
                    scope=acct.name,
                    account_id=aid,
                    metric="MARGIN_RATIO",
                    current_ratio=m_ratio_disp,
                    threshold=threshold,
                    message=f"帳戶「{acct.name}」融資整戶維持率 {m_ratio_disp:.2f}% 低於警戒線 {threshold:.0f}%！",
                )
            )
        if p_ratio_disp is not None and p_ratio_disp < threshold:
            is_alert = True
            alerts.append(
                RiskAlert(
                    scope=acct.name,
                    account_id=aid,
                    metric="PLEDGE_RATIO",
                    current_ratio=p_ratio_disp,
                    threshold=threshold,
                    message=f"帳戶「{acct.name}」股票質押維持率 {p_ratio_disp:.2f}% 低於警戒線 {threshold:.0f}%！",
                )
            )

        if m_loan > EPS or p_loan > EPS or c_mv > EPS:
            account_metrics.append(
                AccountRiskMetrics(
                    account_id=aid,
                    account_name=acct.name,
                    alert_threshold=threshold,
                    margin_holdings_mv_twd=round(m_mv, 2),
                    collateral_effective_mv_twd=round(c_mv, 2),
                    margin_loan_twd=round(m_loan, 2),
                    margin_accrued_interest_twd=round(m_int, 2),
                    margin_maintenance_ratio=m_ratio_disp,
                    margin_buffer_to_130_pct=round(m_buf, 2) if m_buf is not None else None,
                    pledge_collateral_mv_twd=round(p_mv, 2),
                    pledge_loan_twd=round(p_loan, 2),
                    pledge_accrued_interest_twd=round(p_int, 2),
                    pledge_maintenance_ratio=p_ratio_disp,
                    pledge_buffer_to_130_pct=round(p_buf, 2) if p_buf is not None else None,
                    est_daily_interest_twd=round(daily_i, 2),
                    est_monthly_interest_twd=round(daily_i * 30.0, 2),
                    is_alert=is_alert,
                )
            )

    # Portfolio-wide totals
    tot_m_mv = sum(acct_margin_mv.values())
    tot_c_mv = sum(acct_collat_eff_mv.values())
    tot_m_loan = sum(acct_margin_loan.values())
    tot_m_int = sum(acct_margin_int.values())
    tot_eff_m_mv = tot_m_mv + tot_c_mv

    tot_p_mv = sum(acct_pledge_mv.values())
    tot_p_loan = sum(acct_pledge_loan.values())
    tot_p_int = sum(acct_pledge_int.values())

    tot_accrued_int = tot_m_int + tot_p_int
    tot_liabilities = tot_m_loan + tot_p_loan + tot_accrued_int
    tot_daily_int = sum(acct_daily_int.values())

    mv_for_lev = total_market_value_twd if total_market_value_twd is not None else computed_total_mv
    net_assets = mv_for_lev - tot_liabilities

    overall_m_ratio = calculate_maintenance_ratio(tot_eff_m_mv, tot_m_loan)
    overall_m_buf = calculate_buffer_to_call_pct(tot_eff_m_mv, tot_m_loan)
    overall_p_ratio = calculate_maintenance_ratio(tot_p_mv, tot_p_loan)
    overall_p_buf = calculate_buffer_to_call_pct(tot_p_mv, tot_p_loan)
    eff_lev = calculate_effective_leverage(mv_for_lev, net_assets)

    overall_m_ratio_disp = floor_pct(overall_m_ratio, 2) if overall_m_ratio is not None else None
    overall_p_ratio_disp = floor_pct(overall_p_ratio, 2) if overall_p_ratio is not None else None

    # Overall alert check using highest alert threshold among leveraged accounts (fallback to all accounts / 150%)
    leveraged_thresholds = [
        accounts[aid].maintenance_alert_threshold
        for aid in accounts
        if acct_margin_loan.get(aid, 0.0) > EPS or acct_pledge_loan.get(aid, 0.0) > EPS
    ]
    overall_threshold = (
        max(leveraged_thresholds)
        if leveraged_thresholds
        else max((a.maintenance_alert_threshold for a in accounts.values()), default=150.0)
    )
    if overall_m_ratio_disp is not None and overall_m_ratio_disp < overall_threshold:
        alerts.insert(
            0,
            RiskAlert(
                scope="整戶彙總",
                account_id=None,
                metric="MARGIN_RATIO",
                current_ratio=overall_m_ratio_disp,
                threshold=overall_threshold,
                message=f"整戶融資維持率 {overall_m_ratio_disp:.2f}% 低於警戒線 {overall_threshold:.0f}%！",
            ),
        )
    if overall_p_ratio_disp is not None and overall_p_ratio_disp < overall_threshold:
        alerts.insert(
            0,
            RiskAlert(
                scope="整戶彙總",
                account_id=None,
                metric="PLEDGE_RATIO",
                current_ratio=overall_p_ratio_disp,
                threshold=overall_threshold,
                message=f"整戶質押維持率 {overall_p_ratio_disp:.2f}% 低於警戒線 {overall_threshold:.0f}%！",
            ),
        )

    return LeverageRiskSummary(
        margin_holdings_mv_twd=round(tot_m_mv, 2),
        collateral_effective_mv_twd=round(tot_c_mv, 2),
        total_margin_loan_twd=round(tot_m_loan, 2),
        margin_accrued_interest_twd=round(tot_m_int, 2),
        margin_maintenance_ratio=overall_m_ratio_disp,
        margin_buffer_to_130_pct=round(overall_m_buf, 2) if overall_m_buf is not None else None,
        pledge_collateral_mv_twd=round(tot_p_mv, 2),
        total_pledge_loan_twd=round(tot_p_loan, 2),
        pledge_accrued_interest_twd=round(tot_p_int, 2),
        pledge_maintenance_ratio=overall_p_ratio_disp,
        pledge_buffer_to_130_pct=round(overall_p_buf, 2) if overall_p_buf is not None else None,
        total_accrued_interest_twd=round(tot_accrued_int, 2),
        total_liabilities_twd=round(tot_liabilities, 2),
        effective_leverage=round(eff_lev, 2) if eff_lev is not None else None,
        est_daily_interest_twd=round(tot_daily_int, 2),
        est_monthly_interest_twd=round(tot_daily_int * 30.0, 2),
        accounts=account_metrics,
        alerts=alerts,
    )
