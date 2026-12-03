"""
Multi-Format AI Table & Document Reader + Auto-Converter.

Supports a wide variety of real-world brokerage & portfolio data sources (single or multi-file batch):
- Excel workbooks (.xlsx / .xls) — reads ALL non-empty worksheets + detects Taiwan broker HTML-as-XLS exports
- CSV / TSV / TXT (auto-detects UTF-8, Big5/CP950, GBK & delimiters)
- HTML tables (.html / .htm) exported from broker web portals
- JSON files (.json) — array of trade objects or backup objects ({transactions, dividends})
- PDF statements (.pdf) — native multimodal Document understanding on Gemini + pypdf text extraction
- Images / Screenshots (.png / .jpg / .jpeg / .webp / .gif / .bmp) — phone/broker screenshots & clipboard pastes
- Pasted raw text / Markdown tables / free-form trade notes

AI Backends (Bring Your Own API Key):
1. Google Gemini (`google-genai` Interactions API + Structured Output + native Image/PDF multimodal)
2. OpenAI / OpenAI-Compatible API (OpenAI, OpenRouter, DeepSeek, Groq, Ollama, custom base URL)
3. Built-in Smart Rule Engine fallback for structured/tabular files when no AI API key is configured.
"""

from __future__ import annotations

import base64
import csv
import io
import json
import logging
import mimetypes
import re
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Dict, List, Optional, Tuple

import httpx
import pandas as pd
from bs4 import BeautifulSoup
from pydantic import BaseModel, Field

from app.schemas import AIConvertedRow, AIParseResponse
from app.services.accounting import AccountConfig, calculate_fee_and_tax, normalize_symbol

logger = logging.getLogger(__name__)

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
    "CASH_DIVIDEND",
    "STOCK_DIVIDEND",
}

US_KNOWN_ETFS = {"QQQ", "VOO", "VTI", "SPY", "IVV", "VT", "SOXX", "SMH", "TQQQ", "SCHD", "TLT", "BND"}

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".heic", ".heif"}

