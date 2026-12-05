from datetime import date
import pytest

from app.services.accounting import AccountConfig, DividendRecord, TxRecord
from app.services.history import (
    build_aligned_price_frame,
    compute_benchmark_comparison,
    compute_historical_equity_curve,
)


def test_cross_market_holiday_forward_fill():
    # TW open on Jan 2, closed Jan 3 (holiday simulation), open Jan 6
    # US open Jan 2, open Jan 3, closed Jan 6 (holiday simulation)
    price_series = {
        "2330": {date(2025, 1, 2): 1000.0, date(2025, 1, 6): 1050.0},
        "NVDA": {date(2025, 1, 2): 130.0, date(2025, 1, 3): 140.0},
    }
    df = build_aligned_price_frame(price_series, date(2025, 1, 2), date(2025, 1, 6))
    assert not df.isna().any().any()
    # On Jan 3 (TW holiday), 2330 forward-fills from Jan 2 (1000) while NVDA updates to 140
    assert df.at[date(2025, 1, 3), "2330"] == 1000.0
    assert df.at[date(2025, 1, 3), "NVDA"] == 140.0
    # On Jan 6 (US holiday), NVDA forward-fills from Jan 3 (140) while 2330 updates to 1050
    assert df.at[date(2025, 1, 6), "2330"] == 1050.0
    assert df.at[date(2025, 1, 6), "NVDA"] == 140.0


def test_dynamic_history_recalculation_with_dividends_and_benchmark_alpha():
    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
        2: AccountConfig(id=2, name="美股", account_type="US_BROKER", currency="USD", us_fee_free=True),
    }
    txs = [
        # Day 1 (Jan 2): Buy 1000 shares of 2330 @ 1000 (1,000,000 TWD)
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2330", "台積電", False, 1000, 1000.0, "TWD", 1.0, 0.0, 0.0),
        # Day 1 (Jan 2): Buy 100 shares of NVDA @ $100, FX 30.0 (300,000 TWD) -> Total invested = 1,300,000
        TxRecord(2, 2, date(2025, 1, 2), "BUY", "US", "NVDA", "NVIDIA", False, 100, 100.0, "USD", 30.0, 0.0, 0.0),
    ]
    divs = [
        # Jan 6: Cash dividend 65,000 TWD (+5% of 1.3M)
        DividendRecord(1, 1, date(2025, 1, 6), "CASH", "TW", "2330", "台積電", "TWD", 65000.0, 0.0, 65000.0, 1.0, 65000.0),
    ]
    price_series = {
        "2330": {date(2025, 1, 2): 1000.0, date(2025, 1, 3): 1000.0, date(2025, 1, 6): 1100.0},
        "NVDA": {date(2025, 1, 2): 100.0, date(2025, 1, 3): 110.0, date(2025, 1, 6): 110.0},
    }
    fx_series = {
        date(2025, 1, 2): 30.0,
        date(2025, 1, 3): 30.0,
        date(2025, 1, 6): 30.0,
    }

    hist = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=divs,
        price_series=price_series,
        fx_series=fx_series,
        range_key="ALL",
        as_of_date=date(2025, 1, 6),
    )

    assert len(hist.points) == 3
    # Jan 2: MV = 1,300,000, return = 0%
    assert hist.points[0].total_market_value_twd == pytest.approx(1_300_000.0)
    assert hist.points[0].return_excl_div_pct == pytest.approx(0.0)

    # Jan 6: 2330 MV = 1,100,000, NVDA MV = 330,000 -> Total MV = 1,430,000
    # Excl div PnL = +130,000 / 1,300,000 = +10.0%
    # Incl div PnL = +195,000 / 1,300,000 = +15.0%
    last = hist.points[-1]
    assert last.total_market_value_twd == pytest.approx(1_430_000.0)
    assert last.return_excl_div_pct == pytest.approx(10.0)
    assert last.return_incl_div_pct == pytest.approx(15.0)

    # Benchmark (^TWII) rose +5% over same period -> Alpha (incl div) = 15% - 5% = +10%
    bench_prices = {
        date(2025, 1, 2): 20000.0,
        date(2025, 1, 3): 20500.0,
        date(2025, 1, 6): 21000.0,
    }
    comp = compute_benchmark_comparison(hist, bench_prices, "^TWII", "ALL", include_dividends=True)
    assert comp.portfolio_period_return_pct == pytest.approx(15.0)
    assert comp.benchmark_period_return_pct == pytest.approx(5.0)
    assert comp.alpha_pct == pytest.approx(10.0)
    assert comp.methodology == "SHADOW_PORTFOLIO"
    assert comp.portfolio_final_value_twd == pytest.approx(1_495_000.0)
    assert comp.shadow_final_value_twd == pytest.approx(1_365_000.0)
    assert comp.excess_value_twd == pytest.approx(130_000.0)
    assert comp.cash_flow_events_count == 1


