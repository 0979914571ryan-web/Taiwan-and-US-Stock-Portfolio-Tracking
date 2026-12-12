"""
Paper Trading (模擬交易) Service.

Stores each user's isolated virtual trading ledger inside AppSetting (`user:{user_id}:paper_trading`)
so zero schema migration is needed, cross-device sync works automatically, and real portfolio tables
are never touched.

All positions, cash balances, FIFO realized P&L, and mark-to-market unrealized P&L are deterministically
replayed from (initial_cash_twd, orders) using the exact brokerage fee & tax rules in accounting.py.
"""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

from app.models import Account, AppSetting
from app.schemas import (
    PaperHoldingRead,
    PaperOrderCreate,
    PaperOrderRead,
    PaperSummaryResponse,
)
from app.services.accounting import (
    AccountConfig,
    EPS,
    calculate_fee_and_tax,
    normalize_symbol,
)
from app.services.market_data import (
    MarketDataProvider,
    QuoteData,
    is_tw_symbol,
    resolve_known_company_name,
)
from app.services.portfolio_builder import orm_to_account_configs

DEFAULT_PAPER_CASH_TWD = 1_000_000.0
MAX_PAPER_ORDERS = 500


class PaperTradingError(ValueError):
    """Raised when a paper trading action violates cash, position, or ledger constraints."""


@dataclass
class _PaperLot:
    remaining_qty: float
    unit_price_orig: float
    fx_rate: float
    remaining_cost_orig: float
    remaining_cost_twd: float


@dataclass
class _ReplayResult:
    cash_twd: float
    net_deposited_twd: float
    lots: Dict[Tuple[str, str], List[_PaperLot]]
    meta: Dict[Tuple[str, str], Tuple[str, bool, str]]  # (name, is_etf, currency)
    realized_pnl_twd: float
    closed_trades: int
    win_trades: int
    loss_trades: int
    enriched_orders: List[dict]


def _setting_key(user_id: int) -> str:
    return f"user:{user_id}:paper_trading"


def _default_state(initial_cash_twd: float = DEFAULT_PAPER_CASH_TWD) -> dict:
    return {
        "initial_cash_twd": round(float(initial_cash_twd), 2),
        "created_at": datetime.now(timezone.utc).replace(tzinfo=None).isoformat(),
        "orders": [],
        "cash_flows": [],
    }


def load_paper_state(db: Session, user_id: int) -> dict:
    row = db.query(AppSetting).filter(AppSetting.key == _setting_key(user_id)).first()
    if row is None or not row.value:
        return _default_state()
    try:
        parsed = json.loads(row.value)
        if not isinstance(parsed, dict):
            return _default_state()
        init_cash = float(parsed.get("initial_cash_twd", DEFAULT_PAPER_CASH_TWD))
        if init_cash < 0:
            init_cash = DEFAULT_PAPER_CASH_TWD
        orders = parsed.get("orders", [])
        if not isinstance(orders, list):
            orders = []
        cash_flows = parsed.get("cash_flows", [])
        if not isinstance(cash_flows, list):
            cash_flows = []
        return {
            "initial_cash_twd": round(init_cash, 2),
            "created_at": str(parsed.get("created_at") or _default_state()["created_at"]),
            "orders": orders,
            "cash_flows": cash_flows,
        }
    except Exception:
        return _default_state()


def save_paper_state(db: Session, user_id: int, state: dict) -> None:
    key = _setting_key(user_id)
    payload = json.dumps(state, ensure_ascii=False)
    row = db.query(AppSetting).filter(AppSetting.key == key).first()
    if row is None:
        db.add(AppSetting(key=key, value=payload))
    else:
        row.value = payload
    db.commit()