STANDARD_EXPORT_COLUMNS = [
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


@dataclass
class UploadItem:
    filename: str
    content: bytes
    content_type: str = ""


@dataclass
class ExtractedInputs:
    dataframes: List[Tuple[str, pd.DataFrame]]
    text_sections: List[Tuple[str, str]]
    image_attachments: List[Tuple[str, str, bytes]]  # (label, mime_type, bytes)
    pdf_attachments: List[Tuple[str, bytes]]         # (label, bytes)
    detected_sources: List[str]


# ===== Pydantic Structured Output Schema for AI =====
class _AIRow(BaseModel):
    trade_date: str = Field(description="ISO date YYYY-MM-DD. Convert ROC Taiwan years like 114/03/15 to 2025-03-15.")
    tx_type: str = Field(
        description="One of: BUY, SELL, MARGIN_BUY, MARGIN_SELL, MARGIN_REPAY, COLLATERAL_SET, COLLATERAL_RELEASE, PLEDGE_SET, PLEDGE_RELEASE, CASH_DIVIDEND, STOCK_DIVIDEND"
    )
    market: str = Field(description="TW for Taiwan stocks/ETFs (numeric tickers like 2330, 0050, 00679B), US for US stocks/ETFs (letter tickers like NVDA, AAPL, QQQ).")
    symbol: str = Field(description="Ticker symbol only, e.g. 2330, 0050, NVDA, AAPL. Strip stock name and .TW suffix if Taiwan numeric.")
    name: str = Field(default="", description="Stock display name if present, e.g. 台積電, NVIDIA.")
    is_etf: bool = Field(default=False, description="True if Taiwan ETF (usually starts with 00) or known US ETF.")
    quantity: float = Field(description="Number of shares (NOT lots; if table specifies 張數/lots for TW stock, multiply by 1000). For CASH_DIVIDEND use 1.")
    price: float = Field(default=0.0, description="Unit trade price in native currency. For CASH_DIVIDEND put gross dividend amount here.")
    currency: str = Field(description="TWD for TW market, USD for US market.")
    fx_rate: float = Field(default=1.0, description="USD/TWD exchange rate. Use 1.0 for TWD.")
    fee: Optional[float] = Field(default=None, description="Brokerage fee in native currency, or null if not listed.")
    tax: Optional[float] = Field(default=None, description="Securities transaction tax or dividend withholding tax, or null if not listed.")
    actual_twd_amount: Optional[float] = Field(default=None, description="Actual net TWD settlement amount if explicitly given, else null.")
    margin_ratio: Optional[float] = Field(default=None, description="Margin ratio e.g. 0.6 for MARGIN_BUY if given, else null.")
    self_funded_amount: Optional[float] = Field(default=None, description="Self-funded TWD amount for MARGIN_BUY if given, else null.")
    loan_amount: Optional[float] = Field(default=None, description="Margin or pledge loan amount in TWD if given, else null.")
    interest_rate: Optional[float] = Field(default=None, description="Annual interest rate as decimal (e.g. 0.0625 for 6.25%) if given, else null.")
    collateral_haircut: Optional[float] = Field(default=None, description="Collateral haircut decimal (e.g. 0.70) for COLLATERAL_SET if given, else null.")
    note: str = Field(default="", description="Optional note or remark.")


class _AIParsedTable(BaseModel):
    summary: str = Field(description="Brief Traditional Chinese summary describing the detected sources/formats and conversions performed.")
    rows: List[_AIRow] = Field(description="List of converted transaction and dividend rows, skipping totals/headers/blank rows.")


# ===== Shared Parsing Helpers =====
def _split_symbol_and_name(raw: str) -> Tuple[str, str]:
    text = str(raw or "").strip()
    if not text or text.lower() == "nan":
        return "", ""
    m = re.match(r"^(.+?)\s*[\(\[（【]([A-Za-z0-9\.\-]+)[\)\]）】]\s*$", text)
    if m:
        return m.group(2).strip().upper(), m.group(1).strip()
    m = re.match(r"^([0-9]{4,6}[A-Za-z]?(?:\.TWO?)?|[A-Za-z]{1,6}(?:\.[A-Za-z]{1,2})?)[\s\-—:：/]+(.+)$", text)
    if m:
        return m.group(1).strip().upper(), m.group(2).strip()
    if re.match(r"^[0-9]{4,6}[A-Za-z]?(?:\.TWO?)?$", text) or re.match(r"^[A-Za-z]{1,6}(?:\.[A-Za-z]{1,2})?$", text):
        return text.upper(), ""
    return text.upper(), text


def _infer_market_currency_etf(symbol: str, market_hint: str = "", currency_hint: str = "") -> Tuple[str, str, bool]:
    sym = normalize_symbol(symbol)
    base = sym.replace(".TWO", "").replace(".TW", "")
    is_tw_code = bool(re.match(r"^[0-9]{4,6}[A-Za-z]?$", base))

    if market_hint.upper() in ("TW", "US"):
        market = market_hint.upper()
    elif sym.endswith(".TW") or sym.endswith(".TWO") or is_tw_code:
        market = "TW"
    else:
        market = "US"

    if currency_hint.upper() in ("TWD", "USD"):
        currency = currency_hint.upper()
    else:
        currency = "USD" if market == "US" else "TWD"

    is_etf = (market == "TW" and base.startswith("00")) or (market == "US" and base in US_KNOWN_ETFS)
    return market, currency, is_etf


def _parse_any_date(val: object) -> Optional[str]:
    if val is None or (isinstance(val, float) and pd.isna(val)):
        return None
    if isinstance(val, datetime):
        return val.date().isoformat()
    if isinstance(val, date):
        return val.isoformat()
    s = str(val).strip()
    if not s or s.lower() == "nan":
        return None

    m = re.match(r"^(\d{2,3})[/\-\.年](\d{1,2})[/\-\.月](\d{1,2})日?$", s)
    if m:
        roc_y = int(m.group(1))
        if 50 <= roc_y <= 200:
            try:
                return date(roc_y + 1911, int(m.group(2)), int(m.group(3))).isoformat()
            except ValueError:
                pass

    if re.match(r"^\d{8}$", s):
        try:
            return date(int(s[:4]), int(s[4:6]), int(s[6:8])).isoformat()
        except ValueError:
            pass

    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y.%m.%d", "%m/%d/%Y", "%Y年%m月%d日"):
        try:
            return datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            continue

    try:
        return pd.to_datetime(s).date().isoformat()
    except Exception:
        return None


def _parse_number(val: object) -> Optional[float]:
    if val is None or (isinstance(val, float) and pd.isna(val)):
        return None
    s = str(val).strip()
    if not s or s.lower() in ("nan", "-", "--", "none", "null"):
        return None
    neg = s.startswith("(") and s.endswith(")")
    cleaned = re.sub(r"[,NT\$US￥元股張\s\(\)]", "", s, flags=re.IGNORECASE)
    if not cleaned:
        return None
    try:
        num = float(cleaned)
        return -abs(num) if neg else num
    except ValueError:
        return None


def _map_tx_type(raw: str, allow_default: bool = True) -> str:
    """
    Accurately classify Chinese & English trade action strings into system tx_type.
    Handles compound two-column strings like "融資 賣出", "現股 買進", single-letter "B"/"S",
    and natural language Chinese verbs ("賣掉", "出清", "減碼", "獲利了結", "加碼", etc.).
    """
    s = str(raw or "").strip().upper()
    if not s or s == "NAN":
        return "BUY" if allow_default else ""
    if s in VALID_TX_TYPES:
        return s

    # Exact single-token abbreviations
    tokens = [t for t in re.split(r"[\s/,|()（）\[\]\-]+", s) if t]
    token_set = set(tokens)

    # Check margin context first (works for "資賣", "資 買", "融資 賣出", "信用買進", "融資 S", etc.)
    is_margin = (
        ("融資" in s)
        or ("資買" in s)
        or ("資賣" in s)
        or ("信用" in s)
        or ("MARGIN" in s)
        or ("資" in token_set)
    )
    is_sell_hint = (
        ("S" in token_set)
        or any(
            kw in s
            for kw in (
                "賣出", "賣掉", "賣回", "現賣", "資賣", "沖賣", "當沖賣", "零股賣", "盤中零股賣",
                "賣", "售出", "售", "出清", "出貨", "減碼", "停利", "停損", "獲利了結", "了結",
                "處分", "贖回", "平倉賣", "SELL", "SOLD", "SHORT",
            )
        )
    )
    is_buy_hint = (
        ("B" in token_set)
        or any(
            kw in s
            for kw in (
                "買進", "買入", "現買", "資買", "沖買", "當沖買", "零股買", "盤中零股買",
                "買", "購入", "加碼", "建倉", "進場", "申購", "BUY", "BOUGHT", "PURCHASE",
            )
        )
    )

    # Specific non-buy/sell events first
    specific_rules = [
        ("融資現償", "MARGIN_REPAY"),
        ("現償", "MARGIN_REPAY"),
        ("償還融資", "MARGIN_REPAY"),
        ("解除抵繳", "COLLATERAL_RELEASE"),
        ("抵繳解除", "COLLATERAL_RELEASE"),
        ("退抵繳", "COLLATERAL_RELEASE"),
        ("抵繳", "COLLATERAL_SET"),
        ("擔保品", "COLLATERAL_SET"),
        ("解質", "PLEDGE_RELEASE"),
        ("質押解除", "PLEDGE_RELEASE"),
        ("質押", "PLEDGE_SET"),
        ("股票股利", "STOCK_DIVIDEND"),
        ("配股", "STOCK_DIVIDEND"),
        ("盈餘轉增資", "STOCK_DIVIDEND"),
        ("STOCK DIV", "STOCK_DIVIDEND"),
        ("現金股利", "CASH_DIVIDEND"),
        ("配息", "CASH_DIVIDEND"),
        ("除息", "CASH_DIVIDEND"),
        ("股利", "CASH_DIVIDEND"),
        ("股息", "CASH_DIVIDEND"),
        ("DIVIDEND", "CASH_DIVIDEND"),
        ("DIV", "CASH_DIVIDEND"),
    ]
    for kw, target in specific_rules:
        if kw in s:
            return target

    # Margin buy vs margin sell (check SELL before BUY to avoid accidental BUY bias)
    if is_margin:
        if is_sell_hint and not is_buy_hint:
            return "MARGIN_SELL"
        if is_buy_hint and not is_sell_hint:
            return "MARGIN_BUY"
        if is_sell_hint:
            return "MARGIN_SELL"
        if is_buy_hint:
            return "MARGIN_BUY"
        if allow_default:
            return "MARGIN_BUY"
        return ""

    # Cash sell vs cash buy
    if is_sell_hint and not is_buy_hint:
        return "SELL"
    if is_buy_hint and not is_sell_hint:
        return "BUY"
    if is_sell_hint:
        return "SELL"
    if is_buy_hint:
        return "BUY"

    return "BUY" if allow_default else ""


def _decode_bytes(raw: bytes) -> str:
    for enc in ("utf-8-sig", "utf-8", "cp950", "big5", "gbk", "latin1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


HEADER_KEYWORDS = (
    "日期", "date", "代號", "股票", "標的", "股名", "symbol", "ticker", "商品",
    "股數", "數量", "張數", "qty", "quantity", "shares", "單價", "價格", "成交價", "price",
    "買賣", "交易", "類別", "type", "action", "side", "手續費", "fee", "稅", "tax",
)


def _promote_header_row(df: pd.DataFrame) -> pd.DataFrame:
    if df.empty:
        return df
    best_idx = -1
    best_score = 0
    scan_limit = min(12, len(df))
    for i in range(scan_limit):
        row_vals = [str(v).strip().lower() for v in df.iloc[i].tolist() if pd.notna(v)]
        if not row_vals:
            continue
        # A row whose first non-empty cell is already a trade date is a data row, not a header row
        if _parse_any_date(row_vals[0]) is not None:
            continue
        score = sum(2 for cell in row_vals if any(kw in cell for kw in HEADER_KEYWORDS))
        if score > best_score:
            best_score = score
            best_idx = i

    if best_idx >= 0 and best_score > 0:
        headers = [str(v).strip() if pd.notna(v) else f"col_{idx}" for idx, v in enumerate(df.iloc[best_idx].tolist())]
        out = df.iloc[best_idx + 1 :].copy()
        out.columns = headers
        return out.dropna(how="all").reset_index(drop=True)

    # No recognizable header row (likely headerless free-form text) -> return empty DF so freeform parser handles all lines
    if _parse_any_date(str(df.iloc[0, 0]).strip()) is not None:
        return pd.DataFrame()

    headers = [str(v).strip() if pd.notna(v) else f"col_{idx}" for idx, v in enumerate(df.iloc[0].tolist())]
    out = df.iloc[1:].copy()
    out.columns = headers
    return out.dropna(how="all").reset_index(drop=True)


def _extract_html_tables(html_text: str) -> List[pd.DataFrame]:
    soup = BeautifulSoup(html_text, "html.parser")
    dfs: List[pd.DataFrame] = []
    for table in soup.find_all("table"):
        rows: List[List[str]] = []
        for tr in table.find_all("tr"):
            cells = [c.get_text(" ", strip=True) for c in tr.find_all(["th", "td"])]
            if any(cells):
                rows.append(cells)
        if len(rows) >= 2:
            max_len = max(len(r) for r in rows)
            padded = [r + [""] * (max_len - len(r)) for r in rows]
            dfs.append(_promote_header_row(pd.DataFrame(padded)))
    return dfs


def _extract_json_dataframes(raw_text: str) -> List[pd.DataFrame]:
    obj = json.loads(raw_text)
    dfs: List[pd.DataFrame] = []
    if isinstance(obj, list) and obj and isinstance(obj[0], dict):
        dfs.append(pd.DataFrame(obj))
    elif isinstance(obj, dict):
        for key in ("transactions", "trades", "records", "rows", "data", "items"):
            val = obj.get(key)
            if isinstance(val, list) and val and isinstance(val[0], dict):
                dfs.append(pd.DataFrame(val))
        divs = obj.get("dividends")
        if isinstance(divs, list) and divs and isinstance(divs[0], dict):
            div_rows = []
            for d in divs:
                item = dict(d)
                dtype = str(item.get("dividend_type", "CASH")).upper()
                item.setdefault("tx_type", "STOCK_DIVIDEND" if dtype == "STOCK" else "CASH_DIVIDEND")
                if "pay_date" in item and "trade_date" not in item:
                    item["trade_date"] = item["pay_date"]
                if dtype == "CASH" and "gross_amount" in item and "price" not in item:
                    item["price"] = item["gross_amount"]
                    item.setdefault("quantity", 1)
                elif dtype == "STOCK" and "stock_shares" in item and "quantity" not in item:
                    item["quantity"] = item["stock_shares"]
                div_rows.append(item)
            dfs.append(pd.DataFrame(div_rows))
    return dfs


def _extract_pdf_text(pdf_bytes: bytes) -> str:
    try:
        from pypdf import PdfReader

        reader = PdfReader(io.BytesIO(pdf_bytes))
        pages = [page.extract_text() or "" for page in reader.pages]
        return "\n\n--- Page Break ---\n\n".join(p.strip() for p in pages if p.strip())
    except Exception as exc:
        logger.debug("pypdf text extraction failed: %s", exc)
        return ""


def _extract_single_file(item: UploadItem, acc: ExtractedInputs) -> None:
    fname = item.filename or "upload"
    lower = fname.lower()
    ext = "." + lower.rsplit(".", 1)[-1] if "." in lower else ""
    mime = (item.content_type or mimetypes.guess_type(fname)[0] or "").lower()

    # 1. Image / Screenshot
    if ext in IMAGE_EXTS or mime.startswith("image/"):
        effective_mime = mime if mime.startswith("image/") else (
            "image/jpeg" if ext in (".jpg", ".jpeg") else
            "image/webp" if ext == ".webp" else
            "image/gif" if ext == ".gif" else
            "image/png"
        )
        acc.image_attachments.append((fname, effective_mime, item.content))
        acc.detected_sources.append(f"圖片截圖 ({fname})")
        return

    # 2. PDF Statement
    if ext == ".pdf" or mime == "application/pdf" or item.content[:4] == b"%PDF":
        acc.pdf_attachments.append((fname, item.content))
        pdf_text = _extract_pdf_text(item.content)
        if pdf_text:
            acc.text_sections.append((f"PDF 文字內容: {fname}", pdf_text))
        acc.detected_sources.append(f"PDF 報表 ({fname})")
        return

    # 3. JSON
    if ext == ".json" or mime == "application/json":
        text = _decode_bytes(item.content)
        try:
            dfs = _extract_json_dataframes(text)
            for idx, df in enumerate(dfs):
                acc.dataframes.append((f"{fname}#{idx+1}", df))
        except Exception:
            pass
        acc.text_sections.append((f"JSON: {fname}", text))
        acc.detected_sources.append(f"JSON ({fname})")
        return

    # 4. HTML (or Taiwan broker HTML-disguised .xls)
    head_sniff = item.content[:512].lower()
    is_html_payload = ext in (".html", ".htm") or b"<html" in head_sniff or b"<table" in head_sniff
    if is_html_payload:
        text = _decode_bytes(item.content)
        dfs = _extract_html_tables(text)
        if dfs:
            for idx, df in enumerate(dfs):
                label = f"{fname} 表格{idx+1}"
                acc.dataframes.append((label, df))
                buf = io.StringIO()
                df.to_csv(buf, index=False)
                acc.text_sections.append((label, buf.getvalue()))
            acc.detected_sources.append(f"HTML 券商報表 ({fname}, {len(dfs)} 表)")
        else:
            acc.text_sections.append((fname, BeautifulSoup(text, "html.parser").get_text("\n", strip=True)))
            acc.detected_sources.append(f"HTML 文字 ({fname})")
        return

    # 5. Multi-sheet Excel (.xlsx / .xls)
    if ext in (".xlsx", ".xls"):
        try:
            sheets = pd.read_excel(io.BytesIO(item.content), sheet_name=None, header=None, dtype=str)
            sheet_count = 0
            for sheet_name, raw_df in sheets.items():
                if raw_df is None or raw_df.dropna(how="all").empty:
                    continue
                clean_df = _promote_header_row(raw_df)
                if clean_df.empty:
                    continue
                label = f"{fname} [{sheet_name}]"
                acc.dataframes.append((label, clean_df))
                buf = io.StringIO()
                clean_df.to_csv(buf, index=False)
                acc.text_sections.append((label, buf.getvalue()))
                sheet_count += 1
            if sheet_count > 0:
                acc.detected_sources.append(f"Excel 多工作表 ({fname}, {sheet_count} 頁)")
                return
        except Exception as exc:
            logger.debug("Excel read failed for %s, falling back to text/CSV: %s", fname, exc)

    # 6. CSV / TSV / TXT fallback
    text = _decode_bytes(item.content)
    try:
        df_raw = pd.read_csv(io.StringIO(text), header=None, dtype=str)
        if df_raw.shape[1] == 1 and ("\t" in text or ";" in text or "|" in text):
            df_raw = pd.read_csv(io.StringIO(text), sep=None, engine="python", header=None, dtype=str)
        clean_df = _promote_header_row(df_raw)
        if not clean_df.empty:
            acc.dataframes.append((fname, clean_df))
    except Exception:
        pass
    acc.text_sections.append((fname, text))
    acc.detected_sources.append(f"文字/表格檔 ({fname})")


def _extract_all_inputs(items: List[UploadItem], raw_text: Optional[str]) -> ExtractedInputs:
    acc = ExtractedInputs(
        dataframes=[],
        text_sections=[],
        image_attachments=[],
        pdf_attachments=[],
        detected_sources=[],
    )

    for item in items:
        if item.content:
            _extract_single_file(item, acc)

    if raw_text and raw_text.strip():
        text = raw_text.strip()
        # Support pasted Markdown table (`| a | b |`) or TSV/CSV
        if text.startswith("{") or text.startswith("["):
            try:
                dfs = _extract_json_dataframes(text)
                for idx, df in enumerate(dfs):
                    acc.dataframes.append((f"貼上 JSON #{idx+1}", df))
            except Exception:
                pass
        elif "<table" in text.lower():
            for idx, df in enumerate(_extract_html_tables(text)):
                acc.dataframes.append((f"貼上 HTML 表格 #{idx+1}", df))
        else:
            lines = [ln for ln in text.splitlines() if ln.strip() and not re.match(r"^\|?[\s\-:|]+\|?$", ln.strip())]
            cleaned = "\n".join(ln.strip().strip("|") for ln in lines)
            sample = "\n".join(lines[:5])
            sep = "\t" if "\t" in sample else ("|" if "|" in sample else ("," if "," in sample else r"\s+"))
            try:
                df_raw = pd.read_csv(io.StringIO(cleaned), sep=sep, engine="python", header=None, dtype=str)
                if df_raw.shape[1] >= 2:
                    acc.dataframes.append(("貼上文字表格", _promote_header_row(df_raw)))
            except Exception:
                pass
        acc.text_sections.append(("貼上文字內容", text))
        acc.detected_sources.append("貼上文字/表格")

    if not acc.detected_sources:
        raise ValueError("請上傳檔案（CSV / Excel / PDF / 圖片截圖 / JSON / HTML）或貼上文字內容")

    return acc


# ===== Built-in Smart Rule Engine =====
# IMPORTANT: Keep `side` (買賣別 / 方向 / Side) SEPARATE from `trade_category` (交易別 / 委託別 / 類別)
# so Taiwan broker statements that split "交易別=現股/融資" and "買賣別=買進/賣出" into two columns
# NEVER drop the buy/sell direction!
COLUMN_ALIASES: Dict[str, List[str]] = {
    "trade_date": ["trade_date", "pay_date", "成交日期", "交易日期", "交易日", "交割日期", "發放日", "除息日", "日期", "date", "time"],
    "side": ["買賣別", "買賣", "買賣方向", "方向", "動作", "buy/sell", "b/s", "side", "action", "direction"],
    "trade_category": ["tx_type", "交易別", "交易類型", "委託別", "交易種類", "類別", "種類", "type", "activity", "category"],
    "buy_qty": ["買進股數", "買入股數", "買進數量", "買進張數", "買股數", "buy_qty", "buy qty", "buy shares"],
    "sell_qty": ["賣出股數", "賣出數量", "賣出張數", "賣股數", "sell_qty", "sell qty", "sell shares"],
    "symbol": ["symbol", "ticker", "股票代號", "股號", "代號", "證券代號", "商品代號", "code"],
    "name": ["name", "股票名稱", "股名", "名稱", "證券名稱", "標的名稱", "description"],
    "stock_combined": ["標的", "股票", "商品", "個股", "證券", "stock", "security"],
    "market": ["market", "市場", "交易所", "exchange"],
    "quantity": ["quantity", "qty", "shares", "成交股數", "股數", "股", "數量", "配股", "成交量"],
    "lots": ["張數", "成交張數", "張", "lots"],
    "price": ["price", "成交價", "成交單價", "單價", "均價", "價格", "股價", "unit_price", "cost_price"],
    "currency": ["currency", "幣別", "貨幣"],
    "fx_rate": ["fx_rate", "fx", "匯率", "成交匯率", "入帳匯率", "exchange_rate"],
    "fee": ["fee", "手續費", "佣金", "券商手續費", "commission"],
    "tax": ["tax", "證交稅", "交易稅", "稅金", "預扣稅", "稅額", "withholding"],
    "actual_twd_amount": ["actual_twd_amount", "淨收付", "應收付", "實領金額", "交割金額", "實付金額", "台幣金額", "總金額", "amount", "net_amount"],
    "margin_ratio": ["margin_ratio", "融資成數", "成數"],
    "self_funded_amount": ["self_funded_amount", "自備款"],
    "loan_amount": ["loan_amount", "融資金額", "借款金額", "質押借款", "借款", "loan"],
    "interest_rate": ["interest_rate", "年利率", "利率", "rate"],
    "collateral_haircut": ["collateral_haircut", "抵繳折數", "擔保比率", "折數", "haircut"],
    "is_etf": ["is_etf", "etf"],
    "note": ["note", "備註", "說明", "摘要", "memo", "remark"],
}


def _match_columns(columns: List[str]) -> Dict[str, str]:
    mapping: Dict[str, str] = {}
    used = set()
    lower_cols = [(c, str(c).strip().lower()) for c in columns]

    for target, aliases in COLUMN_ALIASES.items():
        for orig, low in lower_cols:
            if orig in used:
                continue
            if low in aliases:
                mapping[target] = orig
                used.add(orig)
                break

    for target, aliases in COLUMN_ALIASES.items():
        if target in mapping:
            continue
        for orig, low in lower_cols:
            if orig in used:
                continue
            if any(a in low for a in aliases):
                mapping[target] = orig
                used.add(orig)
                break
    return mapping


def _parse_single_dataframe_rules(
    df: pd.DataFrame,
    default_account: AccountConfig,
) -> Tuple[List[AIConvertedRow], Dict[str, str]]:
    col_map = _match_columns(list(df.columns))
    rows: List[AIConvertedRow] = []
    if not col_map:
        return rows, col_map

    for _, raw in df.iterrows():
        row_str = " ".join(str(v) for v in raw.values if pd.notna(v))
        if any(skip in row_str for skip in ("合計", "總計", "小計", "Total", "Summary")):
            continue

        d_raw = raw[col_map["trade_date"]] if "trade_date" in col_map else None
        trade_date = _parse_any_date(d_raw)

        sym_raw = str(raw[col_map["symbol"]]).strip() if "symbol" in col_map and pd.notna(raw[col_map["symbol"]]) else ""
        name_raw = str(raw[col_map["name"]]).strip() if "name" in col_map and pd.notna(raw[col_map["name"]]) else ""
        comb_raw = str(raw[col_map["stock_combined"]]).strip() if "stock_combined" in col_map and pd.notna(raw[col_map["stock_combined"]]) else ""

        if sym_raw:
            s1, n1 = _split_symbol_and_name(sym_raw)
            symbol = s1
            name = name_raw or n1
        elif comb_raw:
            symbol, name = _split_symbol_and_name(comb_raw)
        elif name_raw:
            symbol, name = _split_symbol_and_name(name_raw)
        else:
            symbol, name = "", ""

        if not symbol and not trade_date:
            continue

        # Combine `trade_category` (e.g. 交易別=融資/現股) + `side` (e.g. 買賣別=買進/賣出/B/S)
        cat_raw = str(raw[col_map["trade_category"]]).strip() if "trade_category" in col_map and pd.notna(raw[col_map["trade_category"]]) else ""
        side_raw = str(raw[col_map["side"]]).strip() if "side" in col_map and pd.notna(raw[col_map["side"]]) else ""
        combined_action = " ".join(p for p in (cat_raw, side_raw) if p and p.lower() != "nan")

        tx_type = _map_tx_type(combined_action, allow_default=False)

        mkt_hint = str(raw[col_map["market"]]) if "market" in col_map and pd.notna(raw[col_map["market"]]) else ""
        cur_hint = str(raw[col_map["currency"]]) if "currency" in col_map and pd.notna(raw[col_map["currency"]]) else ""
        market, currency, inferred_etf = _infer_market_currency_etf(symbol, mkt_hint, cur_hint)

        is_etf = inferred_etf
        if "is_etf" in col_map and pd.notna(raw[col_map["is_etf"]]):
            is_etf = str(raw[col_map["is_etf"]]).strip().lower() in ("true", "1", "yes", "y", "是")

        # Handle separate buy_qty / sell_qty columns if present
        buy_q = _parse_number(raw[col_map["buy_qty"]]) if "buy_qty" in col_map else None
        sell_q = _parse_number(raw[col_map["sell_qty"]]) if "sell_qty" in col_map else None
        is_margin_ctx = ("融資" in combined_action) or ("資" in combined_action) or ("MARGIN" in combined_action.upper())

        qty = _parse_number(raw[col_map["quantity"]]) if "quantity" in col_map else None
        if qty is None and "lots" in col_map:
            lots_val = _parse_number(raw[col_map["lots"]])
            if lots_val is not None:
                qty = lots_val * 1000.0 if market == "TW" else lots_val

        if sell_q is not None and abs(sell_q) > 0 and (buy_q is None or abs(buy_q) == 0):
            qty = abs(sell_q) * (1000.0 if ("張" in col_map.get("sell_qty", "") and market == "TW") else 1.0)
            if not tx_type or tx_type in ("BUY", "MARGIN_BUY"):
                tx_type = "MARGIN_SELL" if is_margin_ctx else "SELL"
        elif buy_q is not None and abs(buy_q) > 0 and (sell_q is None or abs(sell_q) == 0):
            qty = abs(buy_q) * (1000.0 if ("張" in col_map.get("buy_qty", "") and market == "TW") else 1.0)
            if not tx_type:
                tx_type = "MARGIN_BUY" if is_margin_ctx else "BUY"

        # Negative quantity indicates SELL
        if qty is not None and qty < 0:
            qty = abs(qty)
            if not tx_type or tx_type == "BUY":
                tx_type = "MARGIN_SELL" if is_margin_ctx else "SELL"

        price = _parse_number(raw[col_map["price"]]) if "price" in col_map else None
        actual_twd_signed = _parse_number(raw[col_map["actual_twd_amount"]]) if "actual_twd_amount" in col_map else None
        actual_twd = abs(actual_twd_signed) if actual_twd_signed is not None else None

        # If tx_type is still ambiguous, scan all row cells (e.g. note/description) and tax/cash-flow clues
        note = str(raw[col_map["note"]]).strip() if "note" in col_map and pd.notna(raw[col_map["note"]]) else ""
        tax = _parse_number(raw[col_map["tax"]]) if "tax" in col_map else None
        if not tx_type:
            # 1) Check note / full row string for explicit Chinese/English buy or sell keywords
            tx_type = _map_tx_type(f"{note} {row_str}", allow_default=False)
        if not tx_type:
            # 2) In TW stock trades, securities transaction tax (證交稅 > 0) ONLY exists on SELL!
            if market == "TW" and tax is not None and abs(tax) > 0:
                tx_type = "MARGIN_SELL" if is_margin_ctx else "SELL"
        if not tx_type and actual_twd_signed is not None:
            # 3) Cash-flow sign heuristic (if signed column has explicit + / -):
            # negative net settlement = cash outflow (BUY), positive = cash inflow (SELL)
            raw_amt_str = str(raw[col_map["actual_twd_amount"]]).strip()
            if raw_amt_str.startswith("+"):
                tx_type = "MARGIN_SELL" if is_margin_ctx else "SELL"
            elif actual_twd_signed < 0:
                tx_type = "MARGIN_BUY" if is_margin_ctx else "BUY"
        if not tx_type:
            tx_type = "MARGIN_BUY" if is_margin_ctx else "BUY"

        quantity = qty or (1.0 if tx_type == "CASH_DIVIDEND" else 0.0)

        if tx_type == "CASH_DIVIDEND" and (price is None or price <= 0) and actual_twd:
            price = actual_twd
        price_val = abs(price) if price is not None else 0.0

        fx_raw = _parse_number(raw[col_map["fx_rate"]]) if "fx_rate" in col_map else None
        fx_rate = fx_raw if (fx_raw is not None and fx_raw > 0) else (1.0 if currency == "TWD" else 0.0)

        fee = _parse_number(raw[col_map["fee"]]) if "fee" in col_map else None
        margin_ratio = _parse_number(raw[col_map["margin_ratio"]]) if "margin_ratio" in col_map else None
        self_funded = _parse_number(raw[col_map["self_funded_amount"]]) if "self_funded_amount" in col_map else None
        loan_amount = _parse_number(raw[col_map["loan_amount"]]) if "loan_amount" in col_map else None
        interest_rate = _parse_number(raw[col_map["interest_rate"]]) if "interest_rate" in col_map else None
        if interest_rate is not None and interest_rate > 1.0:
            interest_rate = interest_rate / 100.0
        haircut = _parse_number(raw[col_map["collateral_haircut"]]) if "collateral_haircut" in col_map else None
        if haircut is not None and haircut > 1.0:
            haircut = haircut / 100.0

        rows.append(
            _finalize_and_validate_row(
                AIConvertedRow(
                    trade_date=trade_date or "",
                    tx_type=tx_type,
                    market=market,  # type: ignore[arg-type]
                    symbol=normalize_symbol(symbol),
                    name=name or normalize_symbol(symbol),
                    is_etf=is_etf,
                    quantity=quantity,
                    price=price_val,
                    currency=currency,  # type: ignore[arg-type]
                    fx_rate=fx_rate,
                    fee=abs(fee) if fee is not None else None,
                    tax=abs(tax) if tax is not None else None,
                    actual_twd_amount=actual_twd,
                    margin_ratio=margin_ratio,
                    self_funded_amount=self_funded,
                    loan_amount=loan_amount,
                    interest_rate=interest_rate,
                    collateral_haircut=haircut,
                    note=note,
                ),
                default_account,
            )
        )
    return rows, col_map


def _parse_freeform_text_lines(
    text: str,
    default_account: AccountConfig,
) -> List[AIConvertedRow]:
    """
    Parse headerless / natural-language pasted trade lines such as:
    - "114/03/10 賣出 2330 台積電 1張 1100元"
    - "2025/04/01 買進 NVDA 10股 @ 120"
    - "2025-05-05 融資賣出 2317 鴻海 2000股 185"
    """
    rows: List[AIConvertedRow] = []
    date_pat = re.compile(r"(\d{2,4}[/\-\.年]\d{1,2}[/\-\.月]\d{1,2}日?)")
    tw_sym_pat = re.compile(r"(?<![0-9.])([0-9]{4,6}[A-Za-z]?)(?![0-9.])")
    us_sym_pat = re.compile(r"\b([A-Z]{2,5})\b")
    us_ignore = {"BUY", "SELL", "SOLD", "BOUGHT", "USD", "TWD", "NTD", "FX", "ETF", "AT", "SHARES", "QTY", "PRICE", "MARGIN"}

    for line in text.splitlines():
        ln = line.strip()
        if not ln or any(skip in ln for skip in ("合計", "總計", "小計")):
            continue

        dm = date_pat.search(ln)
        if not dm:
            continue
        iso_date = _parse_any_date(dm.group(1))
        if not iso_date:
            continue

        rest = (ln[: dm.start()] + " " + ln[dm.end() :]).strip()
        tx_type = _map_tx_type(rest, allow_default=False)
        if not tx_type:
            continue

        # Extract symbol (TW numeric code first, else US uppercase ticker)
        symbol = ""
        name = ""
        tw_m = tw_sym_pat.search(rest)
        if tw_m:
            # Make sure the matched 4-digit number isn't explicitly a quantity/price with unit
            cand = tw_m.group(1)
            after = rest[tw_m.end() : tw_m.end() + 2]
            if not after.startswith(("股", "張", "元", "塊")):
                symbol = cand.upper()
                # Check if Chinese stock name follows right after symbol
                nm = re.match(r"[\s\-:：]*([\u4e00-\u9fffA-Za-z0-9]{2,10})", rest[tw_m.end() :])
                if nm and not any(u in nm.group(1) for u in ("股", "張", "元", "買", "賣")):
                    name = nm.group(1)
        if not symbol:
            for um in us_sym_pat.finditer(rest.upper()):
                if um.group(1) not in us_ignore:
                    symbol = um.group(1)
                    break
        if not symbol:
            continue

        market, currency, is_etf = _infer_market_currency_etf(symbol)

        # Remove symbol from text before scanning quantity & price numbers
        num_scan = re.sub(rf"\b{re.escape(symbol)}\b", " ", rest, count=1, flags=re.IGNORECASE)

        qty = 0.0
        price = 0.0
        fx_rate = 1.0 if currency == "TWD" else 32.2

        # Explicit FX rate like "匯率 32.5" or "FX 32.5"
        fx_m = re.search(r"(?:匯率|fx)\s*[:：=]?\s*([0-9]+(?:\.[0-9]+)?)", num_scan, flags=re.IGNORECASE)
        if fx_m:
            fx_rate = float(fx_m.group(1))
            num_scan = num_scan[: fx_m.start()] + " " + num_scan[fx_m.end() :]

        # Explicit quantity with unit: "2張", "1,000股", "10 shares"
        lot_m = re.search(r"([0-9,]+(?:\.[0-9]+)?)\s*張", num_scan)
        sh_m = re.search(r"([0-9,]+(?:\.[0-9]+)?)\s*(?:股|(?:shares?|sh)\b)", num_scan, flags=re.IGNORECASE)
        if lot_m:
            qty = float(lot_m.group(1).replace(",", "")) * (1000.0 if market == "TW" else 1.0)
            num_scan = num_scan[: lot_m.start()] + " " + num_scan[lot_m.end() :]
        elif sh_m:
            qty = float(sh_m.group(1).replace(",", ""))
            num_scan = num_scan[: sh_m.start()] + " " + num_scan[sh_m.end() :]

        # Explicit price with "@ 135", "$135", "1050元"
        pr_m = re.search(r"(?:[@\$＄]|單價|價格|成交價)\s*([0-9,]+(?:\.[0-9]+)?)|([0-9,]+(?:\.[0-9]+)?)\s*(?:元|塊|USD)", num_scan, flags=re.IGNORECASE)
        if pr_m:
            val_s = pr_m.group(1) or pr_m.group(2)
            price = float(val_s.replace(",", ""))
            num_scan = num_scan[: pr_m.start()] + " " + num_scan[pr_m.end() :]

        # Fallback: remaining bare numbers
        rem_nums = [float(n.replace(",", "")) for n in re.findall(r"[0-9,]+(?:\.[0-9]+)?", num_scan)]
        if qty <= 0 and rem_nums:
            qty = rem_nums.pop(0)
        if price <= 0 and rem_nums:
            price = rem_nums.pop(0)

        if qty <= 0 and tx_type != "CASH_DIVIDEND":
            continue

        rows.append(
            _finalize_and_validate_row(
                AIConvertedRow(
                    trade_date=iso_date,
                    tx_type=tx_type,
                    market=market,  # type: ignore[arg-type]
                    symbol=symbol,
                    name=name or symbol,
                    is_etf=is_etf,
                    quantity=qty if qty > 0 else 1.0,
                    price=price,
                    currency=currency,  # type: ignore[arg-type]
                    fx_rate=fx_rate,
                    note=ln[:80],
                ),
                default_account,
            )
        )
    return rows


def _parse_with_smart_rules(
    extracted: ExtractedInputs,
    default_account: AccountConfig,
) -> Tuple[List[AIConvertedRow], str, List[str]]:
    all_rows: List[AIConvertedRow] = []
    warnings: List[str] = []
    mapped_notes: List[str] = []

    if extracted.image_attachments:
        warnings.append("偵測到圖片截圖，辨識圖片需填入您的 AI API Key（支援 Gemini 或 OpenAI Vision）。")
    if extracted.pdf_attachments and not extracted.dataframes:
        warnings.append("偵測到 PDF 報表，建議填入您的 AI API Key 以精準讀取 PDF 表格欄位。")

    for label, df in extracted.dataframes:
        rows, _col_map = _parse_single_dataframe_rules(df, default_account)
        if rows:
            all_rows.extend(rows)
            mapped_notes.append(f"{label}({len(rows)}筆)")

    # Fallback: if tabular column matching yielded 0 rows, try headerless natural-language line parser
    if not all_rows:
        for label, txt in extracted.text_sections:
            free_rows = _parse_freeform_text_lines(txt, default_account)
            if free_rows:
                all_rows.extend(free_rows)
                mapped_notes.append(f"{label} 逐行辨識({len(free_rows)}筆)")

    if not all_rows and not warnings:
        warnings.append("未能以內建規則辨識此資料格式（例如特殊報表），建議填入您的 AI API Key 啟用 AI 語意解析。")

    summary = (
        f"內建智慧規則已辨識 {len(all_rows)} 筆紀錄（來源：{'、'.join(mapped_notes)}）"
        if mapped_notes
        else "內建規則未解析出標準交易列"
    )
    return all_rows, summary, warnings


# ===== Prompt Builder =====
def _build_ai_prompt(extracted: ExtractedInputs, user_hint: str = "") -> str:
    sections_text = []
    budget = 45000
    for label, txt in extracted.text_sections:
        if budget <= 0:
            break
        chunk = txt[:budget]
        sections_text.append(f"=== 資料來源：{label} ===\n{chunk}")
        budget -= len(chunk)

    combined_text = "\n\n".join(sections_text)
    hint_block = f"\n使用者補充說明：{user_hint.strip()}\n" if user_hint and user_hint.strip() else ""

    return (
        "你是一位精通台灣券商對帳單（元大、富邦、永豐、國泰、凱基、玉山等 App 截圖、PDF、Excel、HTML 匯出）"
        "與海外美股券商報表（Firstrade、IBKR、Charles Schwab、嘉信等）的專業財務資料轉換專家。\n"
        "請綜合讀取使用者提供的所有資料（可能包含多張圖片截圖、PDF 報表、多工作表 Excel、CSV、HTML、JSON 或純文字筆記），"
        "將其中每一筆有效交易或股利事件轉換為統一的標準 JSON 結構。\n\n"
        "【最重要規則 — 精準區分買進與賣出（絕對不可混淆）】：\n"
        "- 請同時檢查「買賣別 / 方向 / 動作」與「交易別 / 委託別」（例如：交易別=現股、買賣別=賣出 → SELL；交易別=融資、買賣別=賣出 → MARGIN_SELL）。\n"
        "- 買進線索：買、買進、買入、現買、資買、零股買、B、Buy、Bought、Purchase、加碼、建倉、進場，或台股券商「淨收付 / 交割金額」為負數（扣款／應付金額）、App 買進標籤（通常為紅色）、股數為正數且證交稅為 0。\n"
        "- 賣出線索：賣、賣出、賣掉、售、現賣、資賣、沖賣、當沖賣、零股賣、S、Sell、Sold、出清、減碼、獲利了結、了結、停利、停損、處分，或台股券商「證交稅 > 0」（台股只有賣出才課證交稅！）、或「淨收付 / 交割金額」為正數（入帳／應收金額）、App 賣出標籤（通常為綠色或藍色）、負股數（如 -1000）或「賣出股數」欄位有值。\n"
        "- 務必逐列核對每一筆的買賣方向，切勿因為前幾筆是買進就把後續賣出誤判為買進！\n\n"
        "其他嚴格轉換規則：\n"
        "1. 自動略過標題橫幅、空列、頁首頁尾、小計/合計/總計列與重複紀錄。\n"
        "2. 日期一律轉為西元 YYYY-MM-DD（民國年如 114/03/15 請加 1911 轉為 2025-03-15）。\n"
        "3. 若表格或截圖標示「張數」而非「股數」，台股請乘以 1000 轉為股數。\n"
        "4. 若股票代號與名稱合在一起（如「2330 台積電」或「台積電(2330)」），請拆開為 symbol='2330' 與 name='台積電'；"
        "若截圖只顯示中文名稱（如「台積電」「鴻海」「元大台灣50」），請自動補上正確台股代號（2330、2317、0050）。\n"
        "5. 數字移除千分位逗號與貨幣符號，輸出的 quantity 與 price 一律為正數。\n"
        "6. tx_type 僅能為：BUY, SELL, MARGIN_BUY, MARGIN_SELL, MARGIN_REPAY, "
        "COLLATERAL_SET, COLLATERAL_RELEASE, PLEDGE_SET, PLEDGE_RELEASE, CASH_DIVIDEND, STOCK_DIVIDEND。\n"
        "7. 美股設 market='US', currency='USD'；台股設 market='TW', currency='TWD', fx_rate=1.0。\n"
        "8. 若原始資料未提供手續費或證交稅（尤其是融資買進／融資賣出／現股買進截圖未顯示手續費欄位，或顯示 0／- 時），fee 與 tax 請務必填 null（切勿填 0），系統會依所選券商折數與低消自動補算。\n"
        "9. 融資買進（MARGIN_BUY）時，actual_twd_amount 請務必填 null（切勿將「自備款／淨收付／應付交割款」填入 actual_twd_amount，自備款請填 self_funded_amount、融資借款請填 loan_amount），否則會蓋掉手續費與總成本計算。\n"
        f"{hint_block}\n"
        + (f"以下是文字與表格資料內容：\n{combined_text}" if combined_text else "請仔細辨識附帶的圖片／PDF 文件中的所有交易紀錄。")
    )


def _normalize_ai_rows(parsed: _AIParsedTable, default_account: AccountConfig) -> List[AIConvertedRow]:
    converted: List[AIConvertedRow] = []
    for r in parsed.rows:
        sym = (
            normalize_symbol(r.symbol).replace(".TW", "")
            if r.market.upper() == "TW" and r.symbol.upper().endswith(".TW")
            else normalize_symbol(r.symbol)
        )
        mkt, cur, inferred_etf = _infer_market_currency_etf(sym, r.market, r.currency)
        tx_type = _map_tx_type(r.tx_type)
        td = _parse_any_date(r.trade_date) or r.trade_date
        ir = r.interest_rate / 100.0 if (r.interest_rate is not None and r.interest_rate > 1.0) else r.interest_rate
        hc = r.collateral_haircut / 100.0 if (r.collateral_haircut is not None and r.collateral_haircut > 1.0) else r.collateral_haircut

        converted.append(
            _finalize_and_validate_row(
                AIConvertedRow(
                    trade_date=td,
                    tx_type=tx_type,
                    market=mkt,  # type: ignore[arg-type]
                    symbol=sym,
                    name=r.name.strip() or sym,
                    is_etf=r.is_etf or inferred_etf,
                    quantity=abs(r.quantity),
                    price=abs(r.price),
                    currency=cur,  # type: ignore[arg-type]
                    fx_rate=r.fx_rate if (cur == "USD" and r.fx_rate and r.fx_rate > 0 and r.fx_rate != 1.0) else (1.0 if cur == "TWD" else 0.0),
                    fee=abs(r.fee) if r.fee is not None else None,
                    tax=abs(r.tax) if r.tax is not None else None,
                    actual_twd_amount=abs(r.actual_twd_amount) if r.actual_twd_amount is not None else None,
                    margin_ratio=r.margin_ratio,
                    self_funded_amount=r.self_funded_amount,
                    loan_amount=r.loan_amount,
                    interest_rate=ir,
                    collateral_haircut=hc,
                    note=r.note or "",
                ),
                default_account,
            )
        )
    return converted


# ===== AI Provider 1: Google Gemini (google-genai Interactions API) =====
def _parse_with_gemini(
    extracted: ExtractedInputs,
    api_key: str,
    model: str,
    default_account: AccountConfig,
    user_hint: str = "",
) -> Tuple[List[AIConvertedRow], str]:
    from google import genai

    client = genai.Client(api_key=api_key)
    prompt = _build_ai_prompt(extracted, user_hint)

    # Build multimodal content blocks when images or PDFs are attached
    if extracted.image_attachments or extracted.pdf_attachments:
        input_payload: Any = [{"type": "text", "text": prompt}]
        for _label, mime_type, img_bytes in extracted.image_attachments:
            input_payload.append(
                {
                    "type": "image",
                    "mime_type": mime_type,
                    "data": base64.b64encode(img_bytes).decode("ascii"),
                }
            )
        for _label, pdf_bytes in extracted.pdf_attachments:
            input_payload.append(
                {
                    "type": "document",
                    "mime_type": "application/pdf",
                    "data": base64.b64encode(pdf_bytes).decode("ascii"),
                }
            )
    else:
        input_payload = prompt

    interaction = client.interactions.create(
        model=model or "gemini-4-hydrogen",
        input=input_payload,
        response_format={
            "type": "text",
            "mime_type": "application/json",
            "schema": _AIParsedTable.model_json_schema(),
        },
    )
    parsed = _AIParsedTable.model_validate_json(interaction.output_text)
    return _normalize_ai_rows(parsed, default_account), parsed.summary


# ===== AI Provider 2: OpenAI / OpenAI-Compatible API =====
def _extract_json_object(text: str) -> str:
    cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip())
    if cleaned.startswith("{") and cleaned.endswith("}"):
        return cleaned
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end != -1 and end > start:
        return cleaned[start : end + 1]
    return cleaned


def _parse_with_openai_compatible(
    extracted: ExtractedInputs,
    api_key: str,
    model: str,
    base_url: str,
    default_account: AccountConfig,
    user_hint: str = "",
) -> Tuple[List[AIConvertedRow], str]:
    if not base_url or not base_url.strip():
        raise RuntimeError("後台尚未設定 AI_BASE_URL（請於 backend/.env 填入 Furen-max 的 API 端點網址，例如 https://.../v1）")

    endpoint = base_url.strip().rstrip("/")
    if not endpoint.endswith("/chat/completions"):
        endpoint = endpoint + "/chat/completions"

    schema_hint = (
        '\n請只輸出嚴格合法的 JSON 物件（不要加上任何解釋文字），格式為：\n'
        '{"summary": "繁體中文摘要", "rows": [{"trade_date": "YYYY-MM-DD", "tx_type": "BUY", '
        '"market": "TW", "symbol": "2330", "name": "台積電", "is_etf": false, "quantity": 1000, '
        '"price": 1050, "currency": "TWD", "fx_rate": 1.0, "fee": null, "tax": null, '
        '"actual_twd_amount": null, "margin_ratio": null, "self_funded_amount": null, '
        '"loan_amount": null, "interest_rate": null, "collateral_haircut": null, "note": ""}]}\n'
    )
    prompt = _build_ai_prompt(extracted, user_hint) + schema_hint

    if extracted.image_attachments:
        user_content: Any = [{"type": "text", "text": prompt}]
        for _label, mime_type, img_bytes in extracted.image_attachments:
            b64 = base64.b64encode(img_bytes).decode("ascii")
            user_content.append(
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:{mime_type};base64,{b64}"},
                }
            )
    else:
        user_content = prompt

    payload: Dict[str, Any] = {
        "model": model or "Furen-max",
        "messages": [
            {"role": "system", "content": "You are a precise financial table parser. Output ONLY one valid JSON object matching the schema, with no extra commentary."},
            {"role": "user", "content": user_content},
        ],
        "temperature": 0.0,
        "max_tokens": 8192,
    }
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    ai_timeout = httpx.Timeout(connect=15.0, read=75.0, write=20.0, pool=10.0)
    try:
        with httpx.Client(timeout=ai_timeout) as client:
            resp = client.post(endpoint, headers=headers, json=payload)
    except httpx.ConnectTimeout as exc:
        raise RuntimeError(
            "無法連線至 AI 伺服器（連線逾時 15 秒）：AI 端點可能封鎖海外雲端 IP 或暫時無回應"
        ) from exc
    except httpx.ReadTimeout as exc:
        raise RuntimeError(
            "AI 模型回覆逾時（超過 75 秒）：請減少單次上傳張數、裁切圖片或改貼文字／CSV 後重試"
        ) from exc
    except httpx.ConnectError as exc:
        raise RuntimeError(f"無法連線至 AI 伺服器（網路連線失敗）：{exc}") from exc
    except httpx.HTTPError as exc:
        raise RuntimeError(f"呼叫 AI 伺服器時發生網路錯誤：{exc}") from exc

    if resp.status_code in (401, 403):
        raise RuntimeError(f"AI API 金鑰驗證失敗（HTTP {resp.status_code}），請管理員檢查後端 AI_API_KEY 設定")
    if resp.status_code == 413:
        raise RuntimeError("傳送給 AI 的圖片或檔案過大（HTTP 413），請減少單次上傳張數或縮小圖片後重試")
    if resp.status_code == 429:
        raise RuntimeError("AI 伺服器目前請求過多或額度不足（HTTP 429），請稍候再試")
    if resp.status_code >= 500:
        raise RuntimeError(f"AI 伺服器發生內部錯誤（HTTP {resp.status_code}），請稍後再試")
    if resp.status_code >= 400:
        raise RuntimeError(f"AI 伺服器拒絕請求（HTTP {resp.status_code}）：{resp.text[:200]}")

    try:
        data = resp.json()
    except Exception as exc:
        raise RuntimeError(f"AI 伺服器回傳非 JSON 內容（HTTP {resp.status_code}）：{resp.text[:160]}") from exc

    choices = data.get("choices") or []
    if not choices:
        raise RuntimeError("AI 伺服器回傳空白結果（choices 為空），請重試或檢查模型設定")
    msg = choices[0].get("message") or {}
    content = (msg.get("content") or "").strip()
    if not content and msg.get("reasoning_content"):
        content = msg["reasoning_content"]
    if not content:
        raise RuntimeError("AI 模型未回傳任何文字內容，請重試或補充提示說明")

    try:
        parsed = _AIParsedTable.model_validate_json(_extract_json_object(content))
    except Exception as exc:
        raise RuntimeError(
            f"AI 回傳格式無法解析為標準交易 JSON（{type(exc).__name__}），建議上傳更清晰的截圖／CSV 或補充提示後重試"
        ) from exc
    return _normalize_ai_rows(parsed, default_account), parsed.summary