def test_twr_is_immune_to_adding_huge_buys_sells_and_leverage_cash_flows():
    """
    Rigorous verification: adding a massive new BUY, partial SELL, or PLEDGE/REPAY
    at market price must NOT artificially inflate or dilute Time-Weighted Return (TWR).
    """
    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    txs = [
        # Jan 2: Buy 1000 shares of 2330 @ 100 (100,000 TWD)
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2330", "台積電", False, 1000, 100.0, "TWD", 1.0, 0.0, 0.0),
        # Jan 6: After 2330 fell -20% to 80, add a HUGE 9,000,000 TWD buy of 0050 @ 180
        TxRecord(2, 1, date(2025, 1, 6), "BUY", "TW", "0050", "元大台灣50", True, 50000, 180.0, "TWD", 1.0, 0.0, 0.0),
        # Jan 7: Sell half of 0050 (4,500,000 TWD) at flat price 180 + pledge 2330 for 40,000 loan
        TxRecord(3, 1, date(2025, 1, 7), "SELL", "TW", "0050", "元大台灣50", True, 25000, 180.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(4, 1, date(2025, 1, 7), "PLEDGE_SET", "TW", "2330", "台積電", False, 1000, 0.0, "TWD", 1.0, 0.0, 0.0, loan_amount=40000.0, interest_rate=0.0),
    ]
    price_series = {
        "2330": {
            date(2025, 1, 2): 100.0,
            date(2025, 1, 3): 80.0,
            date(2025, 1, 6): 80.0,
            date(2025, 1, 7): 80.0,
            date(2025, 1, 8): 88.0,  # +10%
        },
        "0050": {
            date(2025, 1, 2): 180.0,
            date(2025, 1, 3): 180.0,
            date(2025, 1, 6): 180.0,
            date(2025, 1, 7): 180.0,
            date(2025, 1, 8): 198.0,  # +10%
        },
    }
    fx_series = {date(2025, 1, 2): 32.0}

    hist = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=[],
        price_series=price_series,
        fx_series=fx_series,
        range_key="ALL",
        as_of_date=date(2025, 1, 8),
        include_accrued_interest=True,
    )
    by_date = {p.date: p for p in hist.points}

    # Jan 2: 0.0%
    assert by_date[date(2025, 1, 2)].return_incl_div_pct == pytest.approx(0.0)
    # Jan 3: 2330 drops -20% -> TWR = -20.0%
    assert by_date[date(2025, 1, 3)].return_incl_div_pct == pytest.approx(-20.0)
    # Jan 6: Adding a 9,000,000 TWD buy at market price MUST keep TWR at -20.0% (ZERO jump!)
    assert by_date[date(2025, 1, 6)].return_incl_div_pct == pytest.approx(-20.0)
    # Jan 7: Selling 4,500,000 TWD & taking 40,000 pledge loan MUST keep TWR at -20.0% (ZERO jump!)
    assert by_date[date(2025, 1, 7)].return_incl_div_pct == pytest.approx(-20.0)
    # Jan 8: Both holdings rise +10% (net equity on Jan 7 was 4,540,000; MV rises by 458,000 -> +10.088% on leveraged equity)
    # Wait: MV on Jan 7 = 80,000 + 4,500,000 = 4,580,000; Debt = 40,000; Equity = 4,540,000.
    # MV on Jan 8 = 88,000 + 4,950,000 = 5,038,000; Equity = 4,998,000 -> daily return = +458,000 / 4,540,000 = +10.0881%
    # Compounded NAV = 0.80 * (4,998,000 / 4,540,000) = 0.880705 -> -11.93%
    expected_final = (0.80 * (4_998_000.0 / 4_540_000.0) - 1.0) * 100.0
    assert by_date[date(2025, 1, 8)].return_incl_div_pct == pytest.approx(expected_final, abs=0.02)

    # Benchmark comparison should report exact max drawdown = -20.0%
    bench_prices = {
        date(2025, 1, 2): 100.0,
        date(2025, 1, 3): 95.0,
        date(2025, 1, 6): 96.0,
        date(2025, 1, 7): 96.0,
        date(2025, 1, 8): 100.0,
    }
    comp = compute_benchmark_comparison(hist, bench_prices, "^TWII", "ALL", include_dividends=True)
    assert comp.portfolio_max_drawdown_pct == pytest.approx(-20.0)
    assert comp.benchmark_max_drawdown_pct == pytest.approx(-5.0)
    assert comp.start_date == date(2025, 1, 2)
    assert comp.end_date == date(2025, 1, 8)
    assert comp.trading_days == 5


