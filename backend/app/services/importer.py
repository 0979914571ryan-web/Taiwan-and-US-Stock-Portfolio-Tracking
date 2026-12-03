"""
CSV / Excel Batch Import & Template Service.

Supports both Transactions and Dividends in a single unified template so users can
import an entire multi-account portfolio history in one drag-and-drop operation.
"""

from __future__ import annotations

import io
from datetime import date, datetime
from typing import Dict, List, Optional, Tuple

import pandas as pd

from app.schemas import ImportPreviewResponse, ImportRowPreview
from app.services.accounting import AccountConfig, calculate_fee_and_tax, normalize_symbol


TEMPLATE_COLUMNS = [
    "account_name",
    "trade_date",
    "tx_type",
    "market",
    "symbol",
    "name",
    "is_etf",
    "quantity",
    "price",
    "currency",
    "fx_rate",
    "fee",
    "tax",
    "actual_twd_amount",
    "margin_ratio",
    "self_funded_amount",
    "loan_amount",
    "interest_rate",
    "collateral_haircut",
    "note",
]

VALID_TX_TYPES = {
    "BUY",
    "SELL",
    "MARGIN_BUY",
    "MARGIN_SELL",
    "MARGIN_REPAY",
    "COLLATERAL_SET",
    "COLLATERAL_RELEASE",
    "PLEDGE_SET",
    "PLEDGE_RELEASE",
    "CAPITAL_REDUCTION",
    "MERGER_SWAP",
    "CASH_DIVIDEND",
    "STOCK_DIVIDEND",
}


def generate_template_csv() -> bytes:
    sample_rows = [
        {
            "account_name": "元大台股主帳戶",
            "trade_date": "2025-01-15",
            "tx_type": "BUY",
            "market": "TW",
            "symbol": "2330",
            "name": "台積電",
            "is_etf": "false",
            "quantity": 2000,
            "price": 1050,
            "currency": "TWD",
            "fx_rate": 1,
            "fee": "",
            "tax": "",
            "actual_twd_amount": "",
            "margin_ratio": "",
            "self_funded_amount": "",
            "loan_amount": "",
            "interest_rate": "",
            "collateral_haircut": "",
            "note": "現股買進範例（手續費留空將自動依帳戶設定計算）",
        },
        {
            "account_name": "元大台股主帳戶",
            "trade_date": "2025-02-10",
            "tx_type": "MARGIN_BUY",
            "market": "TW",
            "symbol": "2317",
            "name": "鴻海",
            "is_etf": "false",
            "quantity": 5000,
            "price": 180,
            "currency": "TWD",
            "fx_rate": 1,
            "fee": "",
            "tax": "",
            "actual_twd_amount": "",
            "margin_ratio": 0.6,
            "self_funded_amount": "",
            "loan_amount": 540000,
            "interest_rate": 0.0625,
            "collateral_haircut": "",
            "note": "融資買進範例",
        },
        {
            "account_name": "元大台股主帳戶",
            "trade_date": "2025-02-12",
            "tx_type": "COLLATERAL_SET",
            "market": "TW",
            "symbol": "2330",
            "name": "台積電",
            "is_etf": "false",
            "quantity": 1000,
            "price": 0,
            "currency": "TWD",
            "fx_rate": 1,
            "fee": 0,
            "tax": 0,
            "actual_twd_amount": "",
            "margin_ratio": "",
            "self_funded_amount": "",
            "loan_amount": "",
            "interest_rate": "",
            "collateral_haircut": 0.7,
            "note": "現股抵繳範例（上市 7 成）",
        },
        {
            "account_name": "富邦複委託",
            "trade_date": "2025-03-01",
            "tx_type": "BUY",
            "market": "US",
            "symbol": "NVDA",
            "name": "NVIDIA",
            "is_etf": "false",
            "quantity": 50,
            "price": 125.5,
            "currency": "USD",
            "fx_rate": 32.5,
            "fee": "",
            "tax": 0,
            "actual_twd_amount": "",
            "margin_ratio": "",
            "self_funded_amount": "",
            "loan_amount": "",
            "interest_rate": "",
            "collateral_haircut": "",
            "note": "美股複委託買進範例",
        },
        {
            "account_name": "元大台股主帳戶",
            "trade_date": "2025-07-10",
            "tx_type": "CASH_DIVIDEND",
            "market": "TW",
            "symbol": "2330",
            "name": "台積電",
            "is_etf": "false",
            "quantity": 1,
            "price": 9000,
            "currency": "TWD",
            "fx_rate": 1,
            "fee": 0,
            "tax": 0,
            "actual_twd_amount": 9000,
            "margin_ratio": "",
            "self_funded_amount": "",
            "loan_amount": "",
            "interest_rate": "",
            "collateral_haircut": "",
            "note": "現金股利範例（price 填稅前股利總額、tax 填預扣稅）",
        },
    ]
    df = pd.DataFrame(sample_rows, columns=TEMPLATE_COLUMNS)
    buf = io.StringIO()
    df.to_csv(buf, index=False)
    return buf.getvalue().encode("utf-8-sig")