def resolve_paper_account_config(
    db: Session,
    user_id: int,
    account_id: Optional[int] = None,
) -> AccountConfig:
    accounts_orm = (
        db.query(Account)
        .filter(Account.user_id == user_id)
        .order_by(Account.id.asc())
        .all()
    )
    configs = orm_to_account_configs(accounts_orm)
    if account_id is not None and account_id in configs:
        return configs[account_id]
    if accounts_orm:
        return configs[accounts_orm[0].id]
    return AccountConfig(id=0, name="系統預設", account_type="TW_BROKER", currency="TWD")


def _clean_symbol_and_market(raw_symbol: str, raw_market: Optional[str]) -> Tuple[str, str]:
    sym = normalize_symbol(raw_symbol)
    if sym.endswith(".TW"):
        return sym[:-3], "TW"
    if sym.endswith(".TWO"):
        return sym[:-4], "TW"
    if raw_market in ("TW", "US"):
        return sym, raw_market
    return sym, ("TW" if is_tw_symbol(sym) else "US")


def _infer_is_etf(symbol: str, market: str, explicit: Optional[bool]) -> bool:
    if explicit is not None:
        return bool(explicit)
    return market == "TW" and symbol.startswith("00")


def replay_paper_orders(
    initial_cash_twd: float,
    orders: List[dict],
    cash_flows: Optional[List[dict]] = None,
) -> _ReplayResult:
    cash_twd = float(initial_cash_twd)
    net_deposited_twd = float(initial_cash_twd)
    lots: Dict[Tuple[str, str], List[_PaperLot]] = {}
    meta: Dict[Tuple[str, str], Tuple[str, bool, str]] = {}
    realized_pnl_twd = 0.0
    closed_trades = 0
    win_trades = 0
    loss_trades = 0
    enriched_orders: List[dict] = []

    flows_by_idx: Dict[int, List[float]] = {}
    for cf in cash_flows or []:
        idx = max(0, min(len(orders), int(cf.get("after_order_index", 0))))
        amt = float(cf.get("amount_twd", 0.0))
        flows_by_idx.setdefault(idx, []).append(amt)

    def _apply_flows(at_idx: int) -> None:
        nonlocal cash_twd, net_deposited_twd
        for amt in flows_by_idx.get(at_idx, []):
            if cash_twd + amt < -1e-4:
                raise PaperTradingError(
                    f"模擬可用現金不足（目前僅有 NT$ {max(0.0, cash_twd):,.0f}，無法提領 NT$ {abs(amt):,.0f}）"
                )
            cash_twd += amt
            net_deposited_twd += amt

    _apply_flows(0)

    for order_idx, raw in enumerate(orders):
        side = str(raw.get("side", "BUY")).upper()
        market = "US" if str(raw.get("market", "TW")).upper() == "US" else "TW"
        symbol = normalize_symbol(str(raw.get("symbol", "")))
        currency = "USD" if market == "US" else "TWD"
        name = str(raw.get("name") or resolve_known_company_name(symbol) or symbol)
        is_etf = bool(raw.get("is_etf", False))
        qty = float(raw.get("quantity", 0.0))
        price = float(raw.get("price", 0.0))
        fx = float(raw.get("fx_rate", 1.0)) if market == "US" else 1.0
        if fx <= EPS:
            fx = 32.0 if market == "US" else 1.0
        fee = max(0.0, float(raw.get("fee", 0.0)))
        tax = max(0.0, float(raw.get("tax", 0.0)))
        note = str(raw.get("note") or "")
        key = (market, symbol)

        if qty <= EPS or price <= EPS:
            raise PaperTradingError("模擬交易數量與價格必須大於 0")

        meta[key] = (name, is_etf, currency)

        if side == "BUY":
            cost_orig = qty * price + fee
            cost_twd = cost_orig * fx
            if cash_twd + 1e-4 < cost_twd:
                raise PaperTradingError(
                    f"模擬可用現金不足（需要 NT$ {cost_twd:,.0f}，目前僅有 NT$ {max(0.0, cash_twd):,.0f}），請減少股數或先追加模擬資金"
                )
            cash_twd -= cost_twd
            lots.setdefault(key, []).append(
                _PaperLot(
                    remaining_qty=qty,
                    unit_price_orig=price,
                    fx_rate=fx,
                    remaining_cost_orig=cost_orig,
                    remaining_cost_twd=cost_twd,
                )
            )
            enriched = {
                "id": str(raw.get("id") or uuid.uuid4().hex[:12]),
                "executed_at": str(raw.get("executed_at") or datetime.now(timezone.utc).replace(tzinfo=None).isoformat()),
                "side": "BUY",
                "market": market,
                "symbol": symbol,
                "name": name,
                "is_etf": is_etf,
                "quantity": round(qty, 6),
                "price": round(price, 4),
                "currency": currency,
                "fx_rate": round(fx, 4),
                "fee": round(fee, 2),
                "tax": round(tax, 2),
                "total_twd": round(cost_twd, 2),
                "realized_pnl_twd": None,
                "note": note,
            }
            enriched_orders.append(enriched)
        elif side == "SELL":
            queue = lots.get(key, [])
            avail_qty = sum(l.remaining_qty for l in queue)
            if qty > avail_qty + 1e-6:
                raise PaperTradingError(
                    f"模擬持倉股數不足（{symbol} 僅持有 {avail_qty:g} 股，無法賣出 {qty:g} 股）"
                )
            to_consume = qty
            sold_cost_twd = 0.0
            while to_consume > EPS and queue:
                lot = queue[0]
                take = min(lot.remaining_qty, to_consume)
                ratio = take / lot.remaining_qty if lot.remaining_qty > EPS else 1.0
                c_twd = lot.remaining_cost_twd * ratio
                c_orig = lot.remaining_cost_orig * ratio
                sold_cost_twd += c_twd
                lot.remaining_qty -= take
                lot.remaining_cost_twd -= c_twd
                lot.remaining_cost_orig -= c_orig
                to_consume -= take
                if lot.remaining_qty <= EPS:
                    queue.pop(0)

            net_proceeds_orig = max(0.0, qty * price - fee - tax)
            net_proceeds_twd = net_proceeds_orig * fx
            cash_twd += net_proceeds_twd
            order_realized = net_proceeds_twd - sold_cost_twd
            realized_pnl_twd += order_realized
            closed_trades += 1
            if order_realized > 1e-6:
                win_trades += 1
            elif order_realized < -1e-6:
                loss_trades += 1

            enriched = {
                "id": str(raw.get("id") or uuid.uuid4().hex[:12]),
                "executed_at": str(raw.get("executed_at") or datetime.now(timezone.utc).replace(tzinfo=None).isoformat()),
                "side": "SELL",
                "market": market,
                "symbol": symbol,
                "name": name,
                "is_etf": is_etf,
                "quantity": round(qty, 6),
                "price": round(price, 4),
                "currency": currency,
                "fx_rate": round(fx, 4),
                "fee": round(fee, 2),
                "tax": round(tax, 2),
                "total_twd": round(net_proceeds_twd, 2),
                "realized_pnl_twd": round(order_realized, 2),
                "note": note,
            }
            enriched_orders.append(enriched)
        else:
            raise PaperTradingError(f"不支援的模擬交易方向：{side}")

        _apply_flows(order_idx + 1)

    return _ReplayResult(
        cash_twd=cash_twd,
        net_deposited_twd=net_deposited_twd,
        lots=lots,
        meta=meta,
        realized_pnl_twd=realized_pnl_twd,
        closed_trades=closed_trades,
        win_trades=win_trades,
        loss_trades=loss_trades,
        enriched_orders=enriched_orders,
    )