def test_single_etf_portfolio_matches_identical_etf_benchmark_both_excl_and_incl_div():
    """
    Holding 100% of 0050 (frictionless) and comparing against Shadow Portfolio 0050.TW
    must produce 0.00% Alpha and 0.00 TWD excess value for BOTH excl-div and incl-div!
    When real brokerage fees are paid, Shadow Portfolio truthfully reflects the exact fee drag.
    """
    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    txs_no_fee = [
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "0050", "元大台灣50", True, 4000.0, 48.5125, "TWD", 1.0, 0.0, 0.0),
    ]
    divs = [
        DividendRecord(1, 1, date(2025, 1, 17), "CASH", "TW", "0050", "元大台灣50", "TWD", 2700.0, 0.0, 2700.0, 1.0, 2700.0),
    ]
    prices = {
        date(2025, 1, 2): 48.5125,
        date(2025, 1, 16): 50.0,
        date(2025, 1, 17): 49.5,  # Ex-dividend drop after 0.675/sh payout
        date(2025, 1, 20): 52.0,
    }
    hist = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs_no_fee,
        dividends=divs,
        price_series={"0050": prices},
        fx_series={date(2025, 1, 2): 32.0},
        range_key="ALL",
        as_of_date=date(2025, 1, 20),
    )

    comp_excl = compute_benchmark_comparison(
        hist, prices, "0050.TW", "ALL", include_dividends=False
    )
    assert comp_excl.methodology == "SHADOW_PORTFOLIO"
    assert comp_excl.alpha_pct == pytest.approx(0.0, abs=0.01)
    assert comp_excl.excess_value_twd == pytest.approx(0.0, abs=0.5)

    comp_incl = compute_benchmark_comparison(
        hist,
        prices,
        "0050.TW",
        "ALL",
        include_dividends=True,
        benchmark_dividends={date(2025, 1, 17): 0.675},
    )
    assert comp_incl.portfolio_period_return_pct > comp_excl.portfolio_period_return_pct
    assert comp_incl.benchmark_period_return_pct == pytest.approx(comp_incl.portfolio_period_return_pct, abs=0.01)
    assert comp_incl.alpha_pct == pytest.approx(0.0, abs=0.01)
    assert comp_incl.excess_value_twd == pytest.approx(0.0, abs=0.5)

    # With real fee=77.0, real portfolio pays 77 TWD friction vs frictionless shadow ETF -> excess_value_twd = -77.0
    txs_with_fee = [
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "0050", "元大台灣50", True, 4000.0, 48.5125, "TWD", 1.0, 77.0, 0.0),
    ]
    hist_fee = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs_with_fee,
        dividends=divs,
        price_series={"0050": prices},
        fx_series={date(2025, 1, 2): 32.0},
        range_key="ALL",
        as_of_date=date(2025, 1, 20),
    )
    comp_fee = compute_benchmark_comparison(
        hist_fee,
        prices,
        "0050.TW",
        "ALL",
        include_dividends=False,
    )
    assert comp_fee.excess_value_twd < 0
    assert comp_fee.alpha_pct < 0


