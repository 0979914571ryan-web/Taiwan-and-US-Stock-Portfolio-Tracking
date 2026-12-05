"""
Portfolio Assembly Service.

Combines pure accounting state, leverage risk metrics, and live quotes into
API response schemas (PortfolioSummaryResponse, RealizedStatsResponse, etc.).
"""

from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from typing import Dict, List, Literal, Optional, Set, Tuple
from zoneinfo import ZoneInfo

from app.models import Account, Dividend, Transaction
from app.schemas import (
    AllocationSlice,
    HoldingItem,
    LotDetail,
    PortfolioSummaryResponse,
    RealizedStatsBucket,
    RealizedStatsResponse,
)
from app.services.accounting import (
    AccountConfig,
    AccountingState,
    DividendRecord,
    EPS,
    TxRecord,
    calculate_fee_and_tax,
    compute_accounting_state,
)
from app.services.margin import calculate_accrued_interest, compute_leverage_risk
from app.services.market_data import QuoteData, resolve_known_company_name
from app.services.tw_calendar import TW_FIXED_HOLIDAYS_MD, calculate_margin_interest_days

_TAIPEI_TZ = ZoneInfo("Asia/Taipei")


def now_taipei() -> datetime:
    """Return current timezone-aware datetime in Asia/Taipei (UTC+8)."""
    return datetime.now(_TAIPEI_TZ)


def today_taipei() -> date:
    """Return current calendar date in Asia/Taipei (UTC+8)."""
    return now_taipei().date()


def orm_to_account_configs(accounts: List[Account]) -> Dict[int, AccountConfig]:
    return {
        a.id: AccountConfig(
            id=a.id,
            name=a.name,
            account_type=a.account_type,
            currency=a.currency,
            tw_fee_rate=a.tw_fee_rate,
            tw_fee_discount=a.tw_fee_discount,
            tw_min_fee=a.tw_min_fee,
            tw_odd_lot_min_fee=a.tw_odd_lot_min_fee,
            tw_tax_rate=a.tw_tax_rate,
            tw_etf_tax_rate=a.tw_etf_tax_rate,
            us_fee_rate=a.us_fee_rate,
            us_min_fee=a.us_min_fee,
            us_fee_free=a.us_fee_free,
            us_dividend_tax_rate=a.us_dividend_tax_rate,
            default_margin_rate=a.default_margin_rate,
            default_pledge_rate=a.default_pledge_rate,
            maintenance_alert_threshold=a.maintenance_alert_threshold,
        )
        for a in accounts
    }


def orm_to_tx_records(transactions: List[Transaction]) -> List[TxRecord]:
    return [
        TxRecord(
            id=t.id,
            account_id=t.account_id,
            trade_date=t.trade_date,
            tx_type=t.tx_type,
            market=t.market,
            symbol=t.symbol,
            name=t.name or t.symbol,
            is_etf=t.is_etf,
            quantity=t.quantity,
            price=t.price,
            currency=t.currency,
            fx_rate=t.fx_rate,
            fee=t.fee,
            tax=t.tax,
            actual_twd_amount=t.actual_twd_amount,
            margin_ratio=t.margin_ratio,
            self_funded_amount=t.self_funded_amount,
            loan_amount=t.loan_amount,
            interest_rate=t.interest_rate,
            collateral_haircut=t.collateral_haircut,
            target_symbol=t.target_symbol,
            target_name=t.target_name,
        )
        for t in transactions
    ]


def orm_to_dividend_records(dividends: List[Dividend]) -> List[DividendRecord]:
    return [
        DividendRecord(
            id=d.id,
            account_id=d.account_id,
            pay_date=d.pay_date,
            dividend_type=d.dividend_type,
            market=d.market,
            symbol=d.symbol,
            name=d.name or d.symbol,
            currency=d.currency,
            gross_amount=d.gross_amount,
            tax_amount=d.tax_amount,
            net_amount=d.net_amount,
            fx_rate=d.fx_rate,
            net_amount_twd=d.net_amount_twd,
            stock_shares=d.stock_shares,
        )
        for d in dividends
    ]


