from datetime import date
from unittest.mock import MagicMock
import pytest

from app.services.accounting import AccountConfig, DividendRecord, TxRecord, compute_accounting_state
from app.services.history import compute_historical_equity_curve
from app.services.splits import (
    KNOWN_STOCK_SPLITS,
    load_splits_and_ref_closes,
    normalize_records_for_splits,
)


def test_presplit_raw_buy_auto_normalizes_and_allows_postsplit_sell():
    """
    Strict raw-trade rule: User enters original pre-split trade 2025-01-02 BUY 0050
    1,000 shares @ 194.05 (before 2025-06-11/18 1-for-4 split). System unconditionally
    normalizes it to 4,000 shares @ 48.5125 with identical total cost, smooth TWR,
    and allows selling 4,000 post-split shares.
    """
    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    raw_txs = [
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "0050", "元大台灣50", True, 1000.0, 194.05, "TWD", 1.0, 0.0, 0.0),
    ]
    ref_closes = {
        "0050": {
            date(2025, 1, 2): 48.51,   # Yahoo Finance split-adjusted close
            date(2025, 6, 18): 50.00,
            date(2025, 7, 1): 52.00,
        }
    }
    splits_map = {"0050": KNOWN_STOCK_SPLITS["0050"]}
    norm_txs, norm_divs = normalize_records_for_splits(
        raw_txs, [], splits_map, as_of_date=date(2025, 7, 1)
    )

    assert len(norm_txs) == 1
    assert norm_txs[0].quantity == pytest.approx(4000.0)
    assert norm_txs[0].price == pytest.approx(48.5125)

    # Historical curve & TWR have ZERO -75% crash
    hist = compute_historical_equity_curve(
        accounts=accounts,
        transactions=norm_txs,
        dividends=norm_divs,
        price_series=ref_closes,
        fx_series={date(2025, 1, 2): 32.0},
        range_key="ALL",
        as_of_date=date(2025, 7, 1),
    )
    by_d = {p.date: p for p in hist.points}
    assert by_d[date(2025, 1, 2)].total_market_value_twd == pytest.approx(4000.0 * 48.51)
    assert by_d[date(2025, 1, 2)].return_incl_div_pct == pytest.approx(0.0, abs=0.05)
    expected_ret = (208000.0 / 194050.0 - 1.0) * 100.0
    assert by_d[date(2025, 7, 1)].total_market_value_twd == pytest.approx(208000.0)
    assert by_d[date(2025, 7, 1)].return_incl_div_pct == pytest.approx(expected_ret, abs=0.1)

    # Post-split SELL of all 4,000 shares @ 52.00 -> strict FIFO must succeed!
    raw_txs_with_sell = raw_txs + [
        TxRecord(2, 1, date(2025, 7, 1), "SELL", "TW", "0050", "元大台灣50", True, 4000.0, 52.00, "TWD", 1.0, 0.0, 0.0),
    ]
    norm_txs2, _ = normalize_records_for_splits(
        raw_txs_with_sell, [], splits_map, as_of_date=date(2025, 7, 1)
    )
    state = compute_accounting_state(accounts, norm_txs2, [], strict=True)
    assert state.get_cash_quantity(1, "0050") == pytest.approx(0.0)
    assert state.total_realized_pnl_twd == pytest.approx(208000.0 - 194050.0)


def test_deterministic_raw_rule_normalizes_all_presplit_events_including_small_stock_dividends():
    """
    Under the strict raw-trade-only rule, even small corporate-action multipliers
    (e.g. 1.05x stock dividend in yfinance) normalize BOTH pre-split BUY and pre-split SELL
    identically so there is never a buy/sell mismatch or phantom leftover shares.
    """
    accounts = {
        1: AccountConfig(id=1, name="台股", account_type="TW_BROKER", currency="TWD"),
    }
    raw_txs = [
        TxRecord(1, 1, date(2025, 3, 3), "BUY", "TW", "2449", "京元電子", False, 100.0, 103.5, "TWD", 1.0, 0.0, 0.0),
        TxRecord(2, 1, date(2025, 3, 5), "SELL", "TW", "2449", "京元電子", False, 100.0, 105.0, "TWD", 1.0, 0.0, 0.0),
    ]
    raw_divs = [
        DividendRecord(1, 1, date(2025, 6, 1), "STOCK", "TW", "2449", "京元電子", "TWD", 0.0, 0.0, 0.0, 1.0, 0.0, stock_shares=10.0),
    ]
    splits_map = {"2449": {date(2026, 7, 28): 1.05}}
    norm_txs, norm_divs = normalize_records_for_splits(
        raw_txs, raw_divs, splits_map, as_of_date=date(2026, 12, 1)
    )
    assert norm_txs[0].quantity == pytest.approx(105.0)
    assert norm_txs[1].quantity == pytest.approx(105.0)
    assert norm_divs[0].stock_shares == pytest.approx(10.5)

    state = compute_accounting_state(accounts, norm_txs, [], strict=True)
    assert state.get_cash_quantity(1, "2449") == pytest.approx(0.0)
    assert state.total_realized_pnl_twd == pytest.approx(150.0)