def test_shadow_portfolio_mirrors_uneven_dca_withdrawals_and_subperiod():
    """
    Shadow Portfolio Simulation verification:
    1. Every external TWD cash flow (buy & sell) is mirrored on exact date & TWD amount.
    2. Adding a huge last-day buy (weight=0) must NOT inflate excess_value_twd or alpha_pct.
    3. Sub-period windows (e.g. 1M) initialize Shadow Portfolio with opening net_assets_twd.
    """
    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    txs = [
        # Jan 2: Buy 1000 @ 100 -> CF = +100,000
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2330", "台積電", False, 1000, 100.0, "TWD", 1.0, 0.0, 0.0),
        # Feb 3: Add 1000 @ 120 -> CF = +120,000
        TxRecord(2, 1, date(2025, 2, 3), "BUY", "TW", "2330", "台積電", False, 1000, 120.0, "TWD", 1.0, 0.0, 0.0),
        # Mar 10: Sell 500 @ 140 -> CF = -70,000 (1500 shares left, occurs mid-1M window)
        TxRecord(3, 1, date(2025, 3, 10), "SELL", "TW", "2330", "台積電", False, 500, 140.0, "TWD", 1.0, 0.0, 0.0),
    ]
    stock_prices = {
        date(2025, 1, 2): 100.0,
        date(2025, 2, 3): 120.0,
        date(2025, 3, 3): 125.0,
        date(2025, 3, 10): 140.0,
        date(2025, 4, 1): 150.0,
    }
    bench_prices = {
        date(2025, 1, 2): 100.0,
        date(2025, 2, 3): 100.0,
        date(2025, 3, 3): 105.0,
        date(2025, 3, 10): 110.0,
        date(2025, 4, 1): 110.0,
    }
    fx_series = {date(2025, 1, 2): 32.0}

    hist = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=[],
        price_series={"2330": stock_prices},
        fx_series=fx_series,
        range_key="ALL",
        as_of_date=date(2025, 4, 1),
    )
    comp = compute_benchmark_comparison(hist, bench_prices, "^TWII", "ALL", include_dividends=False)

    # Exact manual Shadow Portfolio calculation:
    # Jan 2: +100,000 @ 100 -> 1000 units
    # Feb 3: +120,000 @ 100 -> +1200 units = 2200 units
    # Mar 3: -70,000 @ 110 -> -636.363636 units = 1563.636364 units
    # Apr 1: 1563.636364 * 110 = 172,000.00 TWD
    # Real Apr 1: 1500 * 150 = 225,000.00 TWD
    # Net invested: 100,000 + 120,000 - 70,000 = 150,000.00 TWD
    # Real profit: +75,000; Shadow profit: +22,000; Excess profit: +53,000
    assert comp.methodology == "SHADOW_PORTFOLIO"
    assert comp.cash_flow_events_count == 3
    assert comp.net_invested_twd == pytest.approx(150_000.0, abs=0.5)
    assert comp.portfolio_final_value_twd == pytest.approx(225_000.0, abs=0.5)
    assert comp.shadow_final_value_twd == pytest.approx(172_000.0, abs=0.5)
    assert comp.portfolio_profit_twd == pytest.approx(75_000.0, abs=0.5)
    assert comp.shadow_profit_twd == pytest.approx(22_000.0, abs=0.5)
    assert comp.excess_value_twd == pytest.approx(53_000.0, abs=0.5)
    assert comp.portfolio_xirr_pct is not None and comp.shadow_xirr_pct is not None
    assert comp.portfolio_xirr_pct > comp.shadow_xirr_pct

    # Adding a huge 1,500,000 TWD BUY on the final day (Apr 1) must NOT inflate excess profit or Alpha!
    txs_plus_huge_last_day = txs + [
        TxRecord(4, 1, date(2025, 4, 1), "BUY", "TW", "2330", "台積電", False, 10000, 150.0, "TWD", 1.0, 0.0, 0.0),
    ]
    hist_huge = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs_plus_huge_last_day,
        dividends=[],
        price_series={"2330": stock_prices},
        fx_series=fx_series,
        range_key="ALL",
        as_of_date=date(2025, 4, 1),
    )
    comp_huge = compute_benchmark_comparison(hist_huge, bench_prices, "^TWII", "ALL", include_dividends=False)
    assert comp_huge.excess_value_twd == pytest.approx(comp.excess_value_twd, abs=1.0)
    assert comp_huge.alpha_pct == pytest.approx(comp.alpha_pct, abs=0.05)

    # Sub-period window (1M: Mar 2 -> Apr 1) starts mid-stream with opening equity (2000 * 120 = 240,000 on Mar 2)
    hist_1m = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=[],
        price_series={"2330": stock_prices},
        fx_series=fx_series,
        range_key="1M",
        as_of_date=date(2025, 4, 1),
    )
    assert hist_1m.starts_at_inception is False
    comp_1m = compute_benchmark_comparison(hist_1m, bench_prices, "^TWII", "1M", include_dividends=False)
    assert comp_1m.points[0].portfolio_return_pct == pytest.approx(0.0)
    assert comp_1m.points[0].benchmark_return_pct == pytest.approx(0.0)
    assert comp_1m.points[0].portfolio_value_twd == pytest.approx(comp_1m.points[0].shadow_value_twd, abs=0.5)
    assert comp_1m.cash_flow_events_count == 1  # Only the Mar 3 sell occurred inside the 1M window


def test_daily_pnl_strips_cash_flows_and_tracks_dividends():
    """Verify daily_pnl_twd / daily_return_pct strip external buys/sells and separate cash dividends."""
    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    txs = [
        # Day 1 (Mon): Buy 1000 @ 100 (close 100) -> daily_pnl = 0
        TxRecord(1, 1, date(2025, 1, 6), "BUY", "TW", "2330", "台積電", False, 1000, 100.0, "TWD", 1.0, 0.0, 0.0),
        # Day 3 (Wed): Add 1000 @ 110 (close 110, prev close 105) -> existing 1000 gained +5,000; new 1000 gained 0 -> daily_pnl = +5,000
        TxRecord(2, 1, date(2025, 1, 8), "BUY", "TW", "2330", "台積電", False, 1000, 110.0, "TWD", 1.0, 0.0, 0.0),
    ]
    divs = [
        # Day 4 (Thu): Cash dividend +3,000 while stock drops from 110 to 108 (-4,000 price move)
        DividendRecord(1, 1, date(2025, 1, 9), "CASH", "TW", "2330", "台積電", "TWD", 3000.0, 0.0, 3000.0, 1.0, 3000.0, 0.0),
    ]
    prices = {
        date(2025, 1, 6): 100.0,
        date(2025, 1, 7): 105.0,
        date(2025, 1, 8): 110.0,
        date(2025, 1, 9): 108.0,
    }
    hist = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=divs,
        price_series={"2330": prices},
        fx_series={date(2025, 1, 6): 32.0},
        range_key="ALL",
        as_of_date=date(2025, 1, 9),
    )
    by_date = {p.date: p for p in hist.points}
    assert by_date[date(2025, 1, 6)].daily_pnl_twd == pytest.approx(0.0)
    assert by_date[date(2025, 1, 7)].daily_pnl_twd == pytest.approx(5000.0)
    assert by_date[date(2025, 1, 7)].daily_return_pct == pytest.approx(5.0)
    # Day 3: +110,000 buy inflow must NOT distort daily_pnl_twd!
    assert by_date[date(2025, 1, 8)].daily_pnl_twd == pytest.approx(5000.0)
    # Day 4: 2000 * (108 - 110) = -4,000 excl div; -4,000 + 3,000 = -1,000 incl div
    assert by_date[date(2025, 1, 9)].daily_pnl_twd == pytest.approx(-4000.0)
    assert by_date[date(2025, 1, 9)].daily_pnl_incl_div_twd == pytest.approx(-1000.0)