def _make_slices(bucket_map: Dict[str, float], total: float, top_n: int = 0) -> List[AllocationSlice]:
    items = [(k, v) for k, v in bucket_map.items() if v > EPS]
    items.sort(key=lambda x: x[1], reverse=True)
    if top_n > 0 and len(items) > top_n:
        top = items[:top_n]
        other_val = sum(v for _, v in items[top_n:])
        if other_val > EPS:
            top.append(("其他", other_val))
        items = top
    return [
        AllocationSlice(
            label=k,
            value_twd=round(v, 2),
            pct=round((v / total) * 100.0, 2) if total > EPS else 0.0,
        )
        for k, v in items
    ]


def prev_weekday(d: date) -> date:
    cur = d - timedelta(days=1)
    while cur.weekday() >= 5:
        cur -= timedelta(days=1)
    return cur


def is_us_regular_session_opened(
    target_date: date,
    now_ny: Optional[datetime] = None,
) -> bool:
    """
    Return True iff the US regular trading session (09:30 America/New_York)
    for `target_date` has already opened as of `now_ny`.
    Automatically accounts for US Eastern DST (EDT 21:30 TWT vs EST 22:30 TWT).
    """
    if now_ny is None:
        now_ny = datetime.now(ZoneInfo("America/New_York"))
    if now_ny.date() > target_date:
        return True
    if now_ny.date() == target_date:
        return (now_ny.hour, now_ny.minute) >= (9, 30)
    return False


def resolve_effective_tw_session_date(
    now_tw: Optional[datetime] = None,
    tw_non_trading_dates: Optional[Set[date]] = None,
) -> date:
    """
    Determine the active or latest completed Taiwan trading session date:
    - Mon-Fri 09:00..23:59 TWT (on a trading day) -> today
    - Mon-Fri 00:00..08:59 TWT, weekends (Sat/Sun), or Taiwan holidays -> latest prior trading day (e.g. Friday)
    """
    if now_tw is None:
        now_tw = datetime.now(ZoneInfo("Asia/Taipei"))
    d = now_tw.date()
    if d.weekday() >= 5 or now_tw.hour < 9:
        d = prev_weekday(d)
    holidays = tw_non_trading_dates or set()
    for _ in range(15):
        if d.weekday() >= 5 or d in holidays or (d.month, d.day) in TW_FIXED_HOLIDAYS_MD:
            d = prev_weekday(d)
        else:
            break
    return d


