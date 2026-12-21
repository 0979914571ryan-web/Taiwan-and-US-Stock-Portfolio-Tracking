from datetime import date
import pytest

from app.services.accounting import (
    AccountConfig,
    AccountingError,
    DividendRecord,
    TxRecord,
    calculate_fee_and_tax,
    compute_accounting_state,
    floor_twd,
)


def _tw_account() -> AccountConfig:
    return AccountConfig(
        id=1,
        name="元大台股",
        account_type="TW_BROKER",
        currency="TWD",
        tw_fee_rate=0.001425,
        tw_fee_discount=0.28,
        tw_min_fee=20.0,
        tw_odd_lot_min_fee=1.0,
        tw_tax_rate=0.003,
        tw_etf_tax_rate=0.001,
        default_margin_rate=0.0625,
        default_pledge_rate=0.025,
    )


def _us_sub_account() -> AccountConfig:
    return AccountConfig(
        id=2,
        name="富邦複委託",
        account_type="TW_SUB_BROKER",
        currency="USD",
        us_fee_rate=0.0015,
        us_min_fee=15.0,
        us_fee_free=False,
        us_dividend_tax_rate=0.30,
    )


def _us_overseas_account() -> AccountConfig:
    return AccountConfig(
        id=3,
        name="Firstrade",
        account_type="US_BROKER",
        currency="USD",
        us_fee_rate=0.0,
        us_min_fee=0.0,
        us_fee_free=True,
        us_dividend_tax_rate=0.30,
    )


def test_fee_and_tax_calculation_tw_and_us():
    tw = _tw_account()
    # TW regular BUY: 1,000,000 * 0.001425 * 0.28 = 399.0 -> floor = 399
    assert calculate_fee_and_tax(tw, "BUY", "TW", 1000, 1000.0, is_etf=False) == (399.0, 0.0)
    # TW regular SELL stock: tax = floor(1,000,000 * 0.003) = 3000
    assert calculate_fee_and_tax(tw, "SELL", "TW", 1000, 1000.0, is_etf=False) == (399.0, 3000.0)
    # TW ETF SELL (min fee 20, tax 0.1%): notional 20,000 -> raw fee 7.98 -> min 20; tax 20
    assert calculate_fee_and_tax(tw, "SELL", "TW", 1000, 20.0, is_etf=True) == (20.0, 20.0)
    # TW odd-lot BUY: 10 * 50 = 500 -> odd lot min fee = 1.0
    assert calculate_fee_and_tax(tw, "BUY", "TW", 10, 50.0, is_etf=False) == (1.0, 0.0)

    sub = _us_sub_account()
    # US sub-broker min fee $15
    assert calculate_fee_and_tax(sub, "BUY", "US", 10, 100.0) == (15.0, 0.0)

    us = _us_overseas_account()
    # US overseas fee-free
    assert calculate_fee_and_tax(us, "BUY", "US", 100, 200.0) == (0.0, 0.0)


def test_cash_dividend_twd_amount_is_floored_without_rounding_up():
    assert floor_twd(123.9999999) == 123.0

    div = DividendRecord(
        1, 1, date(2025, 6, 1), "CASH", "TW", "2330", "台積電",
        "TWD", 123.9999999, 0.0, 123.9999999, 1.0, 123.9999999,
    )
    state = compute_accounting_state(
        {1: _tw_account()}, [], [div], strict=True
    )
    assert state.dividend_events[0].net_amount_twd == 123.0


def test_strict_fifo_lot_consumption():
    tw = _tw_account()
    txs = [
        # Lot 1: 1000 shares @ 500 + 200 fee = 500,200
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2330", "台積電", False, 1000, 500.0, "TWD", 1.0, 200.0, 0.0),
        # Lot 2: 1000 shares @ 600 + 240 fee = 600,240
        TxRecord(2, 1, date(2025, 2, 3), "BUY", "TW", "2330", "台積電", False, 1000, 600.0, "TWD", 1.0, 240.0, 0.0),
        # Sell 1500 shares @ 700 - 420 fee - 3150 tax = 1,046,430
        # FIFO consumes all 1000 of Lot 1 (500,200) + 500 of Lot 2 (300,120) = 800,320
        TxRecord(3, 1, date(2025, 3, 5), "SELL", "TW", "2330", "台積電", False, 1500, 700.0, "TWD", 1.0, 420.0, 3150.0),
    ]
    state = compute_accounting_state({1: tw}, txs, [], strict=True)
    lots = state.lots[(1, "2330", "CASH")]
    assert len(lots) == 1
    assert lots[0].remaining_qty == pytest.approx(500.0)
    assert lots[0].remaining_cost_twd == pytest.approx(300120.0)

    expected_realized = (1500 * 700.0 - 420.0 - 3150.0) - (500200.0 + 300120.0)
    assert state.total_realized_pnl_twd == pytest.approx(expected_realized)