def build_paper_summary(
    db: Session,
    provider: MarketDataProvider,
    user_id: int,
    force_refresh: bool = False,
) -> PaperSummaryResponse:
    state = load_paper_state(db, user_id)
    initial_cash = float(state["initial_cash_twd"])
    replay = replay_paper_orders(initial_cash, state["orders"], state.get("cash_flows"))
    effective_principal = replay.net_deposited_twd if replay.net_deposited_twd > EPS else initial_cash
    acct_cfg = resolve_paper_account_config(db, user_id)

    active_keys = [
        (mkt, sym)
        for (mkt, sym), lot_list in replay.lots.items()
        if sum(l.remaining_qty for l in lot_list) > EPS
    ]
    symbols_with_market = [(sym, mkt) for mkt, sym in active_keys]
    quotes: Dict[str, QuoteData]
    quotes, usd_twd, updated_at = provider.get_quotes(
        symbols_with_market, force_refresh=force_refresh
    )
    if usd_twd <= EPS:
        usd_twd = 32.0

    holdings: List[PaperHoldingRead] = []
    total_mv_twd = 0.0
    total_prev_mv_twd = 0.0
    total_cost_twd = 0.0
    total_est_sell_cost_twd = 0.0
    total_unrealized_pnl_twd = 0.0

    for mkt, sym in active_keys:
        lot_list = [l for l in replay.lots[(mkt, sym)] if l.remaining_qty > EPS]
        if not lot_list:
            continue
        name, is_etf, currency = replay.meta[(mkt, sym)]
        q = quotes.get(sym)
        if (not name or name.upper() == sym.upper()) and q and q.company_name:
            name = q.company_name
        if not name:
            name = resolve_known_company_name(sym) or sym

        qty = sum(l.remaining_qty for l in lot_list)
        cost_twd = sum(l.remaining_cost_twd for l in lot_list)
        gross_orig = sum(l.remaining_qty * l.unit_price_orig for l in lot_list)
        gross_twd = sum(l.remaining_qty * l.unit_price_orig * l.fx_rate for l in lot_list)
        avg_cost_orig = gross_orig / qty if qty > EPS else 0.0
        avg_cost_twd = gross_twd / qty if qty > EPS else 0.0

        fx = usd_twd if mkt == "US" else 1.0
        cur_price = q.price if (q and q.price > 0) else avg_cost_orig
        prev_close = q.prev_close if (q and q.prev_close > 0) else cur_price

        mv_orig = qty * cur_price
        mv_twd = mv_orig * fx
        prev_mv_twd = qty * prev_close * fx
        day_chg_twd = mv_twd - prev_mv_twd
        day_chg_pct = ((cur_price - prev_close) / prev_close * 100.0) if prev_close > EPS else 0.0

        est_fee_orig, est_tax_orig = calculate_fee_and_tax(
            acct_cfg, "SELL", mkt, qty, cur_price, is_etf=is_etf
        )
        est_fee_twd = est_fee_orig * fx
        est_tax_twd = est_tax_orig * fx
        est_sell_cost = est_fee_twd + est_tax_twd

        unrealized = mv_twd - est_sell_cost - cost_twd
        unrealized_ret = (unrealized / cost_twd * 100.0) if cost_twd > EPS else 0.0

        total_mv_twd += mv_twd
        total_prev_mv_twd += prev_mv_twd
        total_cost_twd += cost_twd
        total_est_sell_cost_twd += est_sell_cost
        total_unrealized_pnl_twd += unrealized

        holdings.append(
            PaperHoldingRead(
                market="US" if mkt == "US" else "TW",
                symbol=sym,
                name=name,
                is_etf=is_etf,
                currency="USD" if mkt == "US" else "TWD",
                quantity=round(qty, 6),
                avg_cost_orig=round(avg_cost_orig, 4),
                avg_cost_twd=round(avg_cost_twd, 4),
                total_cost_twd=round(cost_twd, 2),
                current_price=round(cur_price, 4),
                prev_close=round(prev_close, 4),
                fx_rate=round(fx, 4),
                market_value_orig=round(mv_orig, 2),
                market_value_twd=round(mv_twd, 2),
                est_sell_fee_twd=round(est_fee_twd, 2),
                est_sell_tax_twd=round(est_tax_twd, 2),
                unrealized_pnl_twd=round(unrealized, 2),
                unrealized_return_pct=round(unrealized_ret, 2),
                day_change_twd=round(day_chg_twd, 2),
                day_change_pct=round(day_chg_pct, 2),
                weight_pct=0.0,
            )
        )

    total_equity_twd = replay.cash_twd + total_mv_twd
    net_liquidation_twd = total_equity_twd - total_est_sell_cost_twd
    for h in holdings:
        h.weight_pct = (
            round((h.market_value_twd / total_equity_twd) * 100.0, 2)
            if total_equity_twd > EPS
            else 0.0
        )
    holdings.sort(key=lambda x: x.market_value_twd, reverse=True)

    total_pnl_twd = replay.realized_pnl_twd + total_unrealized_pnl_twd
    total_return_pct = (
        (total_pnl_twd / effective_principal * 100.0) if effective_principal > EPS else 0.0
    )

    day_change_twd = total_mv_twd - total_prev_mv_twd
    prev_equity_twd = replay.cash_twd + total_prev_mv_twd
    day_change_pct = (day_change_twd / prev_equity_twd * 100.0) if prev_equity_twd > EPS else 0.0

    win_rate = (
        round((replay.win_trades / replay.closed_trades) * 100.0, 2)
        if replay.closed_trades > 0
        else None
    )

    orders_desc = [
        PaperOrderRead(**o) for o in reversed(replay.enriched_orders)
    ]

    return PaperSummaryResponse(
        initial_cash_twd=round(replay.net_deposited_twd, 2),
        cash_twd=round(replay.cash_twd, 2),
        usd_twd_rate=round(usd_twd, 4),
        quotes_updated_at=updated_at,
        total_market_value_twd=round(total_mv_twd, 2),
        total_est_sell_cost_twd=round(total_est_sell_cost_twd, 2),
        total_equity_twd=round(total_equity_twd, 2),
        net_liquidation_twd=round(net_liquidation_twd, 2),
        total_cost_twd=round(total_cost_twd, 2),
        unrealized_pnl_twd=round(total_unrealized_pnl_twd, 2),
        realized_pnl_twd=round(replay.realized_pnl_twd, 2),
        total_pnl_twd=round(total_pnl_twd, 2),
        total_return_pct=round(total_return_pct, 2),
        day_change_twd=round(day_change_twd, 2),
        day_change_pct=round(day_change_pct, 2),
        total_orders_count=len(replay.enriched_orders),
        closed_trades_count=replay.closed_trades,
        win_trades_count=replay.win_trades,
        loss_trades_count=replay.loss_trades,
        win_rate_pct=win_rate,
        holdings=holdings,
        orders=orders_desc,
    )