def generate_template_xlsx() -> bytes:
    csv_bytes = generate_template_csv()
    df = pd.read_csv(io.BytesIO(csv_bytes))
    buf = io.BytesIO()
    with pd.ExcelWriter(buf, engine="openpyxl") as writer:
        df.to_excel(writer, index=False, sheet_name="Transactions")
    return buf.getvalue()


def _parse_optional_float(val: object) -> Optional[float]:
    if val is None or (isinstance(val, float) and pd.isna(val)):
        return None
    s = str(val).strip()
    if s == "" or s.lower() == "nan":
        return None
    return float(s.replace(",", ""))


def _parse_bool(val: object) -> bool:
    if val is None or (isinstance(val, float) and pd.isna(val)):
        return False
    return str(val).strip().lower() in ("true", "1", "yes", "y", "是")


def _parse_date(val: object) -> Optional[date]:
    if val is None or (isinstance(val, float) and pd.isna(val)):
        return None
    if isinstance(val, datetime):
        return val.date()
    if isinstance(val, date):
        return val
    s = str(val).strip()
    if not s:
        return None
    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y.%m.%d", "%m/%d/%Y"):
        try:
            return datetime.strptime(s, fmt).date()
        except ValueError:
            continue
    try:
        return pd.to_datetime(s).date()
    except Exception:
        return None


def parse_upload_dataframe(file_bytes: bytes, filename: str) -> pd.DataFrame:
    lower = filename.lower()
    if lower.endswith(".xlsx") or lower.endswith(".xls"):
        df = pd.read_excel(io.BytesIO(file_bytes), dtype=str)
    else:
        try:
            df = pd.read_csv(io.BytesIO(file_bytes), encoding="utf-8-sig", dtype=str)
        except UnicodeDecodeError:
            df = pd.read_csv(io.BytesIO(file_bytes), encoding="cp950", dtype=str)
    df.columns = [str(c).strip().lower() for c in df.columns]
    return df