def test_ai_provider_connection(
    provider: str,
    api_key: str,
    model: str,
    base_url: str = "",
) -> Tuple[bool, str]:
    """Quick connectivity test using the server-configured AI API."""
    try:
        if provider == "openai_compatible":
            if not base_url or not base_url.strip():
                return False, "尚未設定 AI_BASE_URL（請於後端環境變數填入 API 端點網址）"
            endpoint = base_url.strip().rstrip("/")
            if not endpoint.endswith("/chat/completions"):
                endpoint = endpoint + "/chat/completions"
            test_timeout = httpx.Timeout(connect=10.0, read=15.0, write=10.0, pool=10.0)
            with httpx.Client(timeout=test_timeout) as client:
                resp = client.post(
                    endpoint,
                    headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
                    json={
                        "model": model or "Furen-max",
                        "messages": [{"role": "user", "content": "Reply OK"}],
                        "max_tokens": 8,
                    },
                )
                if resp.status_code >= 400:
                    return False, f"連線失敗 (HTTP {resp.status_code})：{resp.text[:160]}"
            return True, f"連線成功！後台 AI 引擎已就緒（{model}）"

        from google import genai

        client = genai.Client(api_key=api_key)
        interaction = client.interactions.create(
            model=model or "gemini-4-hydrogen",
            input="Reply with the single word OK.",
        )
        if interaction.output_text:
            return True, f"連線成功！已就緒使用 Gemini 模型 {model or 'gemini-4-hydrogen'}"
        return True, "連線成功！"
    except httpx.ConnectTimeout:
        return False, "連線逾時（10 秒）：無法連上 AI 伺服器，可能是端點封鎖雲端 IP 或網路異常"
    except httpx.ReadTimeout:
        return False, "AI 伺服器回應逾時（15 秒），請稍後再試"
    except Exception as exc:
        return False, f"連線測試失敗：{exc}"