def test_daily_paper_vs_actual_pnl_separates_fees_tax_and_interest():
    """Paper daily P&L tracks pure price/FX move; Actual daily P&L deducts fee, tax, and daily interest."""
    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    txs = [
        # Mon Jan 6: Margin buy 1000 @ 100 (fee=40, loan=60,000, rate=6% -> ~10 TWD/day once T+2 settles)
        TxRecord(
            1, 1, date(2025, 1, 6), "MARGIN_BUY", "TW", "2330", "台積電", False,
            1000, 100.0, "TWD", 1.0, 40.0, 0.0,
            margin_ratio=0.6, self_funded_amount=40040.0, loan_amount=60000.0, interest_rate=0.06,
        ),
        # Fri Jan 10: Margin sell 1000 @ 105 (prev close 105 -> 0 price move, fee=42, tax=315)
        TxRecord(2, 1, date(2025, 1, 10), "MARGIN_SELL", "TW", "2330", "台積電", False, 1000, 105.0, "TWD", 1.0, 42.0, 315.0),
    ]
    prices = {
        date(2025, 1, 6): 100.0,
        date(2025, 1, 7): 102.0,
        date(2025, 1, 8): 105.0,
        date(2025, 1, 9): 105.0,
        date(2025, 1, 10): 105.0,
    }
    hist = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=[],
        price_series={"2330": prices},
        fx_series={date(2025, 1, 6): 32.0},
        range_key="ALL",
        as_of_date=date(2025, 1, 10),
    )
    by_date = {p.date: p for p in hist.points}
    # Day 1: price unchanged -> paper = 0, actual = -40 (fee)
    assert by_date[date(2025, 1, 6)].daily_paper_pnl_twd == pytest.approx(0.0)
    assert by_date[date(2025, 1, 6)].daily_pnl_twd == pytest.approx(-40.0)
    # Day 2: +2,000 price move, no settlement interest yet
    assert by_date[date(2025, 1, 7)].daily_paper_pnl_twd == pytest.approx(2000.0)
    # Day 4 (Thu Jan 9, after T+2 Jan 8): price unchanged -> paper = 0, actual < 0 (1 day interest)
    assert by_date[date(2025, 1, 9)].daily_paper_pnl_twd == pytest.approx(0.0)
    assert by_date[date(2025, 1, 9)].daily_pnl_twd < 0.0
    # Day 5 (Fri Jan 10, sell @ 105 = prev close): paper = 0, actual = -(42 + 315 + daily interest)
    assert by_date[date(2025, 1, 10)].daily_paper_pnl_twd == pytest.approx(0.0)
    assert by_date[date(2025, 1, 10)].daily_pnl_twd <= -357.0


def test_daily_mv_basis_matches_day_change_and_separates_leverage_return():
    """Verify 帳面市值 (daily_mv_*) matches 今日漲跌損益 unlevered %, while 淨資產 (daily_paper_*) reflects leverage %."""
    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    txs = [
        # Margin buy 1000 @ 100 (self=40,000, loan=60,000 -> 2.5x leverage)
        TxRecord(
            1, 1, date(2025, 1, 6), "MARGIN_BUY", "TW", "2330", "台積電", False,
            1000, 100.0, "TWD", 1.0, 0.0, 0.0,
            margin_ratio=0.6, self_funded_amount=40000.0, loan_amount=60000.0, interest_rate=0.06,
        ),
    ]
    prices = {
        date(2025, 1, 6): 100.0,
        date(2025, 1, 7): 104.0,  # +4% stock move -> +4,000 TWD; unlevered +4.0%, leveraged net equity +10.0%
    }
    hist = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=[],
        price_series={"2330": prices},
        fx_series={date(2025, 1, 6): 32.0},
        range_key="ALL",
        as_of_date=date(2025, 1, 7),
    )
    by_date = {p.date: p for p in hist.points}
    day2 = by_date[date(2025, 1, 7)]
    assert day2.daily_mv_pnl_twd == pytest.approx(4000.0)
    assert day2.daily_mv_return_pct == pytest.approx(4.0)
    assert day2.daily_paper_pnl_twd == pytest.approx(4000.0)
    assert day2.daily_paper_return_pct == pytest.approx(10.0)