def test_us_fx_inclusive_twd_pnl():
    us = _us_overseas_account()
    txs = [
        # Buy 10 shares @ $100, FX 30.0 -> TWD cost = 30,000
        TxRecord(1, 3, date(2025, 1, 10), "BUY", "US", "AAPL", "Apple", False, 10, 100.0, "USD", 30.0, 0.0, 0.0),
        # Buy 10 shares @ $120, FX 32.0 -> TWD cost = 38,400
        TxRecord(2, 3, date(2025, 2, 10), "BUY", "US", "AAPL", "Apple", False, 10, 120.0, "USD", 32.0, 0.0, 0.0),
        # Sell 10 shares @ $110, FX 33.0 -> Proceeds TWD = 36,300
        # Consumes Lot 1 (30,000 TWD) -> Realized FX-inclusive TWD PnL = +6,300
        TxRecord(3, 3, date(2025, 3, 10), "SELL", "US", "AAPL", "Apple", False, 10, 110.0, "USD", 33.0, 0.0, 0.0),
    ]
    state = compute_accounting_state({3: us}, txs, [], strict=True)
    assert state.total_realized_pnl_twd == pytest.approx(6300.0)

    # Remaining lot is Lot 2: 10 shares, cost 38,400 TWD
    rem_lot = state.lots[(3, "AAPL", "CASH")][0]
    assert rem_lot.remaining_qty == pytest.approx(10.0)
    assert rem_lot.remaining_cost_twd == pytest.approx(38400.0)

    # If live price = $120 and live FX = 31.0 -> MV = 37,200 TWD -> Unrealized FX-inclusive PnL = -1,200 TWD
    live_mv_twd = rem_lot.remaining_qty * 120.0 * 31.0
    assert (live_mv_twd - rem_lot.remaining_cost_twd) == pytest.approx(-1200.0)