def validate_import_rows(
    df: pd.DataFrame,
    accounts_by_name: Dict[str, AccountConfig],
    default_account: Optional[AccountConfig] = None,
) -> ImportPreviewResponse:
    rows_out: List[ImportRowPreview] = []
    valid_count = 0
    invalid_count = 0

    for idx, raw in df.iterrows():
        row_num = int(idx) + 2  # 1-based header + 1
        errors: List[str] = []

        acct_name = str(raw.get("account_name", "") or "").strip()
        if acct_name.lower() == "nan":
            acct_name = ""
        if acct_name:
            acct = accounts_by_name.get(acct_name)
        elif default_account is not None:
            acct = default_account
            acct_name = default_account.name
        else:
            acct = None
            errors.append("缺少 account_name（帳戶名稱）")

        trade_date = _parse_date(raw.get("trade_date"))
        if trade_date is None:
            errors.append("trade_date 日期格式無效（請用 YYYY-MM-DD）")

        tx_type = str(raw.get("tx_type", "") or "").strip().upper()
        if tx_type not in VALID_TX_TYPES:
            errors.append(f"不支援的 tx_type：{tx_type}")

        market = str(raw.get("market", "TW") or "TW").strip().upper()
        if market not in ("TW", "US"):
            errors.append(f"market 必須為 TW 或 US（收到：{market}）")

        symbol = normalize_symbol(str(raw.get("symbol", "") or ""))
        if not symbol:
            errors.append("缺少 symbol（股票代號）")

        name = str(raw.get("name", "") or "").strip()
        if name.lower() == "nan":
            name = ""
        is_etf = _parse_bool(raw.get("is_etf"))

        try:
            quantity = _parse_optional_float(raw.get("quantity")) or 0.0
        except ValueError:
            quantity = 0.0
            errors.append("quantity 必須為數字")

        try:
            price = _parse_optional_float(raw.get("price")) or 0.0
        except ValueError:
            price = 0.0
            errors.append("price 必須為數字")

        currency = str(raw.get("currency", "USD" if market == "US" else "TWD") or "").strip().upper()
        if currency not in ("TWD", "USD"):
            currency = "USD" if market == "US" else "TWD"

        fx_auto = False
        try:
            fx_rate = _parse_optional_float(raw.get("fx_rate"))
            if fx_rate is None:
                if currency == "USD":
                    fx_rate = 32.0
                    fx_auto = True
                else:
                    fx_rate = 1.0
            elif fx_rate <= 0:
                errors.append("fx_rate 必須大於 0")
                fx_rate = 1.0 if currency == "TWD" else 32.0
        except ValueError:
            fx_rate = 1.0
            errors.append("fx_rate 必須為大於 0 的數字")

        try:
            fee = _parse_optional_float(raw.get("fee"))
            tax = _parse_optional_float(raw.get("tax"))
            actual_twd = _parse_optional_float(raw.get("actual_twd_amount"))
            margin_ratio = _parse_optional_float(raw.get("margin_ratio"))
            self_funded = _parse_optional_float(raw.get("self_funded_amount"))
            loan_amount = _parse_optional_float(raw.get("loan_amount"))
            interest_rate = _parse_optional_float(raw.get("interest_rate"))
            haircut = _parse_optional_float(raw.get("collateral_haircut"))
        except ValueError:
            fee = tax = actual_twd = margin_ratio = self_funded = loan_amount = interest_rate = haircut = None
            errors.append("數值欄位格式錯誤（fee/tax/loan_amount/interest_rate 等）")

        tax_explicit = tax

        # Normalize percentage inputs (e.g. 6.25 -> 0.0625, 70 -> 0.70, 60 -> 0.60)
        if interest_rate is not None and interest_rate > 1.0:
            interest_rate = interest_rate / 100.0
        if haircut is not None and haircut > 1.0:
            haircut = haircut / 100.0
        if margin_ratio is not None and margin_ratio > 1.0:
            margin_ratio = margin_ratio / 100.0

        # Non-negative guards
        if price < 0:
            errors.append("price 不可為負數")
        if fee is not None and fee < 0:
            errors.append("fee 不可為負數")
        if tax is not None and tax < 0:
            errors.append("tax 不可為負數")
        if actual_twd is not None and actual_twd < 0:
            errors.append("actual_twd_amount 不可為負數")
        if loan_amount is not None and loan_amount < 0:
            errors.append("loan_amount 不可為負數")
        if interest_rate is not None and (interest_rate < 0 or interest_rate > 1.0):
            errors.append("interest_rate 必須介於 0 與 100% 之間")
        if haircut is not None and (haircut < 0 or haircut > 1.0):
            errors.append("collateral_haircut 必須介於 0 與 100% 之間")
        if margin_ratio is not None and (margin_ratio < 0 or margin_ratio > 1.0):
            errors.append("margin_ratio 必須介於 0 與 100% 之間")

        target_sym_raw = raw.get("target_symbol", "")
        target_symbol = (
            normalize_symbol(str(target_sym_raw))
            if (target_sym_raw is not None and not (isinstance(target_sym_raw, float) and pd.isna(target_sym_raw)) and str(target_sym_raw).strip() and str(target_sym_raw).strip().lower() != "nan")
            else None
        )
        target_name_raw = raw.get("target_name", "")
        target_name = (
            str(target_name_raw).strip()
            if (target_name_raw is not None and not (isinstance(target_name_raw, float) and pd.isna(target_name_raw)) and str(target_name_raw).strip().lower() != "nan")
            else None
        )

        note_raw = raw.get("note", "")
        note = "" if (note_raw is None or (isinstance(note_raw, float) and pd.isna(note_raw))) else str(note_raw).strip()

        record_kind = "DIVIDEND" if tx_type in ("CASH_DIVIDEND", "STOCK_DIVIDEND") else "TRANSACTION"

        if record_kind == "TRANSACTION":
            if not (tx_type == "PLEDGE_RELEASE" and quantity == 0 and (loan_amount or 0.0) > 0):
                if quantity <= 0:
                    errors.append("交易股數 quantity 必須大於 0")
            if tx_type in ("BUY", "SELL", "MARGIN_BUY", "MARGIN_SELL") and price <= 0:
                errors.append(f"{tx_type} 的成交價 price 必須大於 0")
            if tx_type == "PLEDGE_SET" and (loan_amount is None or loan_amount <= 0):
                errors.append("股票質押 PLEDGE_SET 必須填寫 loan_amount（質押借款金額）")
            if tx_type == "MERGER_SWAP" and not target_symbol:
                errors.append("併購換股 MERGER_SWAP 必須填寫 target_symbol（目標股票代號）")
            if acct is not None and tx_type in ("BUY", "SELL", "MARGIN_BUY", "MARGIN_SELL"):
                calc_fee, calc_tax = calculate_fee_and_tax(acct, tx_type, market, quantity, price, is_etf)
                if fee is None or (fee <= 0 and calc_fee > 0):
                    fee = calc_fee
                if tax is None or (market == "TW" and tx_type in ("SELL", "MARGIN_SELL") and tax <= 0 and calc_tax > 0):
                    tax = calc_tax
            else:
                fee = fee or 0.0
                tax = tax or 0.0
        else:
            if tx_type == "CASH_DIVIDEND":
                gross = price if price > 0 else (actual_twd or 0.0)
                if gross <= 0:
                    errors.append("CASH_DIVIDEND 請在 price 或 actual_twd_amount 填寫股利金額")
                if tax is None:
                    tax = round(gross * (acct.us_dividend_tax_rate if (acct and market == "US") else 0.0), 2)
                fee = 0.0
            else:
                if quantity <= 0:
                    errors.append("STOCK_DIVIDEND 請在 quantity 填寫配股股數")
                fee = 0.0
                tax = 0.0

        if acct_name and acct is None:
            # Note: allow auto-creating missing accounts only if user wants, or flag warning.
            # Flagging missing account is safer and clearer in preview; we'll provide an option to auto-create.
            errors.append(f"找不到帳戶「{acct_name}」（請先於系統設定建立同名帳戶，或勾選自動建立缺失帳戶）")

        parsed_data: Dict[str, object] = {
            "account_name": acct_name,
            "account_id": acct.id if acct else None,
            "trade_date": trade_date.isoformat() if trade_date else "",
            "tx_type": tx_type,
            "market": market,
            "symbol": symbol,
            "name": name or symbol,
            "is_etf": is_etf,
            "quantity": quantity,
            "price": price,
            "currency": currency,
            "fx_rate": fx_rate,
            "fx_auto": fx_auto,
            "fee": fee or 0.0,
            "tax": tax or 0.0,
            "tax_explicit": tax_explicit,
            "actual_twd_amount": actual_twd,
            "margin_ratio": margin_ratio,
            "self_funded_amount": self_funded,
            "loan_amount": loan_amount,
            "interest_rate": interest_rate,
            "collateral_haircut": haircut,
            "target_symbol": target_symbol,
            "target_name": target_name,
            "note": note,
        }

        if errors:
            invalid_count += 1
        else:
            valid_count += 1

        rows_out.append(
            ImportRowPreview(
                row_number=row_num,
                record_kind=record_kind,
                data=parsed_data,
                errors=errors,
            )
        )

    return ImportPreviewResponse(
        total_rows=len(rows_out),
        valid_rows=valid_count,
        invalid_rows=invalid_count,
        rows=rows_out,
    )