def test_modified_dietz_empty_opening_period_anchors_span_at_first_cash_flow():
    """
    If a sliced sub-period (e.g. 6M) starts with 0 net assets (empty cash period)
    and capital enters halfway through followed by a second deposit halfway after that,
    Modified Dietz must anchor total_span at the FIRST active cash flow date (weight 0.50,
    not 0.25 diluted by the empty opening months).
    """
    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    # Earlier position bought & completely sold before the 6M sub-period starts (2025-07-01)
    # Empty from 2025-07-01 .. 2025-09-30 (91 days), then:
    # - 2025-10-01: BUY 1,000,000 @ 100 (day 0 of active span, weight = 1.0)
    # - 2025-11-15: BUY 1,000,000 @ 100 (midpoint of 90-day span 10/01..12/30 -> weight = 45/90 = 0.5)
    # - 2025-12-30: Price rises to 110 -> total value = 2,200,000, profit = +200,000
    # Expected Modified Dietz avg_cap = 1,000,000 * 1.0 + 1,000,000 * 0.5 = 1,500,000
    # Expected return = 200,000 / 1,500,000 = +13.33% (NOT 200,000 / 1,247,253 = +16.04%!)
    txs = [
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2330", "台積電", False, 1000, 100.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(2, 1, date(2025, 3, 3), "SELL", "TW", "2330", "台積電", False, 1000, 100.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(3, 1, date(2025, 10, 1), "BUY", "TW", "2330", "台積電", False, 10000, 100.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(4, 1, date(2025, 11, 15), "BUY", "TW", "2330", "台積電", False, 10000, 100.0, "TWD", 1.0, 0.0, 0.0),
    ]
    prices = {
        date(2025, 1, 2): 100.0,
        date(2025, 7, 1): 100.0,
        date(2025, 10, 1): 100.0,
        date(2025, 11, 15): 100.0,
        date(2025, 12, 30): 110.0,
    }
    hist = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=[],
        price_series={"2330": prices},
        fx_series={date(2025, 1, 2): 32.0},
        range_key="6M",
        as_of_date=date(2025, 12, 30),
    )
    bench_prices = {
        date(2025, 7, 1): 100.0,
        date(2025, 10, 1): 100.0,
        date(2025, 11, 15): 100.0,
        date(2025, 12, 30): 110.0,
    }
    comp = compute_benchmark_comparison(hist, bench_prices, "^TWII", "6M", include_dividends=False)
    assert comp.portfolio_period_return_pct == pytest.approx(13.33, abs=0.05)
    assert comp.benchmark_period_return_pct == pytest.approx(13.33, abs=0.05)
    assert comp.alpha_pct == pytest.approx(0.0, abs=0.05)


