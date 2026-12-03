"""
Pure Accounting & FIFO Engine.

All calculations here are pure Python logic with zero database or HTTP dependencies:
- Account-aware TW/US brokerage fee and securities transaction tax calculation
- Strict FIFO lot management per (account_id, symbol, position_type)
- FX-inclusive TWD cost basis and realized/unrealized P&L for US stocks
- Margin buy, margin sell, and margin cash repayment (融資現償)
- Collateral locking/unlocking (現股抵繳) with customizable haircuts & oversell protection
- Stock pledge/release (股票質押/解質) tracking with loan balances & lock protection
- Cash dividends (with FX conversion) & stock dividends (zero-cost FIFO lots)
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal, ROUND_FLOOR, ROUND_HALF_UP
from typing import Dict, List, Optional, Set, Tuple

from app.services.tw_calendar import calculate_margin_interest_days


EPS = 1e-8


class AccountingError(ValueError):
    """Raised when a transaction violates accounting or lock constraints."""


@dataclass
class AccountConfig:
    id: int
    name: str
    account_type: str  # TW_BROKER / TW_SUB_BROKER / US_BROKER
    currency: str = "TWD"

    tw_fee_rate: float = 0.001425
    tw_fee_discount: float = 0.28
    tw_min_fee: float = 20.0
    tw_odd_lot_min_fee: float = 1.0
    tw_tax_rate: float = 0.003
    tw_etf_tax_rate: float = 0.001

    us_fee_rate: float = 0.0015
    us_min_fee: float = 15.0
    us_fee_free: bool = False
    us_dividend_tax_rate: float = 0.30

    default_margin_rate: float = 0.0625
    default_pledge_rate: float = 0.025
    maintenance_alert_threshold: float = 150.0


@dataclass
class TxRecord:
    id: int
    account_id: int
    trade_date: date
    tx_type: str
    market: str
    symbol: str
    name: str
    is_etf: bool
    quantity: float
    price: float
    currency: str
    fx_rate: float
    fee: float
    tax: float
    actual_twd_amount: Optional[float] = None
    margin_ratio: Optional[float] = None
    self_funded_amount: Optional[float] = None
    loan_amount: Optional[float] = None
    interest_rate: Optional[float] = None
    collateral_haircut: Optional[float] = None
    target_symbol: Optional[str] = None
    target_name: Optional[str] = None


@dataclass
class DividendRecord:
    id: int
    account_id: int
    pay_date: date
    dividend_type: str  # CASH / STOCK
    market: str
    symbol: str
    name: str
    currency: str
    gross_amount: float
    tax_amount: float
    net_amount: float
    fx_rate: float
    net_amount_twd: float
    stock_shares: float = 0.0


@dataclass
class PositionLot:
    lot_id: str
    account_id: int
    symbol: str
    market: str
    name: str
    position_type: str  # CASH / MARGIN
    source: str         # BUY / MARGIN_BUY / MARGIN_REPAY / STOCK_DIVIDEND
    trade_date: date
    initial_qty: float
    remaining_qty: float
    unit_price_orig: float
    currency: str
    fx_rate: float
    initial_cost_orig: float
    remaining_cost_orig: float
    initial_cost_twd: float
    remaining_cost_twd: float
    initial_loan_twd: float = 0.0
    remaining_loan_twd: float = 0.0
    interest_rate: float = 0.0
    is_etf: bool = False


@dataclass
class CollateralLock:
    lock_id: str
    account_id: int
    symbol: str
    trade_date: date
    remaining_qty: float
    haircut: float  # e.g. 0.70 for TW listed, 0.60 for TW OTC


@dataclass
class PledgeLot:
    pledge_id: str
    account_id: int
    symbol: str
    trade_date: date
    initial_qty: float
    remaining_qty: float
    initial_loan_twd: float
    remaining_loan_twd: float
    interest_rate: float


@dataclass
class RealizedEvent:
    event_date: date
    account_id: int
    symbol: str
    market: str
    position_type: str
    quantity: float
    proceeds_twd: float
    cost_twd: float
    realized_interest_twd: float
    gross_realized_pnl_twd: float
    realized_pnl_twd: float


@dataclass
class DividendEvent:
    event_date: date
    account_id: int
    symbol: str
    market: str
    dividend_type: str
    net_amount_twd: float
    stock_shares: float


@dataclass
class AccountingState:
    # key: (account_id, symbol, position_type)
    lots: Dict[Tuple[int, str, str], List[PositionLot]] = field(default_factory=dict)
    # key: (account_id, symbol)
    collateral_locks: Dict[Tuple[int, str], List[CollateralLock]] = field(default_factory=dict)
    # key: (account_id, symbol)
    pledge_lots: Dict[Tuple[int, str], List[PledgeLot]] = field(default_factory=dict)

    realized_events: List[RealizedEvent] = field(default_factory=list)
    dividend_events: List[DividendEvent] = field(default_factory=list)

    # Self-financing capital tracker for clean total return denominator
    net_contributed_twd: float = 0.0
    cash_pool_twd: float = 0.0

    # Metadata lookup: (account_id, symbol) -> (market, name, currency)
    symbol_meta: Dict[Tuple[int, str], Tuple[str, str, str]] = field(default_factory=dict)

    def get_cash_quantity(self, account_id: int, symbol: str) -> float:
        return sum(lot.remaining_qty for lot in self.lots.get((account_id, symbol, "CASH"), []))

    def get_collateral_locked_qty(self, account_id: int, symbol: str) -> float:
        return sum(lock.remaining_qty for lock in self.collateral_locks.get((account_id, symbol), []))

    def get_pledge_locked_qty(self, account_id: int, symbol: str) -> float:
        return sum(p.remaining_qty for p in self.pledge_lots.get((account_id, symbol), []))

    def get_available_cash_qty(self, account_id: int, symbol: str) -> float:
        total = self.get_cash_quantity(account_id, symbol)
        locked = self.get_collateral_locked_qty(account_id, symbol) + self.get_pledge_locked_qty(account_id, symbol)
        return max(0.0, total - locked)

    def get_weighted_collateral_haircut(self, account_id: int, symbol: str) -> float:
        locks = self.collateral_locks.get((account_id, symbol), [])
        total_qty = sum(l.remaining_qty for l in locks)
        if total_qty <= EPS:
            return 0.0
        return sum(l.remaining_qty * l.haircut for l in locks) / total_qty

    @property
    def total_realized_pnl_twd(self) -> float:
        return sum(e.realized_pnl_twd for e in self.realized_events)

    @property
    def total_cash_dividends_twd(self) -> float:
        return sum(e.net_amount_twd for e in self.dividend_events if e.dividend_type == "CASH")


def normalize_symbol(symbol: str) -> str:
    return symbol.strip().upper()


def floor_twd(val: float) -> float:
    """Floor a TWD amount to an integer (無條件捨去小數點) safely using Decimal arithmetic."""
    return float(Decimal(str(val)).to_integral_value(rounding=ROUND_FLOOR))


def calculate_fee_and_tax(
    account: AccountConfig,
    tx_type: str,
    market: str,
    quantity: float,
    price: float,
    is_etf: bool = False,
) -> Tuple[float, float]:
    """
    Calculate brokerage fee & securities transaction tax in native currency
    based on the selected broker's AccountConfig rules.
    """
    if tx_type not in ("BUY", "SELL", "MARGIN_BUY", "MARGIN_SELL"):
        return 0.0, 0.0

    d_qty = Decimal(str(quantity))
    d_price = Decimal(str(price))
    d_notional = max(Decimal("0"), d_qty * d_price)
    if d_notional <= Decimal("1e-8"):
        return 0.0, 0.0

    mkt = market.upper()
    if mkt == "TW":
        d_raw_fee = d_notional * Decimal(str(account.tw_fee_rate)) * Decimal(str(account.tw_fee_discount))
        d_floor_fee = d_raw_fee.to_integral_value(rounding=ROUND_FLOOR)
        is_odd_lot = Decimal("0") < d_qty < Decimal("1000")
        d_min_fee = Decimal(str(account.tw_odd_lot_min_fee if is_odd_lot else account.tw_min_fee))
        fee = float(max(d_min_fee, d_floor_fee))
        if tx_type in ("SELL", "MARGIN_SELL"):
            # Statutory Taiwan securities transaction tax: 0.1% for ETF, 0.3% for regular stocks
            d_tax_rate = Decimal("0.001") if is_etf else Decimal("0.003")
            tax = float((d_notional * d_tax_rate).to_integral_value(rounding=ROUND_FLOOR))
        else:
            tax = 0.0
        return fee, tax

    # US market
    if account.us_fee_free:
        fee = 0.0
    else:
        d_us_fee = max(Decimal(str(account.us_min_fee)), d_notional * Decimal(str(account.us_fee_rate)))
        fee = float(d_us_fee.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
    return fee, 0.0


def _deploy_capital(state: AccountingState, amount_twd: float) -> None:
    if amount_twd <= 0:
        return
    if state.cash_pool_twd >= amount_twd:
        state.cash_pool_twd -= amount_twd
    else:
        shortfall = amount_twd - state.cash_pool_twd
        state.cash_pool_twd = 0.0
        state.net_contributed_twd += shortfall


def _return_capital(state: AccountingState, amount_twd: float) -> None:
    if amount_twd > 0:
        state.cash_pool_twd += amount_twd


def _tx_priority(tx_type: str) -> int:
    order = {
        "BUY": 0,
        "MARGIN_BUY": 0,
        "CAPITAL_REDUCTION": 1,
        "MERGER_SWAP": 1,
        "MARGIN_REPAY": 1,
        "COLLATERAL_RELEASE": 2,
        "PLEDGE_RELEASE": 2,
        "COLLATERAL_SET": 3,
        "PLEDGE_SET": 3,
        "SELL": 4,
        "MARGIN_SELL": 4,
    }
    return order.get(tx_type, 5)


def apply_transaction(
    state: AccountingState,
    tx: TxRecord,
    account: Optional[AccountConfig] = None,
    strict: bool = True,
    cost_basis_method: str = "FIFO",
    include_accrued_interest: bool = True,
    tw_non_trading_dates: Optional[Set[date]] = None,
    max_known_calendar_date: Optional[date] = None,
) -> float:
    """
    Apply a single Transaction event onto AccountingState using FIFO or AVG cost basis.
    Returns exact signed external cash flow in TWD (+ = investor cash IN, - = investor cash OUT)
    for rigorous daily Time-Weighted Return (TWR) NAV calculation.
    """
    method = (cost_basis_method or "FIFO").upper()
    symbol = normalize_symbol(tx.symbol)
    acct_id = tx.account_id
    state.symbol_meta[(acct_id, symbol)] = (tx.market.upper(), tx.name or symbol, tx.currency.upper())
    fx = tx.fx_rate if tx.fx_rate and tx.fx_rate > 0 else 1.0

    if tx.tx_type == "BUY":
        total_cost_orig = tx.quantity * tx.price + tx.fee + tx.tax
        total_cost_twd = tx.actual_twd_amount if (tx.actual_twd_amount is not None and tx.actual_twd_amount > 0) else total_cost_orig * fx
        lot = PositionLot(
            lot_id=f"tx-{tx.id}",
            account_id=acct_id,
            symbol=symbol,
            market=tx.market.upper(),
            name=tx.name or symbol,
            position_type="CASH",
            source="BUY",
            trade_date=tx.trade_date,
            initial_qty=tx.quantity,
            remaining_qty=tx.quantity,
            unit_price_orig=tx.price,
            currency=tx.currency.upper(),
            fx_rate=fx,
            initial_cost_orig=total_cost_orig,
            remaining_cost_orig=total_cost_orig,
            initial_cost_twd=total_cost_twd,
            remaining_cost_twd=total_cost_twd,
            is_etf=bool(tx.is_etf),
        )
        state.lots.setdefault((acct_id, symbol, "CASH"), []).append(lot)
        _deploy_capital(state, total_cost_twd)
        return total_cost_twd

    elif tx.tx_type == "MARGIN_BUY":
        gross_twd = tx.quantity * tx.price * fx
        total_cost_orig = tx.quantity * tx.price + tx.fee + tx.tax
        total_cost_twd = tx.actual_twd_amount if (tx.actual_twd_amount is not None and tx.actual_twd_amount > 0) else total_cost_orig * fx

        ratio = tx.margin_ratio if tx.margin_ratio is not None else 0.6
        if tx.loan_amount is not None and tx.loan_amount >= 0:
            loan_twd = float(tx.loan_amount)
        else:
            # Taiwan standard margin loan rounds down to nearest thousand TWD using exact Decimal arithmetic
            d_raw_loan = Decimal(str(tx.quantity)) * Decimal(str(tx.price)) * Decimal(str(fx)) * Decimal(str(ratio))
            if tx.market.upper() == "TW" and d_raw_loan >= Decimal("1000"):
                loan_twd = float((d_raw_loan / Decimal("1000")).to_integral_value(rounding=ROUND_FLOOR) * Decimal("1000"))
            else:
                loan_twd = float(d_raw_loan)

        if tx.self_funded_amount is not None and tx.self_funded_amount >= 0:
            self_funded = float(tx.self_funded_amount)
        else:
            self_funded = max(0.0, total_cost_twd - loan_twd)

        rate = tx.interest_rate if tx.interest_rate is not None else (account.default_margin_rate if account else 0.0625)

        lot = PositionLot(
            lot_id=f"tx-{tx.id}",
            account_id=acct_id,
            symbol=symbol,
            market=tx.market.upper(),
            name=tx.name or symbol,
            position_type="MARGIN",
            source="MARGIN_BUY",
            trade_date=tx.trade_date,
            initial_qty=tx.quantity,
            remaining_qty=tx.quantity,
            unit_price_orig=tx.price,
            currency=tx.currency.upper(),
            fx_rate=fx,
            initial_cost_orig=total_cost_orig,
            remaining_cost_orig=total_cost_orig,
            initial_cost_twd=total_cost_twd,
            remaining_cost_twd=total_cost_twd,
            initial_loan_twd=loan_twd,
            remaining_loan_twd=loan_twd,
            interest_rate=rate,
            is_etf=bool(tx.is_etf),
        )
        state.lots.setdefault((acct_id, symbol, "MARGIN"), []).append(lot)
        _deploy_capital(state, self_funded)
        return total_cost_twd - loan_twd

    elif tx.tx_type == "SELL":
        available = state.get_available_cash_qty(acct_id, symbol)
        if strict and tx.quantity > available + EPS:
            total_cash = state.get_cash_quantity(acct_id, symbol)
            locked = state.get_collateral_locked_qty(acct_id, symbol) + state.get_pledge_locked_qty(acct_id, symbol)
            if total_cash >= tx.quantity - EPS and locked > EPS:
                raise AccountingError(
                    f"{symbol} 現股可用股數不足（總現股 {total_cash:g}、抵繳/質押鎖定 {locked:g}、可用 {available:g}，欲賣出 {tx.quantity:g}），請先解除抵繳或解質。"
                )
            raise AccountingError(
                f"{symbol} 現股庫存不足（可用 {available:g}，欲賣出 {tx.quantity:g}）。"
            )

        key = (acct_id, symbol, "CASH")
        lots = state.lots.get(key, [])
        qty_to_sell = tx.quantity
        consumed_cost_twd = 0.0

        if method == "AVG":
            total_avail_qty = sum(l.remaining_qty for l in lots if l.remaining_qty > EPS)
            if total_avail_qty > EPS:
                prop = min(1.0, qty_to_sell / total_avail_qty)
                for lot in lots:
                    if lot.remaining_qty <= EPS:
                        continue
                    take = lot.remaining_qty * prop
                    take_cost_twd = lot.remaining_cost_twd * prop
                    take_cost_orig = lot.remaining_cost_orig * prop
                    lot.remaining_qty -= take
                    lot.remaining_cost_twd -= take_cost_twd
                    lot.remaining_cost_orig -= take_cost_orig
                    consumed_cost_twd += take_cost_twd
        else:
            for lot in lots:
                if qty_to_sell <= EPS:
                    break
                if lot.remaining_qty <= EPS:
                    continue
                take = min(lot.remaining_qty, qty_to_sell)
                ratio = take / lot.remaining_qty
                take_cost_twd = lot.remaining_cost_twd * ratio
                take_cost_orig = lot.remaining_cost_orig * ratio

                lot.remaining_qty -= take
                lot.remaining_cost_twd -= take_cost_twd
                lot.remaining_cost_orig -= take_cost_orig
                consumed_cost_twd += take_cost_twd
                qty_to_sell -= take

        state.lots[key] = [l for l in lots if l.remaining_qty > EPS]

        net_proceeds_orig = max(0.0, tx.quantity * tx.price - tx.fee - tx.tax)
        proceeds_twd = tx.actual_twd_amount if (tx.actual_twd_amount is not None and tx.actual_twd_amount > 0) else net_proceeds_orig * fx
        realized_pnl = proceeds_twd - consumed_cost_twd

        state.realized_events.append(
            RealizedEvent(
                event_date=tx.trade_date,
                account_id=acct_id,
                symbol=symbol,
                market=tx.market.upper(),
                position_type="CASH",
                quantity=tx.quantity,
                proceeds_twd=proceeds_twd,
                cost_twd=consumed_cost_twd,
                realized_interest_twd=0.0,
                gross_realized_pnl_twd=realized_pnl,
                realized_pnl_twd=realized_pnl,
            )
        )
        _return_capital(state, proceeds_twd)
        return -proceeds_twd

    elif tx.tx_type == "MARGIN_SELL":
        key = (acct_id, symbol, "MARGIN")
        lots = state.lots.get(key, [])
        total_margin = sum(l.remaining_qty for l in lots)
        if strict and tx.quantity > total_margin + EPS:
            raise AccountingError(
                f"{symbol} 融資庫存不足（持有 {total_margin:g}，欲融資賣出 {tx.quantity:g}）。"
            )

        qty_to_sell = tx.quantity
        consumed_cost_twd = 0.0
        repaid_loan_twd = 0.0
        realized_interest_twd = 0.0

        if method == "AVG":
            if total_margin > EPS:
                prop = min(1.0, qty_to_sell / total_margin)
                for lot in lots:
                    if lot.remaining_qty <= EPS:
                        continue
                    take = lot.remaining_qty * prop
                    take_cost_twd = lot.remaining_cost_twd * prop
                    take_cost_orig = lot.remaining_cost_orig * prop
                    take_loan_twd = lot.remaining_loan_twd * prop

                    days = calculate_margin_interest_days(
                        lot.trade_date,
                        tx.trade_date,
                        market=lot.market,
                        tw_non_trading_dates=tw_non_trading_dates,
                        max_known_calendar_date=max_known_calendar_date,
                    )
                    raw_lot_int = take_loan_twd * lot.interest_rate * days / 365.0
                    lot_interest = (
                        (float(round(raw_lot_int)) if lot.market.upper() == "TW" else raw_lot_int)
                        if include_accrued_interest
                        else 0.0
                    )

                    lot.remaining_qty -= take
                    lot.remaining_cost_twd -= take_cost_twd
                    lot.remaining_cost_orig -= take_cost_orig
                    lot.remaining_loan_twd -= take_loan_twd

                    consumed_cost_twd += take_cost_twd
                    repaid_loan_twd += take_loan_twd
                    realized_interest_twd += lot_interest
        else:
            for lot in lots:
                if qty_to_sell <= EPS:
                    break
                if lot.remaining_qty <= EPS:
                    continue
                take = min(lot.remaining_qty, qty_to_sell)
                ratio = take / lot.remaining_qty
                take_cost_twd = lot.remaining_cost_twd * ratio
                take_cost_orig = lot.remaining_cost_orig * ratio
                take_loan_twd = lot.remaining_loan_twd * ratio

                days = calculate_margin_interest_days(
                    lot.trade_date,
                    tx.trade_date,
                    market=lot.market,
                    tw_non_trading_dates=tw_non_trading_dates,
                    max_known_calendar_date=max_known_calendar_date,
                )
                raw_lot_int = take_loan_twd * lot.interest_rate * days / 365.0
                lot_interest = (
                    (float(round(raw_lot_int)) if lot.market.upper() == "TW" else raw_lot_int)
                    if include_accrued_interest
                    else 0.0
                )

                lot.remaining_qty -= take
                lot.remaining_cost_twd -= take_cost_twd
                lot.remaining_cost_orig -= take_cost_orig
                lot.remaining_loan_twd -= take_loan_twd

                consumed_cost_twd += take_cost_twd
                repaid_loan_twd += take_loan_twd
                realized_interest_twd += lot_interest
                qty_to_sell -= take

        state.lots[key] = [l for l in lots if l.remaining_qty > EPS]

        net_proceeds_orig = max(0.0, tx.quantity * tx.price - tx.fee - tx.tax)
        proceeds_twd = tx.actual_twd_amount if (tx.actual_twd_amount is not None and tx.actual_twd_amount > 0) else net_proceeds_orig * fx
        gross_pnl = proceeds_twd - consumed_cost_twd
        net_pnl = gross_pnl - realized_interest_twd

        state.realized_events.append(
            RealizedEvent(
                event_date=tx.trade_date,
                account_id=acct_id,
                symbol=symbol,
                market=tx.market.upper(),
                position_type="MARGIN",
                quantity=tx.quantity,
                proceeds_twd=proceeds_twd,
                cost_twd=consumed_cost_twd,
                realized_interest_twd=realized_interest_twd,
                gross_realized_pnl_twd=gross_pnl,
                realized_pnl_twd=net_pnl,
            )
        )
        # Cash returned to investor after repaying financing loan & interest
        net_cash_back = max(0.0, proceeds_twd - repaid_loan_twd - realized_interest_twd)
        _return_capital(state, net_cash_back)
        return -(proceeds_twd - repaid_loan_twd - realized_interest_twd)

    elif tx.tx_type == "MARGIN_REPAY":
        # 融資現償：清償融資借款並將對應股數轉為現股批次（保留原始成本與日期以維持 FIFO 準確性）
        key = (acct_id, symbol, "MARGIN")
        lots = state.lots.get(key, [])
        total_margin = sum(l.remaining_qty for l in lots)
        if strict and tx.quantity > total_margin + EPS:
            raise AccountingError(
                f"{symbol} 融資庫存不足，無法現償（持有 {total_margin:g}，欲現償 {tx.quantity:g}）。"
            )

        qty_to_repay = tx.quantity
        total_repaid_loan = 0.0
        total_interest = 0.0
        new_cash_lots: List[PositionLot] = []

        if method == "AVG":
            if total_margin > EPS:
                prop = min(1.0, qty_to_repay / total_margin)
                for lot in lots:
                    if lot.remaining_qty <= EPS:
                        continue
                    take = lot.remaining_qty * prop
                    take_cost_twd = lot.remaining_cost_twd * prop
                    take_cost_orig = lot.remaining_cost_orig * prop
                    take_loan_twd = lot.remaining_loan_twd * prop
                    days = calculate_margin_interest_days(
                        lot.trade_date,
                        tx.trade_date,
                        market=lot.market,
                        tw_non_trading_dates=tw_non_trading_dates,
                        max_known_calendar_date=max_known_calendar_date,
                    )
                    raw_lot_int = take_loan_twd * lot.interest_rate * days / 365.0
                    lot_interest = (
                        (float(round(raw_lot_int)) if lot.market.upper() == "TW" else raw_lot_int)
                        if include_accrued_interest
                        else 0.0
                    )

                    lot.remaining_qty -= take
                    lot.remaining_cost_twd -= take_cost_twd
                    lot.remaining_cost_orig -= take_cost_orig
                    lot.remaining_loan_twd -= take_loan_twd

                    total_repaid_loan += take_loan_twd
                    total_interest += lot_interest

                    new_cash_lots.append(
                        PositionLot(
                            lot_id=f"repay-{tx.id}-{lot.lot_id}",
                            account_id=acct_id,
                            symbol=symbol,
                            market=lot.market,
                            name=lot.name,
                            position_type="CASH",
                            source="MARGIN_REPAY",
                            trade_date=lot.trade_date,
                            initial_qty=take,
                            remaining_qty=take,
                            unit_price_orig=lot.unit_price_orig,
                            currency=lot.currency,
                            fx_rate=lot.fx_rate,
                            initial_cost_orig=take_cost_orig,
                            remaining_cost_orig=take_cost_orig,
                            initial_cost_twd=take_cost_twd,
                            remaining_cost_twd=take_cost_twd,
                            is_etf=lot.is_etf,
                        )
                    )
        else:
            for lot in lots:
                if qty_to_repay <= EPS:
                    break
                if lot.remaining_qty <= EPS:
                    continue
                take = min(lot.remaining_qty, qty_to_repay)
                ratio = take / lot.remaining_qty
                take_cost_twd = lot.remaining_cost_twd * ratio
                take_cost_orig = lot.remaining_cost_orig * ratio
                take_loan_twd = lot.remaining_loan_twd * ratio
                days = calculate_margin_interest_days(
                    lot.trade_date,
                    tx.trade_date,
                    market=lot.market,
                    tw_non_trading_dates=tw_non_trading_dates,
                    max_known_calendar_date=max_known_calendar_date,
                )
                raw_lot_int = take_loan_twd * lot.interest_rate * days / 365.0
                lot_interest = (
                    (float(round(raw_lot_int)) if lot.market.upper() == "TW" else raw_lot_int)
                    if include_accrued_interest
                    else 0.0
                )

                lot.remaining_qty -= take
                lot.remaining_cost_twd -= take_cost_twd
                lot.remaining_cost_orig -= take_cost_orig
                lot.remaining_loan_twd -= take_loan_twd

                total_repaid_loan += take_loan_twd
                total_interest += lot_interest
                qty_to_repay -= take

                new_cash_lots.append(
                    PositionLot(
                        lot_id=f"repay-{tx.id}-{lot.lot_id}",
                        account_id=acct_id,
                        symbol=symbol,
                        market=lot.market,
                        name=lot.name,
                        position_type="CASH",
                        source="MARGIN_REPAY",
                        trade_date=lot.trade_date,
                        initial_qty=take,
                        remaining_qty=take,
                        unit_price_orig=lot.unit_price_orig,
                        currency=lot.currency,
                        fx_rate=lot.fx_rate,
                        initial_cost_orig=take_cost_orig,
                        remaining_cost_orig=take_cost_orig,
                        initial_cost_twd=take_cost_twd,
                        remaining_cost_twd=take_cost_twd,
                        is_etf=lot.is_etf,
                    )
                )

        state.lots[key] = [l for l in lots if l.remaining_qty > EPS]
        cash_key = (acct_id, symbol, "CASH")
        cash_lots = state.lots.setdefault(cash_key, [])
        cash_lots.extend(new_cash_lots)
        cash_lots.sort(key=lambda l: (l.trade_date, l.lot_id))

        # Cash outflow to repay loan + accrued interest
        repay_cash = tx.loan_amount if (tx.loan_amount is not None and tx.loan_amount > 0) else total_repaid_loan
        _deploy_capital(state, repay_cash + total_interest)
        if total_interest > EPS:
            # Record settled financing interest as a realized interest cost event
            state.realized_events.append(
                RealizedEvent(
                    event_date=tx.trade_date,
                    account_id=acct_id,
                    symbol=symbol,
                    market=tx.market.upper(),
                    position_type="MARGIN",
                    quantity=0.0,
                    proceeds_twd=0.0,
                    cost_twd=0.0,
                    realized_interest_twd=total_interest,
                    gross_realized_pnl_twd=0.0,
                    realized_pnl_twd=-total_interest,
                )
            )
        return total_repaid_loan + total_interest

    elif tx.tx_type == "COLLATERAL_SET":
        available = state.get_available_cash_qty(acct_id, symbol)
        if strict and tx.quantity > available + EPS:
            raise AccountingError(
                f"{symbol} 可供抵繳之現股不足（可用 {available:g}，欲抵繳 {tx.quantity:g}）。"
            )
        haircut = tx.collateral_haircut if tx.collateral_haircut is not None else 0.70
        state.collateral_locks.setdefault((acct_id, symbol), []).append(
            CollateralLock(
                lock_id=f"col-{tx.id}",
                account_id=acct_id,
                symbol=symbol,
                trade_date=tx.trade_date,
                remaining_qty=tx.quantity,
                haircut=haircut,
            )
        )

    elif tx.tx_type == "COLLATERAL_RELEASE":
        locked = state.get_collateral_locked_qty(acct_id, symbol)
        if strict and tx.quantity > locked + EPS:
            raise AccountingError(
                f"{symbol} 抵繳鎖定股數不足（已抵繳 {locked:g}，欲解除 {tx.quantity:g}）。"
            )
        key = (acct_id, symbol)
        locks = state.collateral_locks.get(key, [])
        qty_to_release = tx.quantity
        for lock in locks:
            if qty_to_release <= EPS:
                break
            take = min(lock.remaining_qty, qty_to_release)
            lock.remaining_qty -= take
            qty_to_release -= take
        state.collateral_locks[key] = [l for l in locks if l.remaining_qty > EPS]

    elif tx.tx_type == "PLEDGE_SET":
        available = state.get_available_cash_qty(acct_id, symbol)
        if strict and tx.quantity > available + EPS:
            raise AccountingError(
                f"{symbol} 可供質押之現股不足（可用 {available:g}，欲質押 {tx.quantity:g}）。"
            )
        loan_twd = float(tx.loan_amount or 0.0)
        rate = tx.interest_rate if tx.interest_rate is not None else (account.default_pledge_rate if account else 0.025)
        state.pledge_lots.setdefault((acct_id, symbol), []).append(
            PledgeLot(
                pledge_id=f"plg-{tx.id}",
                account_id=acct_id,
                symbol=symbol,
                trade_date=tx.trade_date,
                initial_qty=tx.quantity,
                remaining_qty=tx.quantity,
                initial_loan_twd=loan_twd,
                remaining_loan_twd=loan_twd,
                interest_rate=rate,
            )
        )
        return -loan_twd

    elif tx.tx_type == "PLEDGE_RELEASE":
        locked = state.get_pledge_locked_qty(acct_id, symbol)
        if strict and tx.quantity > locked + EPS:
            raise AccountingError(
                f"{symbol} 質押鎖定股數不足（已質押 {locked:g}，欲解質 {tx.quantity:g}）。"
            )
        key = (acct_id, symbol)
        pledges = state.pledge_lots.get(key, [])
        qty_to_release = tx.quantity
        explicit_repay = tx.loan_amount if (tx.loan_amount is not None and tx.loan_amount > 0) else None
        remaining_explicit = explicit_repay
        total_repaid_pledge_loan = 0.0
        settled_interest = 0.0

        for p in pledges:
            if qty_to_release <= EPS and (remaining_explicit is None or remaining_explicit <= EPS):
                break
            take_qty = min(p.remaining_qty, qty_to_release) if qty_to_release > EPS else 0.0
            ratio = take_qty / p.remaining_qty if p.remaining_qty > EPS else 0.0
            if remaining_explicit is not None:
                take_loan = min(p.remaining_loan_twd, remaining_explicit)
                remaining_explicit -= take_loan
            else:
                take_loan = p.remaining_loan_twd * ratio

            days = max(0, (tx.trade_date - p.trade_date).days)
            if include_accrued_interest and take_loan > EPS:
                settled_interest += take_loan * p.interest_rate * days / 365.0

            p.remaining_qty -= take_qty
            p.remaining_loan_twd -= take_loan
            total_repaid_pledge_loan += take_loan
            qty_to_release -= take_qty

        rem_pledges = [p for p in pledges if p.remaining_qty > EPS or p.remaining_loan_twd > EPS]
        total_rem_qty = sum(p.remaining_qty for p in rem_pledges)
        total_rem_loan = sum(p.remaining_loan_twd for p in rem_pledges)
        if strict and total_rem_qty <= EPS and total_rem_loan > EPS:
            raise AccountingError(
                f"{symbol} 質押擔保股數已全數解質，但仍有未清償質押借款 NT$ {total_rem_loan:,.0f}，請同時填寫清償金額或先還款。"
            )

        state.pledge_lots[key] = rem_pledges
        if settled_interest > EPS:
            state.realized_events.append(
                RealizedEvent(
                    event_date=tx.trade_date,
                    account_id=acct_id,
                    symbol=symbol,
                    market=tx.market.upper(),
                    position_type="CASH",
                    quantity=0.0,
                    proceeds_twd=0.0,
                    cost_twd=0.0,
                    realized_interest_twd=settled_interest,
                    gross_realized_pnl_twd=0.0,
                    realized_pnl_twd=-settled_interest,
                )
            )
        return total_repaid_pledge_loan + settled_interest

    elif tx.tx_type == "CAPITAL_REDUCTION":
        # 現金減資（或彌補虧損減資）：
        # - tx.quantity = 減資減少之股數（剩餘股數 = 原持股 - 減少股數）
        # - tx.price = 每減少 1 股退還金額（台灣面額 10 元現金減資即為 10；彌補虧損減資為 0）
        # - 保留原始持有日期與批次順序，不產生假性已實現損益，免稅退還本金直接扣減剩餘成本
        cash_lots = state.lots.get((acct_id, symbol, "CASH"), [])
        margin_lots = state.lots.get((acct_id, symbol, "MARGIN"), [])
        all_lots = [l for l in (cash_lots + margin_lots) if l.remaining_qty > EPS]
        total_qty = sum(l.remaining_qty for l in all_lots)

        if total_qty <= EPS:
            if strict:
                raise AccountingError(f"{symbol} 目前無持股，無法執行現金減資。")
            return 0.0
        if tx.quantity >= total_qty - EPS:
            if strict:
                raise AccountingError(
                    f"{symbol} 減資減少股數 ({tx.quantity:g}) 須小於目前總持股 ({total_qty:g})。"
                )
            return 0.0

        retain_ratio = (total_qty - tx.quantity) / total_qty
        refund_orig = max(0.0, tx.quantity * tx.price)
        refund_twd = (
            tx.actual_twd_amount
            if (tx.actual_twd_amount is not None and tx.actual_twd_amount > 0)
            else refund_orig * fx
        )

        total_cost_orig_all = sum(l.remaining_cost_orig for l in all_lots)
        total_cost_twd_all = sum(l.remaining_cost_twd for l in all_lots)
        total_gross_orig_all = sum(l.remaining_qty * l.unit_price_orig for l in all_lots)
        for lot in all_lots:
            # Allocate tax-free capital return proportionally by cost basis so zero-cost
            # stock-dividend lots do not absorb and discard part of the refund.
            w_orig = (lot.remaining_cost_orig / total_cost_orig_all) if total_cost_orig_all > EPS else (lot.remaining_qty / total_qty)
            w_twd = (lot.remaining_cost_twd / total_cost_twd_all) if total_cost_twd_all > EPS else (lot.remaining_qty / total_qty)
            w_gross = ((lot.remaining_qty * lot.unit_price_orig) / total_gross_orig_all) if total_gross_orig_all > EPS else (lot.remaining_qty / total_qty)
            old_gross_orig = lot.remaining_qty * lot.unit_price_orig
            lot.remaining_qty = lot.remaining_qty * retain_ratio
            lot.remaining_cost_orig = max(0.0, lot.remaining_cost_orig - refund_orig * w_orig)
            lot.remaining_cost_twd = max(0.0, lot.remaining_cost_twd - refund_twd * w_twd)
            if lot.remaining_qty > EPS:
                lot.unit_price_orig = max(0.0, old_gross_orig - refund_orig * w_gross) / lot.remaining_qty

        # Proportionally scale collateral & pledge locked shares so locks stay consistent
        for lock in state.collateral_locks.get((acct_id, symbol), []):
            lock.remaining_qty = lock.remaining_qty * retain_ratio
        for p in state.pledge_lots.get((acct_id, symbol), []):
            p.remaining_qty = p.remaining_qty * retain_ratio

        _return_capital(state, refund_twd)
        return -refund_twd

    elif tx.tx_type == "MERGER_SWAP":
        # 併購換股／更名換代號：
        # - tx.symbol = 原股票代號，tx.target_symbol = 新股票代號
        # - tx.quantity = 換入後新股總股數（1:1 更名換代號即等於原持股股數）
        # - tx.price = 另收現金對價總額（原幣，無則為 0）
        # - 完整保留原始買進日期、成本基礎、融資借款與利率，無縫移轉至新代號
        new_sym = normalize_symbol(tx.target_symbol or "")
        if not new_sym or new_sym == symbol:
            if strict:
                raise AccountingError("併購換股／更名換代號需填寫與原代號不同的目標股票代號。")
            return 0.0

        cash_lots = state.lots.get((acct_id, symbol, "CASH"), [])
        margin_lots = state.lots.get((acct_id, symbol, "MARGIN"), [])
        all_lots = [l for l in (cash_lots + margin_lots) if l.remaining_qty > EPS]
        total_qty = sum(l.remaining_qty for l in all_lots)

        if total_qty <= EPS:
            if strict:
                raise AccountingError(f"{symbol} 目前無持股，無法執行併購換股／更名換代號。")
            return 0.0

        swap_ratio = tx.quantity / total_qty if tx.quantity > EPS else 1.0
        cash_boot_orig = max(0.0, tx.price)
        cash_boot_twd = (
            tx.actual_twd_amount
            if (tx.actual_twd_amount is not None and tx.actual_twd_amount > 0)
            else cash_boot_orig * fx
        )

        clean_new = new_sym.replace(".TWO", "").replace(".TW", "")
        is_tw_new = (
            (len(clean_new) >= 4 and len(clean_new) <= 6 and clean_new[:4].isdigit())
            or new_sym.endswith(".TW")
            or new_sym.endswith(".TWO")
        )
        new_market = "TW" if is_tw_new else "US"
        new_currency = "TWD" if new_market == "TW" else "USD"
        new_is_etf = bool(tx.is_etf) or (new_market == "TW" and clean_new.startswith("00"))
        new_name = (tx.target_name or "").strip() or new_sym
        state.symbol_meta[(acct_id, new_sym)] = (new_market, new_name, new_currency)

        total_cost_orig_all = sum(l.remaining_cost_orig for l in all_lots)
        total_cost_twd_all = sum(l.remaining_cost_twd for l in all_lots)
        total_gross_orig_all = sum(l.remaining_qty * l.unit_price_orig for l in all_lots)

        for pos_type in ("CASH", "MARGIN"):
            old_key = (acct_id, symbol, pos_type)
            old_lots = [l for l in state.lots.pop(old_key, []) if l.remaining_qty > EPS]
            if not old_lots:
                continue
            dest_key = (acct_id, new_sym, pos_type)
            dest_lots = state.lots.setdefault(dest_key, [])
            for lot in old_lots:
                w_orig = (lot.remaining_cost_orig / total_cost_orig_all) if total_cost_orig_all > EPS else (lot.remaining_qty / total_qty)
                w_twd = (lot.remaining_cost_twd / total_cost_twd_all) if total_cost_twd_all > EPS else (lot.remaining_qty / total_qty)
                w_gross = ((lot.remaining_qty * lot.unit_price_orig) / total_gross_orig_all) if total_gross_orig_all > EPS else (lot.remaining_qty / total_qty)
                old_gross_orig = lot.remaining_qty * lot.unit_price_orig
                lot.symbol = new_sym
                lot.name = new_name
                lot.market = new_market
                lot.currency = new_currency
                lot.is_etf = new_is_etf
                lot.remaining_qty = lot.remaining_qty * swap_ratio
                lot.remaining_cost_orig = max(0.0, lot.remaining_cost_orig - cash_boot_orig * w_orig)
                lot.remaining_cost_twd = max(0.0, lot.remaining_cost_twd - cash_boot_twd * w_twd)
                if lot.remaining_qty > EPS:
                    lot.unit_price_orig = max(0.0, old_gross_orig - cash_boot_orig * w_gross) / lot.remaining_qty
                dest_lots.append(lot)
            dest_lots.sort(key=lambda l: (l.trade_date, l.lot_id))

        # Migrate collateral locks & pledge lots seamlessly to the new symbol
        old_locks = state.collateral_locks.pop((acct_id, symbol), [])
        if old_locks:
            dest_locks = state.collateral_locks.setdefault((acct_id, new_sym), [])
            for lock in old_locks:
                lock.symbol = new_sym
                lock.remaining_qty = lock.remaining_qty * swap_ratio
                dest_locks.append(lock)

        old_pledges = state.pledge_lots.pop((acct_id, symbol), [])
        if old_pledges:
            dest_pledges = state.pledge_lots.setdefault((acct_id, new_sym), [])
            for p in old_pledges:
                p.symbol = new_sym
                p.remaining_qty = p.remaining_qty * swap_ratio
                dest_pledges.append(p)

        _return_capital(state, cash_boot_twd)
        return -cash_boot_twd

    return 0.0


def apply_dividend(state: AccountingState, div: DividendRecord) -> None:
    """Apply a cash or stock dividend onto AccountingState."""
    symbol = normalize_symbol(div.symbol)
    acct_id = div.account_id
    state.symbol_meta.setdefault((acct_id, symbol), (div.market.upper(), div.name or symbol, div.currency.upper()))

    if div.dividend_type == "STOCK" and div.stock_shares > EPS:
        existing_etf = any(l.is_etf for l in state.lots.get((acct_id, symbol, "CASH"), []))
        inferred_etf = existing_etf or (
            div.market.upper() == "TW" and symbol.replace(".TWO", "").replace(".TW", "").startswith("00")
        )
        lot = PositionLot(
            lot_id=f"div-{div.id}",
            account_id=acct_id,
            symbol=symbol,
            market=div.market.upper(),
            name=div.name or symbol,
            position_type="CASH",
            source="STOCK_DIVIDEND",
            trade_date=div.pay_date,
            initial_qty=div.stock_shares,
            remaining_qty=div.stock_shares,
            unit_price_orig=0.0,
            currency=div.currency.upper(),
            fx_rate=div.fx_rate or 1.0,
            initial_cost_orig=0.0,
            remaining_cost_orig=0.0,
            initial_cost_twd=0.0,
            remaining_cost_twd=0.0,
            is_etf=inferred_etf,
        )
        state.lots.setdefault((acct_id, symbol, "CASH"), []).append(lot)
        state.dividend_events.append(
            DividendEvent(
                event_date=div.pay_date,
                account_id=acct_id,
                symbol=symbol,
                market=div.market.upper(),
                dividend_type="STOCK",
                net_amount_twd=0.0,
                stock_shares=div.stock_shares,
            )
        )
    elif div.dividend_type == "CASH":
        raw_net_twd = div.net_amount_twd if div.net_amount_twd > 0 else div.net_amount * (div.fx_rate or 1.0)
        net_twd = floor_twd(raw_net_twd)
        state.dividend_events.append(
            DividendEvent(
                event_date=div.pay_date,
                account_id=acct_id,
                symbol=symbol,
                market=div.market.upper(),
                dividend_type="CASH",
                net_amount_twd=net_twd,
                stock_shares=0.0,
            )
        )


def compute_accounting_state(
    accounts: Dict[int, AccountConfig],
    transactions: List[TxRecord],
    dividends: List[DividendRecord],
    as_of_date: Optional[date] = None,
    strict: bool = False,
    cost_basis_method: str = "FIFO",
    include_accrued_interest: bool = True,
    tw_non_trading_dates: Optional[Set[date]] = None,
    max_known_calendar_date: Optional[date] = None,
) -> AccountingState:
    """
    Replay all transactions and dividends up to as_of_date in strict chronological order.
    """
    state = AccountingState()

    events: List[Tuple[date, int, int, str, object]] = []
    for tx in transactions:
        if as_of_date is not None and tx.trade_date > as_of_date:
            continue
        events.append((tx.trade_date, _tx_priority(tx.tx_type), tx.id, "TX", tx))

    for div in dividends:
        if as_of_date is not None and div.pay_date > as_of_date:
            continue
        prio = 0 if div.dividend_type == "STOCK" else 5
        events.append((div.pay_date, prio, div.id, "DIV", div))

    events.sort(key=lambda e: (e[0], e[1], e[2]))

    for _, _, _, kind, obj in events:
        if kind == "TX":
            tx = obj  # type: ignore[assignment]
            apply_transaction(
                state,
                tx,
                accounts.get(tx.account_id),
                strict=strict,
                cost_basis_method=cost_basis_method,
                include_accrued_interest=include_accrued_interest,
                tw_non_trading_dates=tw_non_trading_dates,
                max_known_calendar_date=max_known_calendar_date,
            )
        else:
            apply_dividend(state, obj)  # type: ignore[arg-type]

    return state
