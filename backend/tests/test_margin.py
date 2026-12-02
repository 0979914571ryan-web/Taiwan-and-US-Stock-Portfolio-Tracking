from datetime import date
import pytest

from app.services.accounting import AccountConfig, TxRecord, compute_accounting_state
from app.services.margin import (
    calculate_accrued_interest,
    calculate_buffer_to_call_pct,
    calculate_effective_leverage,
    calculate_maintenance_ratio,
    compute_leverage_risk,
    floor_pct,
)
from app.services.tw_calendar import calculate_margin_interest_days, tw_settlement_date


def test_daily_accrued_interest_formula():
    # 1,000,000 * 6.25% * 73 / 365 = 12,500
    interest = calculate_accrued_interest(1_000_000.0, 0.0625, date(2025, 1, 1), date(2025, 3, 15))
    assert interest == pytest.approx(12500.0)

    # Zero days -> 0
    assert calculate_accrued_interest(1_000_000.0, 0.0625, date(2025, 1, 1), date(2025, 1, 1)) == 0.0


def test_maintenance_ratio_buffer_and_leverage_formulas():
    # Effective collateral = 1,000,000, Loan = 600,000 -> Ratio = 166.6667%
    ratio = calculate_maintenance_ratio(1_000_000.0, 600_000.0)
    assert ratio == pytest.approx(166.6666667, rel=1e-5)

    # Buffer to 130%: 1 - (1.3 * 600,000 / 1,000,000) = 1 - 0.78 = 22%
    buf = calculate_buffer_to_call_pct(1_000_000.0, 600_000.0)
    assert buf == pytest.approx(22.0)

    # Leverage: MV 2,000,000 / Net Assets 1,000,000 = 2.0x
    assert calculate_effective_leverage(2_000_000.0, 1_000_000.0) == pytest.approx(2.0)


def test_full_margin_collateral_haircut_pledge_and_red_light_alert():
    acct = AccountConfig(
        id=1,
        name="元大主帳戶",
        account_type="TW_BROKER",
        currency="TWD",
        default_margin_rate=0.06,
        default_pledge_rate=0.025,
        maintenance_alert_threshold=150.0,
    )
    txs = [
        # Cash buy 2330: 1000 shares @ 1000 (will use as 70% collateral)
        TxRecord(1, 1, date(2025, 1, 1), "BUY", "TW", "2330", "台積電", False, 1000, 1000.0, "TWD", 1.0, 0.0, 0.0),
        # Cash buy 0050: 10000 shares @ 100 (will pledge for 600,000 loan)
        TxRecord(2, 1, date(2025, 1, 1), "BUY", "TW", "0050", "元大台灣50", True, 10000, 100.0, "TWD", 1.0, 0.0, 0.0),
        # Margin buy 2317: 10000 shares @ 200 -> 2,000,000 MV, loan 1,200,000 @ 6%
        TxRecord(3, 1, date(2025, 1, 1), "MARGIN_BUY", "TW", "2317", "鴻海", False, 10000, 200.0, "TWD", 1.0, 0.0, 0.0, margin_ratio=0.6, self_funded_amount=800000.0, loan_amount=1200000.0, interest_rate=0.06),
        # Collateralize 1000 shares of 2330 at 70% haircut
        TxRecord(4, 1, date(2025, 1, 1), "COLLATERAL_SET", "TW", "2330", "台積電", False, 1000, 0.0, "TWD", 1.0, 0.0, 0.0, collateral_haircut=0.70),
        # Pledge 10000 shares of 0050 for 600,000 @ 2.5%
        TxRecord(5, 1, date(2025, 1, 1), "PLEDGE_SET", "TW", "0050", "元大台灣50", True, 10000, 0.0, "TWD", 1.0, 0.0, 0.0, loan_amount=600000.0, interest_rate=0.025),
    ]
    state = compute_accounting_state({1: acct}, txs, [], strict=True)

    # Scenario A: 2025-01-01 (Wed, T+2=Jan 3 Fri) -> 2025-04-11 (Fri, T+2=Apr 15 Tue)
    # Effective margin collateral = 1,000,000 + 700,000 = 1,700,000 / 1,200,000 = 141.6667% -> floor 141.66% (< 150% ALERT!)
    # Pledge ratio = 850,000 / 600,000 = 141.6667% -> floor 141.66% (< 150% ALERT!)
    prices = {"2330": 1000.0, "0050": 85.0, "2317": 100.0}
    as_of = date(2025, 4, 11)  # 100 calendar days; TW margin T+2 = Apr 15 - Jan 3 = 102 days
    risk = compute_leverage_risk(state, {1: acct}, prices, usd_twd_rate=32.0, as_of_date=as_of)

    assert risk.margin_holdings_mv_twd == pytest.approx(1_000_000.0)
    assert risk.collateral_effective_mv_twd == pytest.approx(700_000.0)
    assert risk.margin_maintenance_ratio == pytest.approx(141.66, abs=0.001)
    assert risk.margin_buffer_to_130_pct == pytest.approx((1 - 1.3 * 1_200_000 / 1_700_000) * 100, abs=0.01)

    assert risk.pledge_collateral_mv_twd == pytest.approx(850_000.0)
    assert risk.pledge_maintenance_ratio == pytest.approx(141.66, abs=0.001)

    # Accrued interest:
    # TW Margin (T+2 to T+2 = 102 days, rounded to int): round(1,200,000 * 0.06 * 102 / 365) = 20,121
    # Pledge (calendar days = 100 days): 600,000 * 0.025 * 100 / 365 = 4,109.59
    assert risk.margin_accrued_interest_twd == pytest.approx(20121.0, abs=0.01)
    assert risk.pledge_accrued_interest_twd == pytest.approx(4109.59, abs=0.02)
    assert risk.total_liabilities_twd == pytest.approx(1_800_000.0 + 20121.0 + 4109.59, abs=0.05)

    # Red-light alerts triggered for both account and overall
    assert len(risk.alerts) >= 2
    assert any(a.metric == "MARGIN_RATIO" for a in risk.alerts)
    assert any(a.metric == "PLEDGE_RATIO" for a in risk.alerts)
    assert risk.accounts[0].is_alert is True