def test_benchmark_1m_and_3m_identical_when_only_empty_cash_precedes_same_trades():
    """
    If an account fully liquidated months ago and only re-entered within the last 1M,
    1M and 3M contain the exact same trades with different lengths of leading empty cash days.
    Empty pre-entry days must be excluded so 1M and 3M produce 100% identical returns,
    benchmark drawdowns, volatility, Sharpe, Beta, Win Rate, TE, IR, and chart points.
    """
    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    txs = [
        # Old position fully liquidated in August
        TxRecord(1, 1, date(2026, 7, 1), "BUY", "TW", "2330", "台積電", False, 100, 100.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(2, 1, date(2026, 8, 20), "SELL", "TW", "2330", "台積電", False, 100, 95.0, "TWD", 1.0, 0.0, 0.0),
        # Re-entry within the last 1M
        TxRecord(3, 1, date(2026, 11, 18), "BUY", "TW", "3189", "景碩", False, 10, 590.0, "TWD", 1.0, 1.0, 0.0),
        TxRecord(4, 1, date(2026, 11, 20), "BUY", "TW", "2330", "台積電", False, 1, 1990.0, "TWD", 1.0, 1.0, 0.0),
        TxRecord(5, 1, date(2026, 11, 23), "BUY", "TW", "3189", "景碩", False, 10, 423.0, "TWD", 1.0, 1.0, 0.0),
    ]
    # Benchmark drops sharply during the empty period (Sep -> Nov 17), then rallies after Nov 18
    bench_prices = {
        date(2026, 7, 1): 45000.0,
        date(2026, 9, 3): 46000.0,
        date(2026, 10, 15): 38000.0,
        date(2026, 11, 2): 44000.0,
        date(2026, 11, 17): 36000.0,
        date(2026, 11, 18): 37000.0,
        date(2026, 11, 19): 36500.0,
        date(2026, 11, 20): 37500.0,
        date(2026, 11, 23): 38000.0,
        date(2026, 11, 25): 39000.0,
        date(2026, 11, 27): 39500.0,
        date(2026, 12, 1): 40500.0,
        date(2026, 12, 2): 41000.0,
    }
    price_series = {
        "2330": {
            date(2026, 7, 1): 100.0,
            date(2026, 8, 20): 95.0,
            date(2026, 11, 20): 1990.0,
            date(2026, 11, 23): 2010.0,
            date(2026, 11, 25): 2050.0,
            date(2026, 11, 27): 2020.0,
            date(2026, 12, 1): 2100.0,
            date(2026, 12, 2): 2150.0,
        },
        "3189": {
            date(2026, 11, 18): 579.0,
            date(2026, 11, 19): 540.0,
            date(2026, 11, 20): 480.0,
            date(2026, 11, 23): 470.0,
            date(2026, 11, 25): 520.0,
            date(2026, 11, 27): 550.0,
            date(2026, 12, 1): 580.0,
            date(2026, 12, 2): 588.0,
        },
    }
    fx_series = {date(2026, 7, 1): 32.0}

    hist_1m = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=[],
        price_series=price_series,
        fx_series=fx_series,
        range_key="1M",
        as_of_date=date(2026, 12, 2),
    )
    hist_3m = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=[],
        price_series=price_series,
        fx_series=fx_series,
        range_key="3M",
        as_of_date=date(2026, 12, 2),
    )

    comp_1m = compute_benchmark_comparison(hist_1m, bench_prices, "^TWII", "1M", include_dividends=False)
    comp_3m = compute_benchmark_comparison(hist_3m, bench_prices, "^TWII", "3M", include_dividends=False)

    # Leading empty days are preserved on the chart X-axis (NOT trimmed)
    assert comp_1m.start_date == hist_1m.points[0].date
    assert comp_3m.start_date == hist_3m.points[0].date
    assert comp_3m.trading_days > comp_1m.trading_days
    assert comp_1m.points[0].portfolio_return_pct == 0.0
    assert comp_1m.points[0].benchmark_return_pct == 0.0
    assert comp_1m.points[0].benchmark_drawdown_pct == 0.0
    assert comp_3m.points[0].benchmark_drawdown_pct == 0.0

    # Yet all performance & risk metrics remain 100% identical between 1M and 3M
    assert comp_1m.cash_flow_events_count == comp_3m.cash_flow_events_count == 3
    assert comp_1m.portfolio_period_return_pct == comp_3m.portfolio_period_return_pct
    assert comp_1m.benchmark_period_return_pct == comp_3m.benchmark_period_return_pct
    assert comp_1m.alpha_pct == comp_3m.alpha_pct
    assert comp_1m.portfolio_final_value_twd == comp_3m.portfolio_final_value_twd
    assert comp_1m.shadow_final_value_twd == comp_3m.shadow_final_value_twd
    assert comp_1m.excess_value_twd == comp_3m.excess_value_twd
    assert comp_1m.portfolio_max_drawdown_pct == comp_3m.portfolio_max_drawdown_pct
    assert comp_1m.benchmark_max_drawdown_pct == comp_3m.benchmark_max_drawdown_pct
    # Benchmark drawdown must NOT reflect the Sep/Oct crash when shadow portfolio was still empty
    assert comp_1m.benchmark_max_drawdown_pct > -5.0
    assert comp_1m.portfolio_volatility_pct == comp_3m.portfolio_volatility_pct
    assert comp_1m.benchmark_volatility_pct == comp_3m.benchmark_volatility_pct
    assert comp_1m.portfolio_sharpe == comp_3m.portfolio_sharpe
    assert comp_1m.benchmark_sharpe == comp_3m.benchmark_sharpe
    assert comp_1m.beta == comp_3m.beta
    assert comp_1m.win_rate_pct == comp_3m.win_rate_pct
    assert comp_1m.tracking_error_pct == comp_3m.tracking_error_pct
    assert comp_1m.information_ratio == comp_3m.information_ratio


def test_resolve_yf_ticker_preserves_index_and_fx_symbols(monkeypatch):
    """Index (^TWII, ^GSPC) and FX (=X) tickers must never get .TW/.TWO suffixes, and ^TWII maps to tse_t00.tw."""
    from types import SimpleNamespace
    import app.services.market_data as md_mod
    from app.services.market_data import TwseTpexFallbackProvider, YFinanceMarketDataProvider

    provider = YFinanceMarketDataProvider(ttl_seconds=60)
    assert provider.resolve_yf_ticker("^TWII", "TW") == ["^TWII"]
    assert provider.resolve_yf_ticker("^TWOII", "TW") == ["^TWOII"]
    assert provider.resolve_yf_ticker("USDTWD=X", "TW") == ["USDTWD=X"]
    assert provider.resolve_yf_ticker("2330", "TW") == ["2330.TW", "2330.TWO"]

    captured_params = []

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def get(self, url, params=None):
            captured_params.append(params)
            return SimpleNamespace(
                status_code=200,
                json=lambda: {
                    "msgArray": [
                        {"c": "t00", "y": "42043.09", "z": "40963.46", "n": "發行量加權股價指數"},
                        {"c": "2330", "y": "2315.0", "z": "2260.0", "n": "台積電"},
                    ]
                },
            )

    monkeypatch.setattr(md_mod.httpx, "Client", FakeClient)
    tw_quotes = TwseTpexFallbackProvider().fetch_tw_quotes(["^TWII", "^GSPC", "2330"])
    assert captured_params
    ex_ch = captured_params[0]["ex_ch"]
    assert "tse_t00.tw" in ex_ch
    assert "^TWII" not in ex_ch
    assert "^GSPC" not in ex_ch
    assert tw_quotes["^TWII"].price == pytest.approx(40963.46)
    assert tw_quotes["2330"].price == pytest.approx(2260.0)