def test_halt_start_and_resume_split_dates_within_30_days_never_double_count():
    """
    Taiwan stock splits have a 7-14 day trading halt (e.g. 2327 halted 2025-08-14,
    resumed 2025-08-25 — 11 days apart). Live provider split date and KNOWN_STOCK_SPLITS
    must deduplicate to ONE 4x split, never 4x * 4x = 16x!
    """
    class DummyProvider:
        def get_split_history(self, symbol, market, start_date, end_date):
            return {date(2025, 8, 14): 4.0, date(2025, 8, 25): 4.0} if symbol == "2327" else {}

    raw_txs = [
        TxRecord(1, 1, date(2025, 6, 4), "BUY", "TW", "2327", "國巨", False, 200.0, 504.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(2, 1, date(2025, 6, 12), "BUY", "TW", "2327", "國巨", False, 200.0, 493.0, "TWD", 1.0, 0.0, 0.0),
    ]
    splits_map, _ = load_splits_and_ref_closes(
        MagicMock(), DummyProvider(), raw_txs, as_of_date=date(2025, 9, 1)
    )
    assert len(splits_map["2327"]) == 1
    assert list(splits_map["2327"].values())[0] == pytest.approx(4.0)

    norm_txs, _ = normalize_records_for_splits(
        raw_txs, [], splits_map, as_of_date=date(2025, 9, 1)
    )
    assert norm_txs[0].quantity == pytest.approx(800.0)
    assert norm_txs[0].price == pytest.approx(126.0)
    assert norm_txs[1].quantity == pytest.approx(800.0)
    assert norm_txs[1].price == pytest.approx(123.25)


def test_split_deduplicates_user_recorded_stock_dividend_and_capital_reduction():
    """
    If user already recorded a manual STOCK_DIVIDEND or CAPITAL_REDUCTION within ±30 days,
    Yahoo's matching split factor (1.0 < r < 1.5 or r < 1.0) must be skipped to prevent double-counting.
    """
    txs = [
        TxRecord(1, 1, date(2025, 1, 2), "BUY", "TW", "2884", "玉山金", False, 1000.0, 30.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(2, 1, date(2025, 1, 2), "BUY", "TW", "2603", "長榮", False, 1000.0, 100.0, "TWD", 1.0, 0.0, 0.0),
        TxRecord(3, 1, date(2025, 8, 10), "CAPITAL_REDUCTION", "TW", "2603", "長榮", False, 600.0, 10.0, "TWD", 1.0, 0.0, 0.0),
    ]
    divs = [
        DividendRecord(1, 1, date(2025, 8, 1), "STOCK", "TW", "2884", "玉山金", "TWD", 0.0, 0.0, 0.0, 1.0, 0.0, stock_shares=100.0),
    ]
    splits_map = {
        "2884": {date(2025, 8, 5): 1.10},   # overlaps manual STOCK_DIVIDEND -> must skip
        "2603": {date(2025, 8, 12): 0.40},  # overlaps manual CAPITAL_REDUCTION -> must skip
    }
    norm_txs, norm_divs = normalize_records_for_splits(
        txs, divs, splits_map, as_of_date=date(2025, 12, 1)
    )
    assert norm_txs[0].quantity == pytest.approx(1000.0)
    assert norm_txs[1].quantity == pytest.approx(1000.0)
    assert norm_divs[0].stock_shares == pytest.approx(100.0)