def place_paper_order(
    db: Session,
    provider: MarketDataProvider,
    user_id: int,
    payload: PaperOrderCreate,
) -> PaperSummaryResponse:
    state = load_paper_state(db, user_id)
    if len(state["orders"]) >= MAX_PAPER_ORDERS:
        raise PaperTradingError(
            f"模擬交易紀錄已達上限（{MAX_PAPER_ORDERS} 筆），請先重置模擬帳戶或刪除舊紀錄"
        )

    sym, mkt = _clean_symbol_and_market(payload.symbol, payload.market)
    is_etf = _infer_is_etf(sym, mkt, payload.is_etf)
    acct_cfg = resolve_paper_account_config(db, user_id, payload.account_id)

    # Fetch live quote if price or fx_rate or company name is missing
    quotes, live_fx, _ = provider.get_quotes([(sym, mkt)], force_refresh=False)
    q = quotes.get(sym)

    exec_price = payload.price
    if exec_price is None or exec_price <= EPS:
        if q is not None and q.price > EPS:
            exec_price = q.price
        else:
            raise PaperTradingError(f"查無 {sym} 的即時市價，請手動輸入成交價格")

    exec_fx = 1.0
    if mkt == "US":
        if payload.fx_rate is not None and payload.fx_rate > EPS:
            exec_fx = payload.fx_rate
        else:
            exec_fx = live_fx if live_fx > EPS else 32.0

    name = (
        (payload.name or "").strip()
        or (q.company_name.strip() if q and q.company_name else "")
        or resolve_known_company_name(sym)
        or sym
    )

    fee, tax = calculate_fee_and_tax(
        acct_cfg, payload.side, mkt, payload.quantity, exec_price, is_etf=is_etf
    )

    new_order = {
        "id": uuid.uuid4().hex[:12],
        "executed_at": datetime.now(timezone.utc).replace(tzinfo=None).isoformat(),
        "side": payload.side,
        "market": mkt,
        "symbol": sym,
        "name": name,
        "is_etf": is_etf,
        "quantity": round(payload.quantity, 6),
        "price": round(exec_price, 4),
        "currency": "USD" if mkt == "US" else "TWD",
        "fx_rate": round(exec_fx, 4),
        "fee": round(fee, 2),
        "tax": round(tax, 2),
        "note": (payload.note or "").strip(),
    }

    next_orders = list(state["orders"]) + [new_order]
    # Validate full ledger replay before persisting
    replay_paper_orders(float(state["initial_cash_twd"]), next_orders, state.get("cash_flows"))

    state["orders"] = next_orders
    save_paper_state(db, user_id, state)
    return build_paper_summary(db, provider, user_id, force_refresh=False)