def test_benchmark_shows_full_timeline_before_first_transaction():
    """
    When a user selects e.g. 6M or 1Y but their very first transaction occurred later
    inside the window, pad_history_to_full_window prepends empty pre-inception days so the
    chart displays the full timeline starting at 0% / NT$0 while preserving exact returns.
    """
    from app.services.history import pad_history_to_full_window

    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    # User's very first trade ever was on 2026-11-18
    txs = [
        TxRecord(1, 1, date(2026, 11, 18), "BUY", "TW", "2330", "台積電", False, 1000, 1000.0, "TWD", 1.0, 0.0, 0.0),
    ]
    price_series = {
        "2330": {
            date(2026, 11, 18): 1000.0,
            date(2026, 12, 4): 1100.0,
        }
    }
    bench_prices = {
        date(2026, 6, 8): 20000.0,
        date(2026, 9, 1): 21000.0,
        date(2026, 11, 18): 22000.0,
        date(2026, 12, 4): 23100.0,  # +5% after 2026-11-18
    }
    as_of = date(2026, 12, 4)
    raw_hist = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=[],
        price_series=price_series,
        fx_series={date(2026, 11, 18): 32.0},
        range_key="6M",
        as_of_date=as_of,
    )
    padded_hist = pad_history_to_full_window(raw_hist, range_key="6M", as_of_date=as_of)
    comp = compute_benchmark_comparison(padded_hist, bench_prices, "^TWII", "6M", include_dividends=False)

    # Full 6M timeline (2026-06-07 .. 2026-12-04) is displayed on the chart
    assert comp.start_date == date(2026, 6, 7)
    assert comp.end_date == date(2026, 12, 4)
    assert comp.points[0].date == date(2026, 6, 7)
    assert comp.points[0].portfolio_return_pct == 0.0
    assert comp.points[0].benchmark_return_pct == 0.0
    assert comp.points[0].portfolio_value_twd == 0.0
    assert comp.points[0].shadow_value_twd == 0.0

    # Performance metrics reflect only the active period starting on first trade (2026-11-18)
    assert comp.cash_flow_events_count == 1
    assert comp.portfolio_period_return_pct == pytest.approx(10.0, abs=0.05)
    assert comp.benchmark_period_return_pct == pytest.approx(5.0, abs=0.05)
    assert comp.alpha_pct == pytest.approx(5.0, abs=0.05)


def test_pad_history_does_not_prepend_zeros_for_subperiod_with_existing_holdings():
    """
    Regression test for vertical +1000% spike bug:
    When a user already held positions BEFORE the sliced window (e.g. 3M starting Saturday 2026-09-05,
    first trading day Monday 2026-09-07), `starts_at_inception` is False.
    `pad_history_to_full_window` MUST NOT prepend zero points for 2026-09-05, otherwise
    opening Net Equity on 2026-09-07 would be miscounted as instant profit from NT$0.
    """
    from app.services.history import pad_history_to_full_window

    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    txs = [
        # Pre-existing holding bought well before 3M window
        TxRecord(1, 1, date(2026, 6, 1), "BUY", "TW", "2330", "台積電", False, 1000, 1000.0, "TWD", 1.0, 0.0, 0.0),
        # Small add on Monday 2026-09-07 (first business day of 3M window)
        TxRecord(2, 1, date(2026, 9, 7), "BUY", "TW", "2330", "台積電", False, 100, 1000.0, "TWD", 1.0, 0.0, 0.0),
    ]
    price_series = {
        "2330": {
            date(2026, 6, 1): 1000.0,
            date(2026, 9, 7): 1000.0,
            date(2026, 12, 4): 1100.0,
        }
    }
    bench_prices = {
        date(2026, 9, 7): 100.0,
        date(2026, 12, 4): 105.0,
    }
    as_of = date(2026, 12, 4)  # 3M desired_start = 2026-09-05 (Saturday)
    raw_hist = compute_historical_equity_curve(
        accounts=accounts,
        transactions=txs,
        dividends=[],
        price_series=price_series,
        fx_series={date(2026, 6, 1): 32.0},
        range_key="3M",
        as_of_date=as_of,
    )
    assert raw_hist.starts_at_inception is False
    padded_hist = pad_history_to_full_window(raw_hist, range_key="3M", as_of_date=as_of)
    # Must NOT prepend a fake 2026-09-05 zero point
    assert padded_hist.points[0].date == date(2026, 9, 7)

    comp = compute_benchmark_comparison(padded_hist, bench_prices, "0050.TW", "3M", include_dividends=False)
    assert comp.points[0].date == date(2026, 9, 7)
    assert comp.points[0].portfolio_return_pct == pytest.approx(0.0, abs=0.05)
    assert comp.points[0].benchmark_return_pct == pytest.approx(0.0, abs=0.05)
    assert comp.portfolio_period_return_pct == pytest.approx(10.0, abs=0.1)
    assert comp.benchmark_period_return_pct == pytest.approx(5.0, abs=0.1)