def test_collateral_and_pledge_lock_prevents_oversell():
    tw = _tw_account()
    txs = [
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2330", "台積電", False, 3000, 1000.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(2, 1, date(2025, 1, 5), "COLLATERAL_SET", "TW", "2330", "台積電", False, 1000, 0.0, "TWD", 1.0, 0.0, 0.0, collateral_haircut=0.70),
        TxRecord(3, 1, date(2025, 1, 6), "PLEDGE_SET", "TW", "2330", "台積電", False, 1000, 0.0, "TWD", 1.0, 0.0, 0.0, loan_amount=600000.0, interest_rate=0.025),
    ]
    state = compute_accounting_state({1: tw}, txs, [], strict=True)
    assert state.get_cash_quantity(1, "2330") == 3000.0
    assert state.get_collateral_locked_qty(1, "2330") == 1000.0
    assert state.get_pledge_locked_qty(1, "2330") == 1000.0
    assert state.get_available_cash_qty(1, "2330") == 1000.0

    # Selling 1500 should fail because only 1000 unlocked
    txs_oversell = txs + [
        TxRecord(4, 1, date(2025, 1, 10), "SELL", "TW", "2330", "台積電", False, 1500, 1050.0, "TWD", 1.0, 0.0, 0.0),
    ]
    with pytest.raises(AccountingError, match="抵繳/質押鎖定"):
        compute_accounting_state({1: tw}, txs_oversell, [], strict=True)

    # After releasing 1000 collateral, selling 1500 succeeds
    txs_released = txs + [
        TxRecord(4, 1, date(2025, 1, 9), "COLLATERAL_RELEASE", "TW", "2330", "台積電", False, 1000, 0.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(5, 1, date(2025, 1, 10), "SELL", "TW", "2330", "台積電", False, 1500, 1050.0, "TWD", 1.0, 0.0, 0.0),
    ]
    state2 = compute_accounting_state({1: tw}, txs_released, [], strict=True)
    assert state2.get_cash_quantity(1, "2330") == 1500.0
    assert state2.get_collateral_locked_qty(1, "2330") == 0.0
    assert state2.get_pledge_locked_qty(1, "2330") == 1000.0
    assert state2.get_available_cash_qty(1, "2330") == 500.0


def test_margin_repay_transfers_cost_basis_to_cash_and_stock_dividend_zero_cost():
    tw = _tw_account()
    txs = [
        # Margin buy 2000 @ 100 (cost 200,000, loan 120,000, self-funded 80,000)
        TxRecord(1, 1, date(2025, 1, 1), "MARGIN_BUY", "TW", "2317", "鴻海", False, 2000, 100.0, "TWD", 1.0, 0.0, 0.0, margin_ratio=0.6, self_funded_amount=80000.0, loan_amount=120000.0, interest_rate=0.06),
        # Repay 1000 shares on day 365 -> transfers 1000 shares (cost 100,000) into CASH lot, settles 60,000 * 6% = 3,600 interest
        TxRecord(2, 1, date(2026, 1, 1), "MARGIN_REPAY", "TW", "2317", "鴻海", False, 1000, 0.0, "TWD", 1.0, 0.0, 0.0),
    ]
    divs = [
        # Stock dividend: +100 zero-cost shares
        DividendRecord(1, 1, date(2026, 2, 1), "STOCK", "TW", "2317", "鴻海", "TWD", 0.0, 0.0, 0.0, 1.0, 0.0, stock_shares=100.0),
        # Cash dividend: 5,000 TWD
        DividendRecord(2, 1, date(2026, 2, 1), "CASH", "TW", "2317", "鴻海", "TWD", 5000.0, 0.0, 5000.0, 1.0, 5000.0, stock_shares=0.0),
    ]
    state = compute_accounting_state({1: tw}, txs, divs, strict=True)

    # Margin remaining: 1000 shares, loan 60,000
    margin_lots = state.lots[(1, "2317", "MARGIN")]
    assert len(margin_lots) == 1
    assert margin_lots[0].remaining_qty == pytest.approx(1000.0)
    assert margin_lots[0].remaining_loan_twd == pytest.approx(60000.0)

    # Cash holdings: 1000 (from repay, cost 100,000) + 100 (stock div, cost 0) = 1100 shares, cost 100,000
    cash_lots = state.lots[(1, "2317", "CASH")]
    assert sum(l.remaining_qty for l in cash_lots) == pytest.approx(1100.0)
    assert sum(l.remaining_cost_twd for l in cash_lots) == pytest.approx(100000.0)
    assert state.total_cash_dividends_twd == pytest.approx(5000.0)
    # Realized event captured settled margin interest:
    # 2025-01-01 (Wed, T+2=Jan 3 Fri) -> 2026-01-01 (Thu, T+2=Jan 5 Mon) = 367 days
    # round(60,000 * 6% * 367 / 365) = 3,620
    assert state.total_realized_pnl_twd == pytest.approx(-3620.0)


def test_capital_reduction_scales_lots_locks_and_reduces_cost_tax_free():
    tw = _tw_account()
    txs = [
        # Buy 1000 @ 100 = 100,000 TWD; lock 500 as collateral
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2327", "國巨", False, 1000, 100.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(2, 1, date(2025, 1, 5), "COLLATERAL_SET", "TW", "2327", "國巨", False, 500, 0.0, "TWD", 1.0, 0.0, 0.0, collateral_haircut=0.7),
        # 20% Taiwan cash capital reduction: -200 shares @ NT$10 par value refund = 2,000 TWD cash returned
        TxRecord(3, 1, date(2025, 6, 1), "CAPITAL_REDUCTION", "TW", "2327", "國巨", False, 200, 10.0, "TWD", 1.0, 0.0, 0.0),
    ]
    state = compute_accounting_state({1: tw}, txs, [], strict=True)
    lots = state.lots[(1, "2327", "CASH")]
    assert len(lots) == 1
    assert lots[0].trade_date == date(2025, 1, 2)  # Original purchase date preserved
    assert lots[0].remaining_qty == pytest.approx(800.0)
    assert lots[0].remaining_cost_twd == pytest.approx(98000.0)
    assert lots[0].unit_price_orig == pytest.approx(122.5)  # Matches TWSE (100 - 2) / 0.8 = 122.5
    assert state.get_collateral_locked_qty(1, "2327") == pytest.approx(400.0)  # Scaled proportionally
    assert state.total_realized_pnl_twd == pytest.approx(0.0)  # No fake realized P&L


def test_merger_swap_and_symbol_rename_preserve_cost_basis_and_dates():
    tw = _tw_account()
    txs = [
        # Buy 1000 shares of 2888 @ 12 = 12,000 TWD
        TxRecord(1, 1, date(2024, 3, 1), "BUY", "TW", "2888", "新光金", False, 1000, 12.0, "TWD", 1.0, 0.0, 0.0),
        # Merger swap into 2887: 1000 -> 672 shares + 500 TWD cash boot
        TxRecord(
            2, 1, date(2025, 7, 24), "MERGER_SWAP", "TW", "2888", "新光金", False,
            672, 500.0, "TWD", 1.0, 0.0, 0.0,
            target_symbol="2887", target_name="台新新光金",
        ),
        # Sell 372 shares of new symbol 2887 @ 20 = 7,440 TWD
        TxRecord(3, 1, date(2025, 9, 1), "SELL", "TW", "2887", "台新新光金", False, 372, 20.0, "TWD", 1.0, 0.0, 0.0),
    ]
    state = compute_accounting_state({1: tw}, txs, [], strict=True)
    # Old symbol completely cleared
    assert state.lots.get((1, "2888", "CASH"), []) == []
    # New symbol holds remaining 300 shares with original 2024-03-01 trade_date
    new_lots = state.lots[(1, "2887", "CASH")]
    assert len(new_lots) == 1
    assert new_lots[0].trade_date == date(2024, 3, 1)
    assert new_lots[0].remaining_qty == pytest.approx(300.0)
    # Post-boot total cost = 12,000 - 500 = 11,500 across 672 shares
    expected_rem_cost = 11500.0 * (300.0 / 672.0)
    assert new_lots[0].remaining_cost_twd == pytest.approx(expected_rem_cost)
    expected_realized = (372 * 20.0) - (11500.0 * (372.0 / 672.0))
    assert state.total_realized_pnl_twd == pytest.approx(expected_realized)


def test_unrealized_pnl_deducts_estimated_sell_fee_and_tax():
    from datetime import datetime
    from app.services.market_data import QuoteData
    from app.services.portfolio_builder import build_portfolio_summary

    tw = _tw_account()  # 0.1425% * 0.28, min 20
    # Buy 1000 shares of 2330 @ 1000 -> buy_fee = floor(1,000,000 * 0.001425 * 0.28) = 399
    # Buy 1000 shares of 0050 (ETF) @ 200 -> buy_fee = floor(200,000 * 0.001425 * 0.28) = 79
    txs = [
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2330", "台積電", False, 1000, 1000.0, "TWD", 1.0, 399.0, 0.0),
        TxRecord(2, 1, date(2025, 1, 2), "BUY", "TW", "0050", "元大台灣50", True, 1000, 200.0, "TWD", 1.0, 79.0, 0.0),
    ]
    state = compute_accounting_state({1: tw}, txs, [], strict=True)
    from datetime import timezone
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    quotes = {
        "2330": QuoteData(symbol="2330", price=1100.0, prev_close=1000.0, currency="TWD", updated_at=now),
        "0050": QuoteData(symbol="0050", price=220.0, prev_close=200.0, currency="TWD", updated_at=now),
    }
    summary = build_portfolio_summary(
        accounts={1: tw},
        state=state,
        quotes=quotes,
        usd_twd_rate=32.0,
        quotes_updated_at=now,
        as_of_date=date(2025, 1, 10),
    )
    by_sym = {h.symbol: h for h in summary.holdings}

    # 2330 @ 1100 -> MV 1,100,000; sell_fee = floor(1,100,000 * 0.001425 * 0.28) = 438; sell_tax (0.3%) = 3300
    # cost = 1,000,399 -> unrealized = 1,100,000 - 438 - 3,300 - 1,000,399 = 95,863
    # Average purchase price (均價) excludes buy fee -> exactly 1000.0
    assert by_sym["2330"].avg_cost_orig == pytest.approx(1000.0)
    assert by_sym["2330"].avg_cost_twd == pytest.approx(1000.0)
    assert by_sym["2330"].est_sell_fee_twd == pytest.approx(438.0)
    assert by_sym["2330"].est_sell_tax_twd == pytest.approx(3300.0)
    assert by_sym["2330"].unrealized_pnl_twd == pytest.approx(95863.0)

    # 0050 (ETF) @ 220 -> MV 220,000; sell_fee = floor(220,000 * 0.001425 * 0.28) = 87; sell_tax (0.1%) = 220
    # cost = 200,079 -> unrealized = 220,000 - 87 - 220 - 200,079 = 19,614
    assert by_sym["0050"].avg_cost_orig == pytest.approx(200.0)
    assert by_sym["0050"].avg_cost_twd == pytest.approx(200.0)
    assert by_sym["0050"].est_sell_fee_twd == pytest.approx(87.0)
    assert by_sym["0050"].est_sell_tax_twd == pytest.approx(220.0)
    assert by_sym["0050"].unrealized_pnl_twd == pytest.approx(19614.0)

    # Portfolio summary matches exact sum of holdings
    assert summary.est_sell_cost_twd == pytest.approx(438.0 + 3300.0 + 87.0 + 220.0)
    assert summary.unrealized_pnl_twd == pytest.approx(95863.0 + 19614.0)

    # Multi-lot position (10 separate 100-share odd-lot buys = 1,000 shares total) must estimate
    # selling fee & tax as ONE combined 1,000-share sell order, not 10 separate min-fee sells.
    ctbc = AccountConfig(
        id=2, name="中信證券", account_type="TW_BROKER", currency="TWD",
        tw_fee_rate=0.001425, tw_fee_discount=0.6, tw_min_fee=20.0, tw_odd_lot_min_fee=20.0,
    )
    multi_txs = [
        TxRecord(i + 1, 2, date(2025, 1, 2 + i), "BUY", "TW", "2317", "鴻海", False, 100, 50.0, "TWD", 1.0, 20.0, 0.0)
        for i in range(10)
    ]
    multi_state = compute_accounting_state({2: ctbc}, multi_txs, [], strict=True)
    multi_summary = build_portfolio_summary(
        accounts={2: ctbc},
        state=multi_state,
        quotes={"2317": QuoteData(symbol="2317", price=50.0, prev_close=50.0, currency="TWD", updated_at=now)},
        usd_twd_rate=32.0,
        quotes_updated_at=now,
        as_of_date=date(2025, 1, 20),
    )
    h2317 = multi_summary.holdings[0]
    assert h2317.quantity == pytest.approx(1000.0)
    assert h2317.avg_cost_twd == pytest.approx(50.0)  # Pure average price excludes buy fees
    # Combined 1,000-share sell @ 50 -> MV 50,000; single-order sell_fee = floor(50,000 * 0.001425 * 0.6) = 42 (NOT 10 * 20 = 200)
    assert h2317.est_sell_fee_twd == pytest.approx(42.0)
    assert h2317.est_sell_tax_twd == pytest.approx(150.0)
    # Buy cost = 50,000 + 200 (10 actual odd-lot buy fees) = 50,200; unrealized = 50,000 - 42 - 150 - 50,200 = -392
    assert h2317.unrealized_pnl_twd == pytest.approx(-392.0)

    # Margin holding must deduct accrued margin interest from individual & summary unrealized P&L
    # without double-counting it inside total_pnl_excl_div_twd.
    margin_txs = [
        TxRecord(
            1, 2, date(2025, 1, 2), "MARGIN_BUY", "TW", "2330", "台積電", False,
            1000, 100.0, "TWD", 1.0, 85.0, 0.0,
            margin_ratio=0.6, self_funded_amount=40085.0, loan_amount=60000.0, interest_rate=0.06,
        ),
    ]
    margin_state = compute_accounting_state({2: ctbc}, margin_txs, [], strict=True)
    margin_summary = build_portfolio_summary(
        accounts={2: ctbc},
        state=margin_state,
        quotes={"2330": QuoteData(symbol="2330", price=110.0, prev_close=110.0, currency="TWD", updated_at=now)},
        usd_twd_rate=32.0,
        quotes_updated_at=now,
        as_of_date=date(2025, 2, 1),
    )
    hm = margin_summary.holdings[0]
    assert hm.accrued_interest_twd > 0.0
    expected_margin_unreal = 110000.0 - hm.est_sell_fee_twd - hm.est_sell_tax_twd - 100085.0 - hm.accrued_interest_twd
    assert hm.unrealized_pnl_twd == pytest.approx(expected_margin_unreal)
    # Margin ROI denominator uses total buy cost (100,085), consistent with cash holdings
    assert hm.unrealized_return_pct == pytest.approx(expected_margin_unreal / 100085.0 * 100.0, abs=0.01)
    assert margin_summary.unrealized_pnl_twd == pytest.approx(expected_margin_unreal)
    # Total P&L excl div equals unrealized P&L (realized=0, pledge_int=0) -> no double deduction of margin interest
    assert margin_summary.total_pnl_excl_div_twd == pytest.approx(expected_margin_unreal)


def test_exclude_stale_us_day_change_before_us_market_open():
    from datetime import datetime
    from zoneinfo import ZoneInfo
    from app.services.market_data import QuoteData
    from app.services.portfolio_builder import (
        build_portfolio_summary,
        is_us_regular_session_opened,
    )

    ny_tz = ZoneInfo("America/New_York")
    # Winter (EST, UTC-5): Dec 2 17:30 TWT == Dec 2 04:30 EST -> US Dec 2 NOT opened yet
    assert is_us_regular_session_opened(date(2026, 12, 2), datetime(2026, 12, 2, 4, 30, tzinfo=ny_tz)) is False
    # Dec 2 22:30 TWT == Dec 2 09:30 EST -> US Dec 2 opened
    assert is_us_regular_session_opened(date(2026, 12, 2), datetime(2026, 12, 2, 9, 30, tzinfo=ny_tz)) is True
    # Next day TW pre-market Dec 3 03:30 TWT == Dec 2 14:30 EST -> session date is Dec 2, opened
    assert is_us_regular_session_opened(date(2026, 12, 2), datetime(2026, 12, 2, 14, 30, tzinfo=ny_tz)) is True

    tw = _tw_account()
    us = AccountConfig(id=2, name="US", account_type="US_BROKER", currency="USD", us_fee_free=True)
    txs = [
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2330", "台積電", False, 1000, 1000.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(2, 2, date(2025, 1, 2), "BUY", "US", "SOXQ", "SOXQ", True, 10, 70.0, "USD", 32.0, 0.0, 0.0),
    ]
    state = compute_accounting_state({1: tw, 2: us}, txs, [], strict=True)
    from datetime import timezone
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    quotes = {
        "2330": QuoteData(symbol="2330", price=1010.0, prev_close=1000.0, currency="TWD", updated_at=now),
        "SOXQ": QuoteData(symbol="SOXQ", price=78.0, prev_close=74.0, currency="USD", updated_at=now),
    }

    # Before US market open: exclude yesterday's US +40 USD (+1,280 TWD) move from today's P&L
    s_before = build_portfolio_summary(
        accounts={1: tw, 2: us},
        state=state,
        quotes=quotes,
        usd_twd_rate=32.0,
        quotes_updated_at=now,
        as_of_date=date(2025, 1, 10),
        exclude_us_day_change=True,
    )
    by_sym_before = {h.symbol: h for h in s_before.holdings}
    assert by_sym_before["2330"].day_change_twd == pytest.approx(10000.0)
    assert by_sym_before["SOXQ"].day_change_twd == pytest.approx(0.0)
    assert by_sym_before["SOXQ"].day_change_pct == pytest.approx(0.0)
    assert s_before.day_change_twd == pytest.approx(10000.0)

    # Once US market opens: include both TW (+10,000) and US (+1,280)
    s_open = build_portfolio_summary(
        accounts={1: tw, 2: us},
        state=state,
        quotes=quotes,
        usd_twd_rate=32.0,
        quotes_updated_at=now,
        as_of_date=date(2025, 1, 10),
        exclude_us_day_change=False,
    )
    assert s_open.day_change_twd == pytest.approx(11280.0)


def test_decimal_precision_for_tw_fee_and_margin_loan():
    """Verify IEEE-754 float truncation bugs are eliminated via Decimal arithmetic."""
    acct = AccountConfig(
        id=1, name="TW", account_type="TW_BROKER", currency="TWD",
        tw_fee_rate=0.001425, tw_fee_discount=0.7, tw_min_fee=20.0, tw_odd_lot_min_fee=1.0,
    )
    # In IEEE-754 float: 2_000_000 * 0.001425 * 0.7 == 1994.9999999999998 -> math.floor gave 1994!
    # Exact Decimal result MUST be 1995.0.
    fee, tax = calculate_fee_and_tax(acct, "BUY", "TW", 2000, 1000.0, is_etf=False)
    assert fee == 1995.0
    assert tax == 0.0

    # In IEEE-754 float: 90_000 * 0.7 / 1000 == 62.99999999999999 -> math.floor gave 62,000!
    # Exact Decimal result MUST be 63,000.
    tx = TxRecord(
        1, 1, date(2025, 3, 1), "MARGIN_BUY", "TW", "2330", "台積電", False,
        1000, 90.0, "TWD", 1.0, 90.0, 0.0, margin_ratio=0.7,
    )
    state = compute_accounting_state({1: acct}, [tx], [], strict=True)
    lot = state.lots[(1, "2330", "MARGIN")][0]
    assert lot.remaining_loan_twd == pytest.approx(63000.0)


def test_us_fractional_shares_clean_liquidation():
    """0.1 + 0.2 - 0.3 in binary float leaves 5.55e-17 dust; EPS cleanup must liquidate cleanly."""
    us = AccountConfig(id=2, name="US", account_type="US_BROKER", currency="USD", us_fee_free=True)
    txs = [
        TxRecord(1, 2, date(2025, 1, 2), "BUY", "US", "AAPL", "Apple", False, 0.1, 200.0, "USD", 32.0, 0.0, 0.0),
        TxRecord(2, 2, date(2025, 1, 3), "BUY", "US", "AAPL", "Apple", False, 0.2, 210.0, "USD", 32.0, 0.0, 0.0),
        TxRecord(3, 2, date(2025, 1, 4), "SELL", "US", "AAPL", "Apple", False, 0.3, 220.0, "USD", 32.0, 0.0, 0.0),
    ]
    state = compute_accounting_state({2: us}, txs, [], strict=True)
    assert state.get_cash_quantity(2, "AAPL") == 0.0
    assert state.lots[(2, "AAPL", "CASH")] == []


def test_margin_repay_avg_and_collateral_default_haircut():
    """MARGIN_REPAY respects AVG cost basis mode and COLLATERAL_SET defaults haircut to 0.70."""
    tw = _tw_account()
    txs = [
        TxRecord(1, 1, date(2025, 1, 2), "MARGIN_BUY", "TW", "2330", "台積電", False, 1000, 100.0, "TWD", 1.0, 0.0, 0.0, loan_amount=60000.0, interest_rate=0.06),
        TxRecord(2, 1, date(2025, 1, 5), "MARGIN_BUY", "TW", "2330", "台積電", False, 1000, 200.0, "TWD", 1.0, 0.0, 0.0, loan_amount=120000.0, interest_rate=0.06),
        TxRecord(3, 1, date(2025, 1, 10), "MARGIN_REPAY", "TW", "2330", "台積電", False, 1000, 0.0, "TWD", 1.0, 0.0, 0.0),
    ]
    state_avg = compute_accounting_state({1: tw}, txs, [], strict=True, cost_basis_method="AVG")
    # Repaying 50% of 2,000 shares under AVG draws 500 shares from each lot -> 150,000 cost & 90,000 loan
    rem_margin_lots = state_avg.lots[(1, "2330", "MARGIN")]
    cash_lots = state_avg.lots[(1, "2330", "CASH")]
    assert sum(l.remaining_qty for l in rem_margin_lots) == pytest.approx(1000.0)
    assert sum(l.remaining_cost_twd for l in rem_margin_lots) == pytest.approx(150000.0)
    assert sum(l.remaining_loan_twd for l in rem_margin_lots) == pytest.approx(90000.0)
    assert sum(l.remaining_cost_twd for l in cash_lots) == pytest.approx(150000.0)

    # COLLATERAL_SET with haircut=None defaults to 0.70 (TW listed standard), NOT 1.0
    col_txs = [
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2330", "台積電", False, 1000, 100.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(2, 1, date(2025, 1, 3), "COLLATERAL_SET", "TW", "2330", "台積電", False, 1000, 0.0, "TWD", 1.0, 0.0, 0.0, collateral_haircut=None),
    ]
    col_state = compute_accounting_state({1: tw}, col_txs, [], strict=True)
    assert col_state.get_weighted_collateral_haircut(1, "2330") == pytest.approx(0.70)


def test_pledge_release_multilot_loan_only_and_orphan_guard():
    """Verify multi-lot explicit repayment, quantity=0 loan-only repayment, and orphan-loan block."""
    tw = _tw_account()
    base = [
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2330", "台積電", False, 2000, 1000.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(2, 1, date(2025, 1, 5), "PLEDGE_SET", "TW", "2330", "台積電", False, 1000, 0.0, "TWD", 1.0, 0.0, 0.0, loan_amount=500000.0, interest_rate=0.025),
        TxRecord(3, 1, date(2025, 1, 6), "PLEDGE_SET", "TW", "2330", "台積電", False, 1000, 0.0, "TWD", 1.0, 0.0, 0.0, loan_amount=500000.0, interest_rate=0.025),
    ]
    # Repay 700,000 while releasing 500 shares -> drains lot 1's 500k loan + 200k of lot 2's loan -> 300k left
    txs_ok = base + [
        TxRecord(4, 1, date(2025, 2, 1), "PLEDGE_RELEASE", "TW", "2330", "台積電", False, 500, 0.0, "TWD", 1.0, 0.0, 0.0, loan_amount=700000.0),
    ]
    state = compute_accounting_state({1: tw}, txs_ok, [], strict=True)
    rem_loan = sum(p.remaining_loan_twd for p in state.pledge_lots[(1, "2330")])
    rem_qty = state.get_pledge_locked_qty(1, "2330")
    assert rem_loan == pytest.approx(300000.0)
    assert rem_qty == pytest.approx(1500.0)

    # Loan-only repayment (quantity=0, loan_amount=300,000) clears remaining loan while keeping 1,500 shares pledged
    txs_loan_only = txs_ok + [
        TxRecord(5, 1, date(2025, 2, 10), "PLEDGE_RELEASE", "TW", "2330", "台積電", False, 0, 0.0, "TWD", 1.0, 0.0, 0.0, loan_amount=300000.0),
    ]
    state2 = compute_accounting_state({1: tw}, txs_loan_only, [], strict=True)
    assert sum(p.remaining_loan_twd for p in state2.pledge_lots[(1, "2330")]) == pytest.approx(0.0)
    assert state2.get_pledge_locked_qty(1, "2330") == pytest.approx(1500.0)

    # Releasing ALL 2,000 shares while only repaying 200,000 leaves an orphan 800,000 loan -> strict must reject
    txs_orphan = base + [
        TxRecord(4, 1, date(2025, 2, 1), "PLEDGE_RELEASE", "TW", "2330", "台積電", False, 2000, 0.0, "TWD", 1.0, 0.0, 0.0, loan_amount=200000.0),
    ]
    with pytest.raises(AccountingError, match="未清償質押借款"):
        compute_accounting_state({1: tw}, txs_orphan, [], strict=True)


def test_capital_reduction_and_merger_swap_with_zero_cost_lot():
    """Zero-cost stock-dividend lots must not absorb and discard capital-reduction refunds; MERGER_SWAP updates currency/is_etf."""
    tw = _tw_account()
    txs = [
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2603", "長榮", False, 1000, 100.0, "TWD", 1.0, 0.0, 0.0),
        # 50% capital reduction (remove 1,000 of 2,000 total shares, refund 10/share = 10,000 TWD)
        TxRecord(2, 1, date(2025, 6, 1), "CAPITAL_REDUCTION", "TW", "2603", "長榮", False, 1000, 10.0, "TWD", 1.0, 0.0, 0.0),
    ]
    divs = [
        DividendRecord(1, 1, date(2025, 3, 1), "STOCK", "TW", "2603", "長榮", "TWD", 0.0, 0.0, 0.0, 1.0, 0.0, stock_shares=1000.0),
    ]
    state = compute_accounting_state({1: tw}, txs, divs, strict=True)
    lots = state.lots[(1, "2603", "CASH")]
    assert sum(l.remaining_qty for l in lots) == pytest.approx(1000.0)
    # Total cost was 100,000 (lot 1) + 0 (stock div lot); full 10,000 refund reduces total cost to 90,000!
    assert sum(l.remaining_cost_twd for l in lots) == pytest.approx(90000.0)

    # MERGER_SWAP into TW ETF (0050) updates market, currency, and is_etf cleanly
    txs_swap = txs + [
        TxRecord(3, 1, date(2025, 7, 1), "MERGER_SWAP", "TW", "2603", "長榮", False, 500, 0.0, "TWD", 1.0, 0.0, 0.0, target_symbol="0050", target_name="元大台灣50"),
    ]
    state_swap = compute_accounting_state({1: tw}, txs_swap, divs, strict=True)
    swapped_lots = state_swap.lots[(1, "0050", "CASH")]
    assert sum(l.remaining_qty for l in swapped_lots) == pytest.approx(500.0)
    assert all(l.currency == "TWD" and l.is_etf is True for l in swapped_lots)


def test_avg_cost_multi_decimals_excludes_fees():
    """Average price (avg_cost_orig & avg_cost_twd) keeps up to 4 decimals and strictly excludes buy fees."""
    from datetime import datetime
    from app.services.market_data import QuoteData
    from app.services.portfolio_builder import build_portfolio_summary

    tw = _tw_account()
    txs = [
        # 1,000 shares @ 100.33 (fee 200) + 2,000 shares @ 101.67 (fee 400)
        # Weighted avg price excluding fees = (100,330 + 203,340) / 3,000 = 101.223333... -> 101.2233
        # If fees were included it would be (303,670 + 600) / 3,000 = 101.4233
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2330", "台積電", False, 1000, 100.33, "TWD", 1.0, 200.0, 0.0),
        TxRecord(2, 1, date(2025, 1, 5), "BUY", "TW", "2330", "台積電", False, 2000, 101.67, "TWD", 1.0, 400.0, 0.0),
    ]
    state = compute_accounting_state({1: tw}, txs, [], strict=True)
    now = datetime(2025, 1, 10)
    summary = build_portfolio_summary(
        accounts={1: tw},
        state=state,
        quotes={"2330": QuoteData(symbol="2330", price=105.0, prev_close=104.0, currency="TWD", updated_at=now)},
        usd_twd_rate=32.0,
        quotes_updated_at=now,
        as_of_date=date(2025, 1, 10),
    )
    h = summary.holdings[0]
    assert h.avg_cost_orig == 101.2233
    assert h.avg_cost_twd == 101.2233
    # total_cost_twd still retains buy fees (303,670 + 600 = 304,270) for accurate P&L
    assert h.total_cost_twd == pytest.approx(304270.0)


def test_resolve_effective_tw_session_date_skips_weekends_premarket_and_holidays():
    """On weekends, pre-market, or Taiwan holidays, effective session date rolls back to Friday / last trading day."""
    from datetime import datetime
    from zoneinfo import ZoneInfo
    from app.services.portfolio_builder import resolve_effective_tw_session_date

    tz = ZoneInfo("Asia/Taipei")
    # Saturday & Sunday -> Friday 2026-12-04
    assert resolve_effective_tw_session_date(datetime(2026, 12, 5, 14, 0, tzinfo=tz)) == date(2026, 12, 4)
    assert resolve_effective_tw_session_date(datetime(2026, 12, 6, 10, 30, tzinfo=tz)) == date(2026, 12, 4)
    # Monday before 09:00 -> Friday 2026-12-04; after 09:00 -> Monday 2026-12-07
    assert resolve_effective_tw_session_date(datetime(2026, 12, 7, 8, 30, tzinfo=tz)) == date(2026, 12, 4)
    assert resolve_effective_tw_session_date(datetime(2026, 12, 7, 9, 5, tzinfo=tz)) == date(2026, 12, 7)
    # Fixed Taiwan holiday (New Year's Day 2026-01-01 Thu) -> 2025-12-31 Wed
    assert resolve_effective_tw_session_date(datetime(2026, 1, 1, 11, 0, tzinfo=tz)) == date(2025, 12, 31)
    # Custom non-trading weekday (e.g. typhoon closure 2026-07-10 Fri) -> 2026-07-09 Thu
    assert resolve_effective_tw_session_date(
        datetime(2026, 7, 10, 13, 0, tzinfo=tz),
        tw_non_trading_dates={date(2026, 7, 10)},
    ) == date(2026, 7, 9)


def test_yfinance_provider_enriches_flat_twse_weekend_quote(monkeypatch):
    """When TWSE MIS returns price == prev_close on weekends/holidays, backfill prev_close from yfinance while keeping Chinese name."""
    from datetime import datetime
    import app.services.market_data as market_data_mod
    from app.services.market_data import QuoteData, TwseTpexFallbackProvider, YFinanceMarketDataProvider

    provider = YFinanceMarketDataProvider(ttl_seconds=60)
    now = datetime(2026, 12, 5, 11, 0)
    monkeypatch.setattr(market_data_mod, "is_tw_market_open", lambda now=None: False)

    monkeypatch.setattr(
        TwseTpexFallbackProvider,
        "fetch_tw_quotes",
        lambda self, syms: {
            "2330": QuoteData(
                symbol="2330",
                price=2260.0,
                prev_close=2260.0,
                currency="TWD",
                updated_at=now,
                source="twse_tpex",
                company_name="台積電",
            )
        },
    )
    monkeypatch.setattr(
        YFinanceMarketDataProvider,
        "_fetch_single_yf_quote",
        lambda self, sym, mkt: QuoteData(
            symbol="2330",
            price=2260.0,
            prev_close=2315.0,
            currency="TWD",
            updated_at=now,
            source="yfinance",
            company_name="",
        ),
    )

    quotes, _, _ = provider.get_quotes([("2330", "TW")], force_refresh=True)
    assert quotes["2330"].price == pytest.approx(2260.0)
    assert quotes["2330"].prev_close == pytest.approx(2315.0)
    assert quotes["2330"].company_name == "台積電"