def _finalize_and_validate_row(row: AIConvertedRow, account: AccountConfig) -> AIConvertedRow:
    errors: List[str] = []
    if not row.trade_date or not _parse_any_date(row.trade_date):
        errors.append("日期無效")
    if row.tx_type not in VALID_TX_TYPES:
        errors.append(f"不支援的交易類型：{row.tx_type}")
    if not row.symbol:
        errors.append("缺少股票代號")

    if row.tx_type in ("BUY", "SELL", "MARGIN_BUY", "MARGIN_SELL"):
        if row.quantity <= 0:
            errors.append("股數必須大於 0")
        if row.price <= 0:
            errors.append("單價必須大於 0")
        calc_fee, calc_tax = calculate_fee_and_tax(
            account, row.tx_type, row.market, row.quantity, row.price, row.is_etf
        )
        # If AI/statement omitted fee or returned 0 on a broker that charges commission (e.g. TW MARGIN_BUY), auto-fill broker fee
        if row.fee is None or (row.fee <= 0 and calc_fee > 0):
            row.fee = calc_fee
        # If sell tax omitted or 0 on TW stocks/ETFs (statutory tax always applies), auto-fill statutory tax
        if row.tax is None or (row.market.upper() == "TW" and row.tax <= 0 and calc_tax > 0):
            row.tax = calc_tax
        if row.tx_type == "MARGIN_BUY":
            if row.interest_rate is None:
                row.interest_rate = account.default_margin_rate
            # Guard against AI/statement placing margin self-funded debit into actual_twd_amount
            # (which would mask total_cost_twd and ignore brokerage fees in accounting!)
            if row.actual_twd_amount is not None and row.quantity > 0 and row.price > 0:
                fx_mult = row.fx_rate if (row.currency.upper() == "USD" and row.fx_rate > 0) else 1.0
                notional_twd = row.quantity * row.price * fx_mult
                if row.actual_twd_amount < notional_twd * 0.9:
                    if row.self_funded_amount is None:
                        row.self_funded_amount = row.actual_twd_amount
                    row.actual_twd_amount = None
    elif row.tx_type == "CASH_DIVIDEND":
        if row.price <= 0 and (row.actual_twd_amount is None or row.actual_twd_amount <= 0):
            errors.append("現金股利缺少金額")
        if row.tax is None:
            row.tax = round(row.price * (account.us_dividend_tax_rate if row.market == "US" else 0.0), 2)
        row.fee = 0.0
    elif row.tx_type == "STOCK_DIVIDEND":
        if row.quantity <= 0:
            errors.append("股票股利缺少配股股數")
        row.fee = 0.0
        row.tax = 0.0
    elif row.tx_type == "PLEDGE_SET":
        if row.quantity <= 0:
            errors.append("質押股數必須大於 0")
        if not row.loan_amount or row.loan_amount <= 0:
            errors.append("股票質押請填寫借款金額")
        if row.interest_rate is None:
            row.interest_rate = account.default_pledge_rate
        row.fee = row.fee or 0.0
        row.tax = row.tax or 0.0
    else:
        if row.quantity <= 0:
            errors.append("股數必須大於 0")
        row.fee = row.fee or 0.0
        row.tax = row.tax or 0.0

    row.errors = errors
    return row