def build_portfolio_summary(
    accounts: Dict[int, AccountConfig],
    state: AccountingState,
    quotes: Dict[str, QuoteData],
    usd_twd_rate: float,
    quotes_updated_at: datetime,
    as_of_date: date,
    include_accrued_interest: bool = True,
    tw_non_trading_dates: Optional[Set[date]] = None,
    max_known_calendar_date: Optional[date] = None,
    exclude_us_day_change: bool = False,
    day_change_date: Optional[date] = None,
) -> PortfolioSummaryResponse:
    prices_map: Dict[str, float] = {sym: q.price for sym, q in quotes.items()}
    holdings: List[HoldingItem] = []

    total_mv_twd = 0.0
    total_prev_mv_twd = 0.0
    total_remaining_cost_twd = 0.0
    total_est_sell_cost_twd = 0.0
    total_margin_accrued_int_twd = 0.0

    # Allocation buckets
    by_market: Dict[str, float] = defaultdict(float)
    by_account: Dict[str, float] = defaultdict(float)
    by_symbol: Dict[str, float] = defaultdict(float)
    by_position_attr: Dict[str, float] = defaultdict(float)

    for (acct_id, symbol, pos_type), lots in state.lots.items():
        active_lots = [l for l in lots if l.remaining_qty > EPS]
        if not active_lots:
            continue

        acct = accounts.get(acct_id)
        acct_name = acct.name if acct else f"Account #{acct_id}"
        acct_type = acct.account_type if acct else "TW_BROKER"

        first_lot = active_lots[0]
        market = first_lot.market
        currency = first_lot.currency
        q = quotes.get(symbol)
        raw_name = active_lots[-1].name or ""
        if raw_name and raw_name.upper() != symbol.upper():
            name = raw_name
        else:
            name = (q.company_name if (q and q.company_name) else "") or resolve_known_company_name(symbol) or symbol

        qty = sum(l.remaining_qty for l in active_lots)
        cost_orig = sum(l.remaining_cost_orig for l in active_lots)
        cost_twd = sum(l.remaining_cost_twd for l in active_lots)
        # Average purchase price (均價) excludes buy brokerage fees; cost_twd keeps fees for exact P&L
        gross_orig = sum(l.remaining_qty * l.unit_price_orig for l in active_lots)
        gross_twd = sum(l.remaining_qty * l.unit_price_orig * l.fx_rate for l in active_lots)
        avg_cost_orig = gross_orig / qty if qty > EPS else 0.0
        avg_cost_twd = gross_twd / qty if qty > EPS else 0.0

        fx = usd_twd_rate if market == "US" else 1.0
        cur_price = q.price if (q and q.price > 0) else avg_cost_orig
        if market == "US" and exclude_us_day_change:
            # Today's US regular session has not opened yet; exclude yesterday's US move from today's P&L
            prev_close = cur_price
        else:
            prev_close = q.prev_close if (q and q.prev_close > 0) else cur_price

        mv_orig = qty * cur_price
        mv_twd = mv_orig * fx
        prev_mv_twd = qty * prev_close * fx
        day_chg_twd = mv_twd - prev_mv_twd
        day_chg_pct = ((cur_price - prev_close) / prev_close * 100.0) if prev_close > EPS else 0.0

        is_etf = any(l.is_etf for l in active_lots) or (
            market == "TW" and symbol.replace(".TWO", "").replace(".TW", "").startswith("00")
        )
        sell_tx_type = "MARGIN_SELL" if pos_type == "MARGIN" else "SELL"
        est_sell_fee_orig, est_sell_tax_orig = (
            calculate_fee_and_tax(acct, sell_tx_type, market, qty, cur_price, is_etf=is_etf)
            if acct is not None
            else (0.0, 0.0)
        )
        est_sell_fee_twd = est_sell_fee_orig * fx
        est_sell_tax_twd = est_sell_tax_orig * fx
        est_sell_cost_twd = est_sell_fee_twd + est_sell_tax_twd

        # Collateral & pledge locks apply to CASH positions
        collat_qty = state.get_collateral_locked_qty(acct_id, symbol) if pos_type == "CASH" else 0.0
        collat_haircut = state.get_weighted_collateral_haircut(acct_id, symbol) if pos_type == "CASH" else 0.0
        pledge_qty = state.get_pledge_locked_qty(acct_id, symbol) if pos_type == "CASH" else 0.0
        avail_qty = max(0.0, qty - collat_qty - pledge_qty) if pos_type == "CASH" else qty

        margin_loan = 0.0
        accrued_int = 0.0
        lot_details: List[LotDetail] = []

        for l in active_lots:
            lot_days = (
                calculate_margin_interest_days(
                    l.trade_date,
                    as_of_date,
                    market=l.market,
                    tw_non_trading_dates=tw_non_trading_dates,
                    max_known_calendar_date=max_known_calendar_date,
                )
                if pos_type == "MARGIN"
                else max(0, (as_of_date - l.trade_date).days)
            )
            lot_int = 0.0
            if pos_type == "MARGIN" and l.remaining_loan_twd > EPS:
                margin_loan += l.remaining_loan_twd
                lot_int = (
                    calculate_accrued_interest(
                        l.remaining_loan_twd,
                        l.interest_rate,
                        l.trade_date,
                        as_of_date,
                        market=l.market,
                        is_margin=True,
                        tw_non_trading_dates=tw_non_trading_dates,
                        max_known_calendar_date=max_known_calendar_date,
                    )
                    if include_accrued_interest
                    else 0.0
                )
                accrued_int += lot_int

            lot_details.append(
                LotDetail(
                    lot_id=l.lot_id,
                    trade_date=l.trade_date,
                    source=l.source,
                    initial_qty=round(l.initial_qty, 6),
                    remaining_qty=round(l.remaining_qty, 6),
                    unit_price_orig=round(l.unit_price_orig, 4),
                    currency=l.currency,
                    fx_rate=round(l.fx_rate, 4),
                    remaining_cost_orig=round(l.remaining_cost_orig, 2),
                    remaining_cost_twd=round(l.remaining_cost_twd, 2),
                    avg_cost_twd=round(l.unit_price_orig * l.fx_rate, 4) if l.remaining_qty > EPS else 0.0,
                    remaining_loan_twd=round(l.remaining_loan_twd, 2),
                    interest_rate=round(l.interest_rate, 6),
                    accrued_interest_twd=round(lot_int, 2),
                    holding_days=lot_days,
                )
            )

        pledge_loan = 0.0
        if pos_type == "CASH":
            for p in state.pledge_lots.get((acct_id, symbol), []):
                if p.remaining_loan_twd > EPS:
                    pledge_loan += p.remaining_loan_twd
                    if include_accrued_interest:
                        accrued_int += calculate_accrued_interest(
                            p.remaining_loan_twd, p.interest_rate, p.trade_date, as_of_date
                        )

        margin_accrued_int = accrued_int if pos_type == "MARGIN" else 0.0
        # Net realizable unrealized P&L (mainstream TW broker standard):
        # - Cash: MV - est. sell fee - est. sell tax - buy cost (incl. buy fee)
        # - Margin: additionally deduct accrued margin interest; ROI denominator is self-funded equity
        unrealized_pnl = mv_twd - est_sell_cost_twd - cost_twd - margin_accrued_int
        ret_base_twd = (
            (cost_twd - margin_loan)
            if (pos_type == "MARGIN" and (cost_twd - margin_loan) > EPS)
            else cost_twd
        )
        unrealized_ret = (unrealized_pnl / ret_base_twd * 100.0) if ret_base_twd > EPS else 0.0

        total_mv_twd += mv_twd
        total_prev_mv_twd += prev_mv_twd
        total_remaining_cost_twd += cost_twd
        total_est_sell_cost_twd += est_sell_cost_twd
        total_margin_accrued_int_twd += margin_accrued_int

        # Allocations — use Company Name for individual stock weight pie chart
        by_market["台股" if market == "TW" else "美股"] += mv_twd
        by_account[acct_name] += mv_twd
        by_symbol[name if name else symbol] += mv_twd

        if pos_type == "MARGIN":
            by_position_attr["融資持股"] += mv_twd
        else:
            free_mv = max(0.0, avail_qty) * cur_price * fx
            collat_mv = collat_qty * cur_price * fx
            pledge_mv = pledge_qty * cur_price * fx
            if free_mv > EPS:
                by_position_attr["一般現股"] += free_mv
            if collat_mv > EPS:
                by_position_attr["抵繳現股"] += collat_mv
            if pledge_mv > EPS:
                by_position_attr["質押股票"] += pledge_mv

        holdings.append(
            HoldingItem(
                account_id=acct_id,
                account_name=acct_name,
                account_type=acct_type,
                market=market,
                symbol=symbol,
                name=name,
                position_type=pos_type,  # type: ignore[arg-type]
                currency=currency,
                quantity=round(qty, 6),
                collateral_locked_qty=round(collat_qty, 6),
                collateral_haircut=round(collat_haircut, 4),
                pledge_locked_qty=round(pledge_qty, 6),
                available_qty=round(avail_qty, 6),
                avg_cost_orig=round(avg_cost_orig, 4),
                avg_cost_twd=round(avg_cost_twd, 4),
                total_cost_twd=round(cost_twd, 2),
                current_price=round(cur_price, 4),
                prev_close=round(prev_close, 4),
                fx_rate=round(fx, 4),
                market_value_orig=round(mv_orig, 2),
                market_value_twd=round(mv_twd, 2),
                unrealized_pnl_twd=round(unrealized_pnl, 2),
                unrealized_return_pct=round(unrealized_ret, 2),
                est_sell_fee_twd=round(est_sell_fee_twd, 2),
                est_sell_tax_twd=round(est_sell_tax_twd, 2),
                day_change_twd=round(day_chg_twd, 2),
                day_change_pct=round(day_chg_pct, 2),
                margin_loan_twd=round(margin_loan, 2),
                pledge_loan_twd=round(pledge_loan, 2),
                accrued_interest_twd=round(accrued_int, 2),
                weight_pct=0.0,
                lots=lot_details,
            )
        )

    # Set weights and sort by market value descending
    for h in holdings:
        h.weight_pct = round((h.market_value_twd / total_mv_twd) * 100.0, 2) if total_mv_twd > EPS else 0.0
    holdings.sort(key=lambda h: h.market_value_twd, reverse=True)

    risk = compute_leverage_risk(
        state=state,
        accounts=accounts,
        prices=prices_map,
        usd_twd_rate=usd_twd_rate,
        as_of_date=as_of_date,
        total_market_value_twd=total_mv_twd,
        include_accrued_interest=include_accrued_interest,
        tw_non_trading_dates=tw_non_trading_dates,
        max_known_calendar_date=max_known_calendar_date,
    )

    net_assets_twd = total_mv_twd - risk.total_liabilities_twd
    unrealized_pnl_twd = (
        total_mv_twd - total_est_sell_cost_twd - total_remaining_cost_twd - total_margin_accrued_int_twd
    )
    realized_pnl_twd = state.total_realized_pnl_twd
    total_dividends_twd = state.total_cash_dividends_twd

    # Margin accrued interest is already deducted inside unrealized_pnl_twd; subtract only remaining pledge interest
    total_pnl_excl_div = unrealized_pnl_twd + realized_pnl_twd - risk.pledge_accrued_interest_twd
    total_pnl_incl_div = total_pnl_excl_div + total_dividends_twd

    invested = state.net_contributed_twd
    ret_excl_pct = (total_pnl_excl_div / invested * 100.0) if invested > EPS else 0.0
    ret_incl_pct = (total_pnl_incl_div / invested * 100.0) if invested > EPS else 0.0

    day_change_twd = total_mv_twd - total_prev_mv_twd
    day_change_pct = (day_change_twd / total_prev_mv_twd * 100.0) if total_prev_mv_twd > EPS else 0.0

    allocations = {
        "market": _make_slices(by_market, total_mv_twd),
        "account": _make_slices(by_account, total_mv_twd),
        "symbol": _make_slices(by_symbol, total_mv_twd, top_n=10),
        "attribute": _make_slices(by_position_attr, total_mv_twd),
    }

    return PortfolioSummaryResponse(
        as_of=datetime.now(timezone.utc).replace(tzinfo=None),
        usd_twd_rate=round(usd_twd_rate, 4),
        quotes_updated_at=quotes_updated_at,
        total_market_value_twd=round(total_mv_twd, 2),
        total_liabilities_twd=round(risk.total_liabilities_twd, 2),
        total_margin_loan_twd=round(risk.total_margin_loan_twd, 2),
        total_pledge_loan_twd=round(risk.total_pledge_loan_twd, 2),
        total_accrued_interest_twd=round(risk.total_accrued_interest_twd, 2),
        net_assets_twd=round(net_assets_twd, 2),
        remaining_cost_twd=round(total_remaining_cost_twd, 2),
        invested_capital_twd=round(invested, 2),
        unrealized_pnl_twd=round(unrealized_pnl_twd, 2),
        est_sell_cost_twd=round(total_est_sell_cost_twd, 2),
        realized_pnl_twd=round(realized_pnl_twd, 2),
        total_dividends_twd=round(total_dividends_twd, 2),
        total_pnl_excl_div_twd=round(total_pnl_excl_div, 2),
        total_return_excl_div_pct=round(ret_excl_pct, 2),
        total_pnl_incl_div_twd=round(total_pnl_incl_div, 2),
        total_return_incl_div_pct=round(ret_incl_pct, 2),
        day_change_twd=round(day_change_twd, 2),
        day_change_pct=round(day_change_pct, 2),
        day_change_date=day_change_date or as_of_date,
        risk=risk,
        allocations=allocations,
        holdings=holdings,
    )


def build_realized_stats(
    state: AccountingState,
    granularity: Literal["monthly", "yearly"] = "monthly",
) -> RealizedStatsResponse:
    realized_map: Dict[str, float] = defaultdict(float)
    dividend_map: Dict[str, float] = defaultdict(float)

    for ev in state.realized_events:
        key = ev.event_date.strftime("%Y-%m") if granularity == "monthly" else ev.event_date.strftime("%Y")
        realized_map[key] += ev.realized_pnl_twd

    for div in state.dividend_events:
        if div.dividend_type != "CASH":
            continue
        key = div.event_date.strftime("%Y-%m") if granularity == "monthly" else div.event_date.strftime("%Y")
        dividend_map[key] += div.net_amount_twd

    periods = sorted(set(realized_map.keys()) | set(dividend_map.keys()))
    buckets = [
        RealizedStatsBucket(
            period=p,
            realized_pnl_twd=round(realized_map[p], 2),
            dividend_twd=round(dividend_map[p], 2),
            total_twd=round(realized_map[p] + dividend_map[p], 2),
        )
        for p in periods
    ]
    return RealizedStatsResponse(granularity=granularity, buckets=buckets)
