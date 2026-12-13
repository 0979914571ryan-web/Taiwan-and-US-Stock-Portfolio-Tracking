"""
Paper Trading (模擬交易：基於目前持倉的模擬影響) Service.

Starts from the user's live real holdings (computed from actual Account/Transaction/Dividend
records via the exact same accounting & split-adjustment engine as /api/portfolio/summary)
and overlays hypothetical BUY/SELL trades stored in AppSetting (`user:{user_id}:paper_trading`).

Real portfolio tables are NEVER modified. Every response returns complete Before (baseline),
After (simulated), and Delta metrics at both portfolio and per-holding levels.
"""

from __future__ import annotations

import copy
import json
import uuid
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Dict, List, Literal, Optional, Tuple

from sqlalchemy.orm import Session

from app.models import Account, AppSetting, Dividend, Transaction
from app.routers.settings import get_user_preferences
from app.schemas import (
    PaperHoldingRead,
    PaperOrderCreate,
    PaperOrderRead,
    PaperPortfolioMetrics,
    PaperSummaryResponse,
)
from app.services.accounting import (
    AccountConfig,
    EPS,
    calculate_fee_and_tax,
    compute_accounting_state,
    normalize_symbol,
)
from app.services.market_data import (
    MarketDataProvider,
    QuoteData,
    is_tw_symbol,
    resolve_known_company_name,
)
from app.services.portfolio_builder import (
    orm_to_account_configs,
    orm_to_dividend_records,
    orm_to_tx_records,
    today_taipei,
)
from app.services.splits import load_splits_and_ref_closes, normalize_records_for_splits

MAX_PAPER_ORDERS = 500


class PaperTradingError(ValueError):
    """Raised when a simulated trade violates position or ledger constraints."""


@dataclass
class _SimLot:
    trade_date: date
    remaining_qty: float
    unit_price_orig: float
    fx_rate: float
    remaining_cost_orig: float
    remaining_cost_twd: float


@dataclass
class _BaselineSnapshot:
    lots: Dict[Tuple[str, str], List[_SimLot]]
    meta: Dict[Tuple[str, str], Tuple[str, bool, str]]  # (name, is_etf, currency)
    cost_basis_method: str
    default_acct_cfg: AccountConfig
    all_acct_cfgs: Dict[int, AccountConfig]


@dataclass
class _ReplayResult:
    lots: Dict[Tuple[str, str], List[_SimLot]]
    meta: Dict[Tuple[str, str], Tuple[str, bool, str]]
    realized_pnl_twd: float
    realized_pnl_by_key: Dict[Tuple[str, str], float]
    total_buy_amount_twd: float
    total_sell_proceeds_twd: float
    closed_trades: int
    win_trades: int
    loss_trades: int
    enriched_orders: List[dict]
    warnings: List[str]


def _setting_key(user_id: int) -> str:
    return f"user:{user_id}:paper_trading"


def _default_state() -> dict:
    return {
        "created_at": datetime.now(timezone.utc).replace(tzinfo=None).isoformat(),
        "orders": [],
    }