def _rows_to_standard_csv(rows: List[AIConvertedRow]) -> str:
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=STANDARD_EXPORT_COLUMNS)
    writer.writeheader()
    for r in rows:
        writer.writerow(
            {
                "trade_date": r.trade_date,
                "tx_type": r.tx_type,
                "market": r.market,
                "symbol": r.symbol,
                "name": r.name,
                "is_etf": "true" if r.is_etf else "false",
                "quantity": r.quantity,
                "price": r.price,
                "currency": r.currency,
                "fx_rate": r.fx_rate,
                "fee": "" if r.fee is None else r.fee,
                "tax": "" if r.tax is None else r.tax,
                "actual_twd_amount": "" if r.actual_twd_amount is None else r.actual_twd_amount,
                "margin_ratio": "" if r.margin_ratio is None else r.margin_ratio,
                "self_funded_amount": "" if r.self_funded_amount is None else r.self_funded_amount,
                "loan_amount": "" if r.loan_amount is None else r.loan_amount,
                "interest_rate": "" if r.interest_rate is None else r.interest_rate,
                "collateral_haircut": "" if r.collateral_haircut is None else r.collateral_haircut,
                "note": r.note,
            }
        )
    return buf.getvalue()


def parse_arbitrary_table(
    default_account: AccountConfig,
    file_bytes: Optional[bytes] = None,
    filename: Optional[str] = None,
    files: Optional[List[UploadItem]] = None,
    raw_text: Optional[str] = None,
    user_hint: str = "",
    ai_provider: str = "gemini",
    ai_api_key: Optional[str] = None,
    ai_model: str = "",
    ai_base_url: str = "",
    gemini_api_key: Optional[str] = None,
    use_ai: bool = True,
) -> AIParseResponse:
    """
    Main entry point: reads any combination of CSV, multi-sheet Excel, HTML-XLS, JSON,
    PDF, Image screenshots, or pasted text and converts into standardized system rows.
    """
    items: List[UploadItem] = list(files or [])
    if file_bytes is not None:
        items.append(UploadItem(filename=filename or "upload.csv", content=file_bytes))

    extracted = _extract_all_inputs(items, raw_text)
    warnings: List[str] = []

    effective_key = (ai_api_key or gemini_api_key or "").strip()
    rows: List[AIConvertedRow] = []
    engine_used = "smart_rules"
    summary = ""

    if use_ai and effective_key:
        try:
            if ai_provider == "openai_compatible":
                model_name = ai_model or "gpt-4o-mini"
                rows, summary = _parse_with_openai_compatible(
                    extracted, effective_key, model_name, ai_base_url, default_account, user_hint
                )
                engine_used = f"openai:{model_name}"
            else:
                model_name = ai_model or "gemini-4-hydrogen"
                rows, summary = _parse_with_gemini(
                    extracted, effective_key, model_name, default_account, user_hint
                )
                engine_used = model_name
        except Exception as exc:
            logger.warning("AI parse (%s) failed, falling back to smart rules: %s", ai_provider, exc)
            warnings.append(f"AI 呼叫失敗（{exc}），已自動切換為內建智慧規則嘗試解析。")

    if engine_used == "smart_rules":
        rows, summary, rule_warnings = _parse_with_smart_rules(extracted, default_account)
        warnings.extend(rule_warnings)

    valid_rows = sum(1 for r in rows if not r.errors)
    invalid_rows = len(rows) - valid_rows

    return AIParseResponse(
        engine_used=engine_used,
        summary=summary,
        detected_sources=extracted.detected_sources,
        warnings=warnings,
        total_rows=len(rows),
        valid_rows=valid_rows,
        invalid_rows=invalid_rows,
        rows=rows,
        standard_csv=_rows_to_standard_csv(rows),
    )