def delete_paper_order(
    db: Session,
    provider: MarketDataProvider,
    user_id: int,
    order_id: str,
) -> PaperSummaryResponse:
    state = load_paper_state(db, user_id)
    del_idx = next(
        (i for i, o in enumerate(state["orders"]) if str(o.get("id")) == order_id),
        None,
    )
    if del_idx is None:
        raise PaperTradingError("找不到該筆模擬交易紀錄")

    next_orders = [o for i, o in enumerate(state["orders"]) if i != del_idx]
    next_flows = []
    for cf in state.get("cash_flows", []):
        cf_idx = int(cf.get("after_order_index", 0))
        if cf_idx > del_idx:
            cf_idx -= 1
        next_flows.append({**cf, "after_order_index": cf_idx})

    try:
        replay_paper_orders(float(state["initial_cash_twd"]), next_orders, next_flows)
    except PaperTradingError as exc:
        raise PaperTradingError(
            f"無法撤銷此筆紀錄（會導致後續現金不足或賣超）：{exc}"
        ) from exc

    state["orders"] = next_orders
    state["cash_flows"] = next_flows
    save_paper_state(db, user_id, state)
    return build_paper_summary(db, provider, user_id, force_refresh=False)


def adjust_paper_cash(
    db: Session,
    provider: MarketDataProvider,
    user_id: int,
    amount_twd: float,
) -> PaperSummaryResponse:
    if abs(amount_twd) <= EPS:
        return build_paper_summary(db, provider, user_id, force_refresh=False)

    state = load_paper_state(db, user_id)
    next_flows = list(state.get("cash_flows", [])) + [
        {
            "after_order_index": len(state["orders"]),
            "amount_twd": round(float(amount_twd), 2),
        }
    ]

    try:
        replay_paper_orders(float(state["initial_cash_twd"]), state["orders"], next_flows)
    except PaperTradingError as exc:
        raise PaperTradingError(f"無法調整模擬資金：{exc}") from exc

    state["cash_flows"] = next_flows
    save_paper_state(db, user_id, state)
    return build_paper_summary(db, provider, user_id, force_refresh=False)


def reset_paper_account(
    db: Session,
    provider: MarketDataProvider,
    user_id: int,
    initial_cash_twd: float = DEFAULT_PAPER_CASH_TWD,
) -> PaperSummaryResponse:
    state = _default_state(initial_cash_twd)
    save_paper_state(db, user_id, state)
    return build_paper_summary(db, provider, user_id, force_refresh=False)