def load_paper_state(db: Session, user_id: int) -> dict:
    row = db.query(AppSetting).filter(AppSetting.key == _setting_key(user_id)).first()
    if row is None or not row.value:
        return _default_state()
    try:
        parsed = json.loads(row.value)
        if not isinstance(parsed, dict):
            return _default_state()
        orders = parsed.get("orders", [])
        if not isinstance(orders, list):
            orders = []
        return {
            "created_at": str(parsed.get("created_at") or _default_state()["created_at"]),
            "orders": orders,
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


def _load_real_baseline(
    db: Session,
    provider: MarketDataProvider,
    user_id: int,
) -> _BaselineSnapshot:
    accounts_orm = (
        db.query(Account)
        .filter(Account.user_id == user_id)
        .order_by(Account.id.asc())
        .all()
    )
    acct_ids = [a.id for a in accounts_orm]
    accounts = orm_to_account_configs(accounts_orm)
    default_cfg = (
        accounts[accounts_orm[0].id]
        if accounts_orm
        else AccountConfig(id=0, name="系統預設", account_type="TW_BROKER", currency="TWD")
    )

    prefs = get_user_preferences(db, user_id)
    cost_method = str(prefs.get("cost_basis_method") or "FIFO").upper()
    if cost_method not in ("FIFO", "AVERAGE"):
        cost_method = "FIFO"

    lots_by_key: Dict[Tuple[str, str], List[_SimLot]] = {}
    meta_by_key: Dict[Tuple[str, str], Tuple[str, bool, str]] = {}

    if acct_ids:
        txs = orm_to_tx_records(
            db.query(Transaction).filter(Transaction.account_id.in_(acct_ids)).all()
        )
        divs = orm_to_dividend_records(
            db.query(Dividend).filter(Dividend.account_id.in_(acct_ids)).all()
        )
        if txs:
            today = today_taipei()
            splits_map, ref_closes = load_splits_and_ref_closes(
                db, provider, txs, as_of_date=today
            )
            txs, divs = normalize_records_for_splits(
                txs, divs, splits_map, ref_closes=ref_closes, as_of_date=today
            )
        state = compute_accounting_state(
            accounts, txs, divs, cost_basis_method=cost_method
        )
        for (_acct_id, sym, _pos_type), pos_lots in state.lots.items():
            for lot in pos_lots:
                if lot.remaining_qty <= EPS:
                    continue
                mkt = "US" if lot.market == "US" else "TW"
                key = (mkt, normalize_symbol(lot.symbol))
                lots_by_key.setdefault(key, []).append(
                    _SimLot(
                        trade_date=lot.trade_date,
                        remaining_qty=float(lot.remaining_qty),
                        unit_price_orig=float(lot.unit_price_orig),
                        fx_rate=float(lot.fx_rate) if mkt == "US" else 1.0,
                        remaining_cost_orig=float(lot.remaining_cost_orig),
                        remaining_cost_twd=float(lot.remaining_cost_twd),
                    )
                )
                currency = "USD" if mkt == "US" else "TWD"
                prev_meta = meta_by_key.get(key)
                best_name = lot.name or (prev_meta[0] if prev_meta else "") or resolve_known_company_name(key[1]) or key[1]
                is_etf = bool(lot.is_etf) or (prev_meta[1] if prev_meta else False)
                meta_by_key[key] = (best_name, is_etf, currency)

        for key in lots_by_key:
            lots_by_key[key].sort(key=lambda l: l.trade_date)

    return _BaselineSnapshot(
        lots=lots_by_key,
        meta=meta_by_key,
        cost_basis_method=cost_method,
        default_acct_cfg=default_cfg,
        all_acct_cfgs=accounts,
    )


def replay_paper_orders(
    baseline_lots: Dict[Tuple[str, str], List[_SimLot]],
    baseline_meta: Dict[Tuple[str, str], Tuple[str, bool, str]],
    orders: List[dict],
    cost_basis_method: str = "FIFO",
    strict: bool = True,
) -> _ReplayResult:
    lots: Dict[Tuple[str, str], List[_SimLot]] = copy.deepcopy(baseline_lots)
    meta: Dict[Tuple[str, str], Tuple[str, bool, str]] = dict(baseline_meta)
    realized_pnl_twd = 0.0
    realized_pnl_by_key: Dict[Tuple[str, str], float] = {}
    total_buy_amount_twd = 0.0
    total_sell_proceeds_twd = 0.0
    closed_trades = 0
    win_trades = 0
    loss_trades = 0
    enriched_orders: List[dict] = []
    warnings: List[str] = []
    today = today_taipei()

    for raw in orders:
        side = str(raw.get("side", "BUY")).upper()
        market = "US" if str(raw.get("market", "TW")).upper() == "US" else "TW"
        symbol = normalize_symbol(str(raw.get("symbol", "")))
        currency = "USD" if market == "US" else "TWD"
        existing_meta = meta.get((market, symbol))
        name = (
            str(raw.get("name") or "").strip()
            or (existing_meta[0] if existing_meta else "")
            or resolve_known_company_name(symbol)
            or symbol
        )
        is_etf = bool(raw.get("is_etf", existing_meta[1] if existing_meta else False))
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
            if strict:
                raise PaperTradingError("模擬交易數量與價格必須大於 0")
            warnings.append(f"已略過無效模擬紀錄（{symbol} 數量或價格無效）")
            continue

        meta[key] = (name, is_etf, currency)

        if side == "BUY":
            cost_orig = qty * price + fee
            cost_twd = cost_orig * fx
            total_buy_amount_twd += cost_twd
            lots.setdefault(key, []).append(
                _SimLot(
                    trade_date=today,
                    remaining_qty=qty,
                    unit_price_orig=price,
                    fx_rate=fx,
                    remaining_cost_orig=cost_orig,
                    remaining_cost_twd=cost_twd,
                )
            )
            enriched_orders.append(
                {
                    "id": str(raw.get("id") or uuid.uuid4().hex[:12]),
                    "executed_at": str(
                        raw.get("executed_at")
                        or datetime.now(timezone.utc).replace(tzinfo=None).isoformat()
                    ),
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
            )
        elif side == "SELL":
            queue = lots.get(key, [])
            avail_qty = sum(l.remaining_qty for l in queue)
            if qty > avail_qty + 1e-6:
                msg = f"模擬賣出股數超過可賣部位（{symbol} 目前可賣 {avail_qty:g} 股，無法賣出 {qty:g} 股）"
                if strict:
                    raise PaperTradingError(msg)
                warnings.append(f"因實際持倉已變動，已略過模擬賣出：{msg}")
                continue

            sold_cost_twd = 0.0
            if cost_basis_method == "AVERAGE":
                sell_ratio = min(1.0, qty / avail_qty) if avail_qty > EPS else 1.0
                for lot in queue:
                    take_qty = lot.remaining_qty * sell_ratio
                    take_cost_twd = lot.remaining_cost_twd * sell_ratio
                    take_cost_orig = lot.remaining_cost_orig * sell_ratio
                    sold_cost_twd += take_cost_twd
                    lot.remaining_qty -= take_qty
                    lot.remaining_cost_twd -= take_cost_twd
                    lot.remaining_cost_orig -= take_cost_orig
                lots[key] = [l for l in queue if l.remaining_qty > EPS]
            else:
                to_consume = qty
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
            total_sell_proceeds_twd += net_proceeds_twd
            order_realized = net_proceeds_twd - sold_cost_twd
            realized_pnl_twd += order_realized
            realized_pnl_by_key[key] = realized_pnl_by_key.get(key, 0.0) + order_realized
            closed_trades += 1
            if order_realized > 1e-6:
                win_trades += 1
            elif order_realized < -1e-6:
                loss_trades += 1

            enriched_orders.append(
                {
                    "id": str(raw.get("id") or uuid.uuid4().hex[:12]),
                    "executed_at": str(
                        raw.get("executed_at")
                        or datetime.now(timezone.utc).replace(tzinfo=None).isoformat()
                    ),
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
            )
        else:
            if strict:
                raise PaperTradingError(f"不支援的模擬交易方向：{side}")
            warnings.append(f"已略過不支援方向的模擬紀錄：{side}")

    return _ReplayResult(
        lots=lots,
        meta=meta,
        realized_pnl_twd=realized_pnl_twd,
        realized_pnl_by_key=realized_pnl_by_key,
        total_buy_amount_twd=total_buy_amount_twd,
        total_sell_proceeds_twd=total_sell_proceeds_twd,
        closed_trades=closed_trades,
        win_trades=win_trades,
        loss_trades=loss_trades,
        enriched_orders=enriched_orders,
        warnings=warnings,
    )


def _evaluate_position(
    lot_list: List[_SimLot],
    mkt: str,
    is_etf: bool,
    cur_price: float,
    prev_close: float,
    fx: float,
    acct_cfg: AccountConfig,
) -> dict:
    active = [l for l in lot_list if l.remaining_qty > EPS]
    if not active:
        return {
            "qty": 0.0,
            "avg_cost_orig": 0.0,
            "avg_cost_twd": 0.0,
            "cost_twd": 0.0,
            "mv_orig": 0.0,
            "mv_twd": 0.0,
            "prev_mv_twd": 0.0,
            "day_chg_twd": 0.0,
            "est_fee_twd": 0.0,
            "est_tax_twd": 0.0,
            "est_sell_cost_twd": 0.0,
            "unrealized_pnl_twd": 0.0,
            "unrealized_ret_pct": 0.0,
        }
    qty = sum(l.remaining_qty for l in active)
    cost_twd = sum(l.remaining_cost_twd for l in active)
    gross_orig = sum(l.remaining_qty * l.unit_price_orig for l in active)
    gross_twd = sum(l.remaining_qty * l.unit_price_orig * l.fx_rate for l in active)
    avg_cost_orig = gross_orig / qty if qty > EPS else 0.0
    avg_cost_twd = gross_twd / qty if qty > EPS else 0.0

    mv_orig = qty * cur_price
    mv_twd = mv_orig * fx
    prev_mv_twd = qty * prev_close * fx
    day_chg_twd = mv_twd - prev_mv_twd

    est_fee_orig, est_tax_orig = calculate_fee_and_tax(
        acct_cfg, "SELL", mkt, qty, cur_price, is_etf=is_etf
    )
    est_fee_twd = est_fee_orig * fx
    est_tax_twd = est_tax_orig * fx
    est_sell_cost = est_fee_twd + est_tax_twd

    unrealized = mv_twd - est_sell_cost - cost_twd
    unrealized_ret = (unrealized / cost_twd * 100.0) if cost_twd > EPS else 0.0
    return {
        "qty": qty,
        "avg_cost_orig": avg_cost_orig,
        "avg_cost_twd": avg_cost_twd,
        "cost_twd": cost_twd,
        "mv_orig": mv_orig,
        "mv_twd": mv_twd,
        "prev_mv_twd": prev_mv_twd,
        "day_chg_twd": day_chg_twd,
        "est_fee_twd": est_fee_twd,
        "est_tax_twd": est_tax_twd,
        "est_sell_cost_twd": est_sell_cost,
        "unrealized_pnl_twd": unrealized,
        "unrealized_ret_pct": unrealized_ret,
    }


def _make_portfolio_metrics(
    total_mv_twd: float,
    total_prev_mv_twd: float,
    total_cost_twd: float,
    total_est_sell_cost_twd: float,
    total_unrealized_pnl_twd: float,
    holdings_count: int,
    tw_mv_twd: float,
    us_mv_twd: float,
) -> PaperPortfolioMetrics:
    unrealized_ret = (
        (total_unrealized_pnl_twd / total_cost_twd * 100.0) if total_cost_twd > EPS else 0.0
    )
    day_chg_twd = total_mv_twd - total_prev_mv_twd
    day_chg_pct = (
        (day_chg_twd / total_prev_mv_twd * 100.0) if total_prev_mv_twd > EPS else 0.0
    )
    tw_weight = (tw_mv_twd / total_mv_twd * 100.0) if total_mv_twd > EPS else 0.0
    us_weight = (us_mv_twd / total_mv_twd * 100.0) if total_mv_twd > EPS else 0.0
    return PaperPortfolioMetrics(
        total_market_value_twd=round(total_mv_twd, 2),
        total_cost_twd=round(total_cost_twd, 2),
        total_est_sell_cost_twd=round(total_est_sell_cost_twd, 2),
        unrealized_pnl_twd=round(total_unrealized_pnl_twd, 2),
        unrealized_return_pct=round(unrealized_ret, 2),
        day_change_twd=round(day_chg_twd, 2),
        day_change_pct=round(day_chg_pct, 2),
        holdings_count=holdings_count,
        tw_weight_pct=round(tw_weight, 2),
        us_weight_pct=round(us_weight, 2),
    )


def build_paper_summary(
    db: Session,
    provider: MarketDataProvider,
    user_id: int,
    force_refresh: bool = False,
) -> PaperSummaryResponse:
    baseline = _load_real_baseline(db, provider, user_id)
    state = load_paper_state(db, user_id)
    replay = replay_paper_orders(
        baseline.lots,
        baseline.meta,
        state["orders"],
        cost_basis_method=baseline.cost_basis_method,
        strict=False,
    )

    all_keys_set = set()
    for k, lot_list in baseline.lots.items():
        if sum(l.remaining_qty for l in lot_list) > EPS:
            all_keys_set.add(k)
    for k, lot_list in replay.lots.items():
        if sum(l.remaining_qty for l in lot_list) > EPS:
            all_keys_set.add(k)
    for k in replay.realized_pnl_by_key:
        all_keys_set.add(k)

    all_keys = sorted(all_keys_set)
    symbols_with_market = [(sym, mkt) for mkt, sym in all_keys]
    quotes: Dict[str, QuoteData]
    quotes, usd_twd, updated_at = provider.get_quotes(
        symbols_with_market, force_refresh=force_refresh
    )
    if usd_twd <= EPS:
        usd_twd = 32.0

    # First pass: evaluate each symbol for both baseline and simulated
    eval_rows: List[Tuple[Tuple[str, str], str, bool, str, float, float, float, dict, dict, float]] = []

    base_total_mv = base_total_prev_mv = base_total_cost = base_total_sell = base_total_unrl = 0.0
    base_tw_mv = base_us_mv = 0.0
    base_count = 0

    sim_total_mv = sim_total_prev_mv = sim_total_cost = sim_total_sell = sim_total_unrl = 0.0
    sim_tw_mv = sim_us_mv = 0.0
    sim_count = 0

    for key in all_keys:
        mkt, sym = key
        meta_tuple = replay.meta.get(key) or baseline.meta.get(key) or (sym, False, "USD" if mkt == "US" else "TWD")
        name, is_etf, currency = meta_tuple
        q = quotes.get(sym)
        if (not name or name.upper() == sym.upper()) and q and q.company_name:
            name = q.company_name
        if not name:
            name = resolve_known_company_name(sym) or sym

        base_lots = baseline.lots.get(key, [])
        sim_lots = replay.lots.get(key, [])

        # Fallback price if quote missing: prefer simulated avg, else baseline avg
        fallback_px = 0.0
        for candidate_lots in (sim_lots, base_lots):
            q_sum = sum(l.remaining_qty for l in candidate_lots if l.remaining_qty > EPS)
            if q_sum > EPS:
                fallback_px = sum(
                    l.remaining_qty * l.unit_price_orig for l in candidate_lots if l.remaining_qty > EPS
                ) / q_sum
                break

        fx = usd_twd if mkt == "US" else 1.0
        cur_price = q.price if (q and q.price > 0) else fallback_px
        prev_close = q.prev_close if (q and q.prev_close > 0) else cur_price

        base_eval = _evaluate_position(
            base_lots, mkt, is_etf, cur_price, prev_close, fx, baseline.default_acct_cfg
        )
        sim_eval = _evaluate_position(
            sim_lots, mkt, is_etf, cur_price, prev_close, fx, baseline.default_acct_cfg
        )
        sym_realized = replay.realized_pnl_by_key.get(key, 0.0)

        if base_eval["qty"] > EPS:
            base_count += 1
            base_total_mv += base_eval["mv_twd"]
            base_total_prev_mv += base_eval["prev_mv_twd"]
            base_total_cost += base_eval["cost_twd"]
            base_total_sell += base_eval["est_sell_cost_twd"]
            base_total_unrl += base_eval["unrealized_pnl_twd"]
            if mkt == "US":
                base_us_mv += base_eval["mv_twd"]
            else:
                base_tw_mv += base_eval["mv_twd"]

        if sim_eval["qty"] > EPS:
            sim_count += 1
            sim_total_mv += sim_eval["mv_twd"]
            sim_total_prev_mv += sim_eval["prev_mv_twd"]
            sim_total_cost += sim_eval["cost_twd"]
            sim_total_sell += sim_eval["est_sell_cost_twd"]
            sim_total_unrl += sim_eval["unrealized_pnl_twd"]
            if mkt == "US":
                sim_us_mv += sim_eval["mv_twd"]
            else:
                sim_tw_mv += sim_eval["mv_twd"]

        eval_rows.append(
            (key, name, is_etf, currency, cur_price, prev_close, fx, base_eval, sim_eval, sym_realized)
        )

    baseline_metrics = _make_portfolio_metrics(
        base_total_mv,
        base_total_prev_mv,
        base_total_cost,
        base_total_sell,
        base_total_unrl,
        base_count,
        base_tw_mv,
        base_us_mv,
    )
    simulated_metrics = _make_portfolio_metrics(
        sim_total_mv,
        sim_total_prev_mv,
        sim_total_cost,
        sim_total_sell,
        sim_total_unrl,
        sim_count,
        sim_tw_mv,
        sim_us_mv,
    )

    holdings: List[PaperHoldingRead] = []
    changed_holdings_count = 0

    for (
        (mkt, sym),
        name,
        is_etf,
        currency,
        cur_price,
        prev_close,
        fx,
        base_eval,
        sim_eval,
        sym_realized,
    ) in eval_rows:
        base_qty = base_eval["qty"]
        sim_qty = sim_eval["qty"]
        delta_qty = sim_qty - base_qty

        if base_qty <= EPS and sim_qty > EPS:
            h_status: Literal["UNCHANGED", "ADDED", "REDUCED", "NEW", "CLOSED"] = "NEW"
        elif base_qty > EPS and sim_qty <= EPS:
            h_status = "CLOSED"
        elif delta_qty > 1e-6:
            h_status = "ADDED"
        elif delta_qty < -1e-6:
            h_status = "REDUCED"
        elif abs(sim_eval["cost_twd"] - base_eval["cost_twd"]) > 1.0 or abs(sym_realized) > 1.0:
            h_status = "ADDED" if sim_eval["cost_twd"] >= base_eval["cost_twd"] else "REDUCED"
        else:
            h_status = "UNCHANGED"

        if h_status != "UNCHANGED":
            changed_holdings_count += 1

        base_weight = (base_eval["mv_twd"] / base_total_mv * 100.0) if base_total_mv > EPS else 0.0
        sim_weight = (sim_eval["mv_twd"] / sim_total_mv * 100.0) if sim_total_mv > EPS else 0.0
        day_chg_pct = (
            ((cur_price - prev_close) / prev_close * 100.0) if prev_close > EPS else 0.0
        )

        delta_avg_orig = sim_eval["avg_cost_orig"] - base_eval["avg_cost_orig"]
        delta_avg_pct = (
            (delta_avg_orig / base_eval["avg_cost_orig"] * 100.0)
            if base_eval["avg_cost_orig"] > EPS and sim_qty > EPS
            else 0.0
        )

        holdings.append(
            PaperHoldingRead(
                market="US" if mkt == "US" else "TW",
                symbol=sym,
                name=name,
                is_etf=is_etf,
                currency="USD" if mkt == "US" else "TWD",
                status=h_status,
                baseline_quantity=round(base_qty, 6),
                baseline_avg_cost_orig=round(base_eval["avg_cost_orig"], 4),
                baseline_avg_cost_twd=round(base_eval["avg_cost_twd"], 4),
                baseline_total_cost_twd=round(base_eval["cost_twd"], 2),
                baseline_market_value_twd=round(base_eval["mv_twd"], 2),
                baseline_unrealized_pnl_twd=round(base_eval["unrealized_pnl_twd"], 2),
                baseline_unrealized_return_pct=round(base_eval["unrealized_ret_pct"], 2),
                baseline_weight_pct=round(base_weight, 2),
                quantity=round(sim_qty, 6),
                avg_cost_orig=round(sim_eval["avg_cost_orig"], 4),
                avg_cost_twd=round(sim_eval["avg_cost_twd"], 4),
                total_cost_twd=round(sim_eval["cost_twd"], 2),
                current_price=round(cur_price, 4),
                prev_close=round(prev_close, 4),
                fx_rate=round(fx, 4),
                market_value_orig=round(sim_eval["mv_orig"], 2),
                market_value_twd=round(sim_eval["mv_twd"], 2),
                est_sell_fee_twd=round(sim_eval["est_fee_twd"], 2),
                est_sell_tax_twd=round(sim_eval["est_tax_twd"], 2),
                unrealized_pnl_twd=round(sim_eval["unrealized_pnl_twd"], 2),
                unrealized_return_pct=round(sim_eval["unrealized_ret_pct"], 2),
                day_change_twd=round(sim_eval["day_chg_twd"], 2),
                day_change_pct=round(day_chg_pct, 2),
                weight_pct=round(sim_weight, 2),
                delta_quantity=round(delta_qty, 6),
                delta_avg_cost_orig=round(delta_avg_orig, 4),
                delta_avg_cost_pct=round(delta_avg_pct, 2),
                delta_cost_twd=round(sim_eval["cost_twd"] - base_eval["cost_twd"], 2),
                delta_market_value_twd=round(sim_eval["mv_twd"] - base_eval["mv_twd"], 2),
                delta_unrealized_pnl_twd=round(
                    sim_eval["unrealized_pnl_twd"] - base_eval["unrealized_pnl_twd"], 2
                ),
                delta_unrealized_return_pct=round(
                    sim_eval["unrealized_ret_pct"] - base_eval["unrealized_ret_pct"], 2
                ),
                delta_weight_pct=round(sim_weight - base_weight, 2),
                simulated_realized_pnl_twd=round(sym_realized, 2),
            )
        )

    # Sort changed holdings first, then by larger of simulated/baseline market value
    holdings.sort(
        key=lambda h: (
            0 if h.status != "UNCHANGED" else 1,
            -max(h.market_value_twd, h.baseline_market_value_twd),
        )
    )

    delta_mv = simulated_metrics.total_market_value_twd - baseline_metrics.total_market_value_twd
    delta_mv_pct = (
        (delta_mv / baseline_metrics.total_market_value_twd * 100.0)
        if baseline_metrics.total_market_value_twd > EPS
        else 0.0
    )
    delta_cost = simulated_metrics.total_cost_twd - baseline_metrics.total_cost_twd
    delta_unrl = simulated_metrics.unrealized_pnl_twd - baseline_metrics.unrealized_pnl_twd
    delta_unrl_ret = simulated_metrics.unrealized_return_pct - baseline_metrics.unrealized_return_pct
    delta_day = simulated_metrics.day_change_twd - baseline_metrics.day_change_twd
    net_cash_flow = replay.total_sell_proceeds_twd - replay.total_buy_amount_twd
    total_pnl_impact = delta_unrl + replay.realized_pnl_twd

    orders_desc = [PaperOrderRead(**o) for o in reversed(replay.enriched_orders)]

    return PaperSummaryResponse(
        usd_twd_rate=round(usd_twd, 4),
        quotes_updated_at=updated_at,
        baseline=baseline_metrics,
        simulated=simulated_metrics,
        delta_market_value_twd=round(delta_mv, 2),
        delta_market_value_pct=round(delta_mv_pct, 2),
        delta_cost_twd=round(delta_cost, 2),
        delta_unrealized_pnl_twd=round(delta_unrl, 2),
        delta_unrealized_return_pct=round(delta_unrl_ret, 2),
        delta_day_change_twd=round(delta_day, 2),
        total_buy_amount_twd=round(replay.total_buy_amount_twd, 2),
        total_sell_proceeds_twd=round(replay.total_sell_proceeds_twd, 2),
        net_cash_flow_twd=round(net_cash_flow, 2),
        simulated_realized_pnl_twd=round(replay.realized_pnl_twd, 2),
        total_pnl_impact_twd=round(total_pnl_impact, 2),
        total_orders_count=len(replay.enriched_orders),
        changed_holdings_count=changed_holdings_count,
        closed_trades_count=replay.closed_trades,
        win_trades_count=replay.win_trades,
        loss_trades_count=replay.loss_trades,
        warnings=replay.warnings,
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
            f"模擬交易紀錄已達上限（{MAX_PAPER_ORDERS} 筆），請先清空模擬交易或移除舊紀錄"
        )

    baseline = _load_real_baseline(db, provider, user_id)
    sym, mkt = _clean_symbol_and_market(payload.symbol, payload.market)
    existing_meta = baseline.meta.get((mkt, sym))
    is_etf = (
        bool(payload.is_etf)
        if payload.is_etf is not None
        else (existing_meta[1] if existing_meta else _infer_is_etf(sym, mkt, None))
    )
    acct_cfg = (
        baseline.all_acct_cfgs[payload.account_id]
        if payload.account_id is not None and payload.account_id in baseline.all_acct_cfgs
        else baseline.default_acct_cfg
    )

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
        or (existing_meta[0] if existing_meta else "")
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
    # Validate full replay against real baseline before persisting
    replay_paper_orders(
        baseline.lots,
        baseline.meta,
        next_orders,
        cost_basis_method=baseline.cost_basis_method,
        strict=True,
    )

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

    baseline = _load_real_baseline(db, provider, user_id)
    next_orders = [o for i, o in enumerate(state["orders"]) if i != del_idx]

    try:
        replay_paper_orders(
            baseline.lots,
            baseline.meta,
            next_orders,
            cost_basis_method=baseline.cost_basis_method,
            strict=True,
        )
    except PaperTradingError as exc:
        raise PaperTradingError(
            f"無法移除此筆模擬紀錄（會導致後續模擬賣出超過可賣股數）：{exc}"
        ) from exc

    state["orders"] = next_orders
    save_paper_state(db, user_id, state)
    return build_paper_summary(db, provider, user_id, force_refresh=False)


def reset_paper_account(
    db: Session,
    provider: MarketDataProvider,
    user_id: int,
) -> PaperSummaryResponse:
    state = _default_state()
    save_paper_state(db, user_id, state)
    return build_paper_summary(db, provider, user_id, force_refresh=False)