def test_tw_broker_t2_settlement_holiday_and_ratio_truncation():
    """
    Verify exact Taiwan brokerage margin interest (T+2 settlement skipping typhoon/holiday)
    and TWSE maintenance ratio truncation (無條件捨去至小數點後兩位).
    """
    tw_holidays = {date(2026, 7, 10)}  # Friday typhoon closure
    as_of = date(2026, 12, 1)  # Tuesday -> T+2 = 2026-12-03 (Thu)

    # 2026-07-08 (Wed) -> T+1=Jul 9 (Thu), skip Jul 10 (Fri holiday) -> T+2=Jul 13 (Mon)
    assert tw_settlement_date(date(2026, 7, 8), tw_holidays, date(2026, 11, 30)) == date(2026, 7, 13)
    assert calculate_margin_interest_days(date(2026, 7, 8), as_of, "TW", tw_holidays, date(2026, 11, 30)) == 143

    # Exact broker ground-truth verification (rate = 6.40%):
    assert calculate_accrued_interest(58_000.0, 0.064, date(2026, 7, 8), as_of, "TW", True, tw_holidays, date(2026, 11, 30)) == 1454.0
    assert calculate_accrued_interest(78_000.0, 0.064, date(2026, 7, 6), as_of, "TW", True, tw_holidays, date(2026, 11, 30)) == 2024.0
    int_6922 = (
        calculate_accrued_interest(103_000.0, 0.064, date(2026, 7, 16), as_of, "TW", True, tw_holidays, date(2026, 11, 30))
        + calculate_accrued_interest(114_000.0, 0.064, date(2026, 7, 22), as_of, "TW", True, tw_holidays, date(2026, 11, 30))
        + calculate_accrued_interest(123_000.0, 0.064, date(2026, 9, 3), as_of, "TW", True, tw_holidays, date(2026, 11, 30))
        + calculate_accrued_interest(114_000.0, 0.064, date(2026, 9, 10), as_of, "TW", True, tw_holidays, date(2026, 11, 30))
    )
    assert int_6922 == 8570.0

    # Maintenance ratio truncation: (928,200 + 387,000) / 590,000 * 100 = 222.915254% -> 222.91%
    raw_ratio = calculate_maintenance_ratio(928_200.0 + 387_000.0, 590_000.0)
    assert raw_ratio is not None
    assert floor_pct(raw_ratio, 2) == 222.91

