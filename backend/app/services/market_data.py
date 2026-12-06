"""
Abstract MarketDataProvider Layer + YFinance Primary + TWSE/TPEX Fallback + Caching.

Features:
- Abstract `MarketDataProvider` interface for clean extensibility & test mocking.
- Smart Taiwan ticker mapping: handles listed `.TW`, OTC `.TWO`, US stocks, and `USDTWD=X`.
- In-memory short-TTL cache for intraday quotes + manual force_refresh support.
- Database-backed historical closing price cache (`market_price_cache`) to avoid repeated downloads.
- TWSE / TPEX public API fallback for Taiwan live quotes when yfinance fails.
"""

from __future__ import annotations

import logging
import math
import os
import re
import shutil
import tempfile
import threading
import time
from abc import ABC, abstractmethod
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Dict, List, Optional, Tuple
from zoneinfo import ZoneInfo

import certifi
import httpx
import pandas as pd

_TW_SYMBOL_RE = re.compile(r"^\d{4,6}[A-Za-z]?$")


def _utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def is_tw_symbol(symbol: str) -> bool:
    """Return True for Taiwan stocks/ETFs including leading-zero & leveraged codes (e.g. 0050, 00631L, 2330, 6488.TWO)."""
    sym = symbol.strip().upper()
    if not sym:
        return False
    if sym.endswith(".TW") or sym.endswith(".TWO"):
        return True
    return bool(_TW_SYMBOL_RE.match(sym))


def is_tw_market_open(now: Optional[datetime] = None) -> bool:
    """Return True during Taiwan regular trading session (Mon-Fri 09:00-13:30 Asia/Taipei)."""
    dt = now or datetime.now(ZoneInfo("Asia/Taipei"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc).astimezone(ZoneInfo("Asia/Taipei"))
    else:
        dt = dt.astimezone(ZoneInfo("Asia/Taipei"))
    if dt.weekday() >= 5:
        return False
    mins = dt.hour * 60 + dt.minute
    return 540 <= mins <= 815  # 09:00 to 13:35 (includes 13:30 closing match)


def is_us_market_open(now: Optional[datetime] = None) -> bool:
    """Return True during US regular trading session (Mon-Fri 09:30-16:00 America/New_York)."""
    dt = now or datetime.now(ZoneInfo("America/New_York"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc).astimezone(ZoneInfo("America/New_York"))
    else:
        dt = dt.astimezone(ZoneInfo("America/New_York"))
    if dt.weekday() >= 5:
        return False
    mins = dt.hour * 60 + dt.minute
    return 570 <= mins <= 965  # 09:30 to 16:05 ET


def _ensure_ascii_ca_bundle() -> None:
    """
    On Windows, libcurl (used by curl_cffi inside yfinance) fails with error 77
    when the virtualenv's certifi cacert.pem path contains non-ASCII characters
    (e.g. Chinese folder names like 桌面/個人股票資產追蹤).
    Copying cacert.pem to an ASCII-safe temp path fixes SSL trust anchors cleanly.
    """
    ca_path = certifi.where()
    try:
        ca_path.encode("ascii")
        return
    except UnicodeEncodeError:
        pass

    target = os.path.join(tempfile.gettempdir(), "stock_tracker_cacert.pem")
    try:
        if not os.path.exists(target) or os.path.getsize(target) != os.path.getsize(ca_path):
            shutil.copyfile(ca_path, target)
        os.environ.setdefault("CURL_CA_BUNDLE", target)
        os.environ.setdefault("SSL_CERT_FILE", target)
        os.environ.setdefault("REQUESTS_CA_BUNDLE", target)
    except Exception:
        pass


_ensure_ascii_ca_bundle()

import yfinance as yf
from sqlalchemy.orm import Session

try:
    yf.set_tz_cache_location(os.path.join(tempfile.gettempdir(), "stock_tracker_yf_tz_cache"))
except Exception:
    pass

from app.config import get_settings
from app.models import MarketDividendCache, MarketPriceCache

logger = logging.getLogger(__name__)


@dataclass
class QuoteData:
    symbol: str
    price: float
    prev_close: float
    currency: str
    updated_at: datetime
    source: str = "yfinance"
    company_name: str = ""


KNOWN_COMPANY_NAMES: Dict[str, str] = {
    # 台灣常見權值股與 ETF
    "2330": "台積電",
    "2317": "鴻海",
    "2454": "聯發科",
    "2308": "台達電",
    "2382": "廣達",
    "2881": "富邦金",
    "2882": "國泰金",
    "2884": "玉山金",
    "2885": "元大金",
    "2886": "兆豐金",
    "2891": "中信金",
    "2892": "第一金",
    "2412": "中華電",
    "2303": "聯電",
    "3711": "日月光投控",
    "3231": "緯創",
    "6669": "緯穎",
    "2357": "華碩",
    "2379": "瑞昱",
    "3008": "大立光",
    "3034": "聯詠",
    "2345": "智邦",
    "2327": "國巨",
    "2603": "長榮",
    "2609": "陽明",
    "2615": "萬海",
    "1216": "統一",
    "1301": "台塑",
    "1303": "南亞",
    "2002": "中鋼",
    "0050": "元大台灣50",
    "0056": "元大高股息",
    "006208": "富邦台50",
    "00878": "國泰永續高股息",
    "00919": "群益台灣精選高息",
    "00929": "復華台灣科技優息",
    "00713": "元大台灣高息低波",
    "00679B": "元大美債20年",
    "00687B": "國泰20年美債",
    "00757": "統一FANG+",
    "00830": "國泰費城半導體",
    # 美股常見個股與 ETF
    "NVDA": "NVIDIA",
    "AAPL": "Apple",
    "MSFT": "Microsoft",
    "GOOGL": "Alphabet",
    "GOOG": "Alphabet",
    "AMZN": "Amazon",
    "META": "Meta",
    "TSLA": "Tesla",
    "TSM": "台積電 ADR",
    "AVGO": "Broadcom",
    "AMD": "AMD",
    "INTC": "Intel",
    "NFLX": "Netflix",
    "PLTR": "Palantir",
    "ORCL": "Oracle",
    "CRM": "Salesforce",
    "ASML": "ASML",
    "BRK-B": "Berkshire Hathaway",
    "JPM": "JPMorgan Chase",
    "V": "Visa",
    "COST": "Costco",
    "QQQ": "Invesco QQQ",
    "VOO": "Vanguard S&P 500",
    "VTI": "Vanguard Total Stock",
    "VT": "Vanguard Total World",
    "SPY": "SPDR S&P 500",
    "SOXX": "iShares 半導體 ETF",
    "SMH": "VanEck 半導體 ETF",
    "SOXQ": "Invesco 半導體 ETF",
    "SCHD": "Schwab 高股息 ETF",
    "TLT": "iShares 20年美債",
}


def resolve_known_company_name(symbol: str) -> str:
    sym = symbol.strip().upper()
    base = sym.replace(".TWO", "").replace(".TW", "")
    return KNOWN_COMPANY_NAMES.get(sym) or KNOWN_COMPANY_NAMES.get(base) or ""


class MarketDataProvider(ABC):
    @abstractmethod
    def get_quotes(
        self,
        symbols_with_market: List[Tuple[str, str]],
        force_refresh: bool = False,
    ) -> Tuple[Dict[str, QuoteData], float, datetime]:
        """
        Return (quotes_by_normalized_symbol, usd_twd_rate, updated_at).
        `symbols_with_market` is a list of (symbol, market) e.g. [("2330", "TW"), ("NVDA", "US")].
        """

    @abstractmethod
    def get_historical_closes(
        self,
        db: Session,
        symbols_with_market: List[Tuple[str, str]],
        start_date: date,
        end_date: date,
    ) -> Tuple[Dict[str, Dict[date, float]], Dict[date, float]]:
        """
        Return (historical_closes_by_symbol, historical_usd_twd_fx).
        """

    @abstractmethod
    def get_benchmark_history(
        self,
        db: Session,
        benchmark_symbol: str,
        start_date: date,
        end_date: date,
    ) -> Dict[date, float]:
        """Return historical daily close series for a benchmark ticker (e.g. ^TWII, 0050.TW, ^GSPC)."""

    def get_dividend_history(
        self,
        symbol: str,
        market: str,
        start_date: date,
        end_date: date,
    ) -> Dict[date, float]:
        """Return {ex_dividend_date: cash_dividend_per_share} in native currency."""
        return {}

    def get_split_history(
        self,
        symbol: str,
        market: str,
        start_date: date,
        end_date: date,
    ) -> Dict[date, float]:
        """Return mapping of split effective date -> split ratio (e.g. 4.0 for 1-for-4 split)."""
        return {}

    def resolve_company_names(self, symbols_with_market: List[Tuple[str, str]]) -> Dict[str, str]:
        """Resolve display company names for a list of (symbol, market) pairs."""
        resolved: Dict[str, str] = {}
        for raw_sym, _ in symbols_with_market:
            sym = raw_sym.strip().upper()
            known = resolve_known_company_name(sym)
            if known:
                resolved[sym] = known
        return resolved

    def search_stocks(self, query: str, limit: int = 12) -> List[Dict[str, object]]:
        """Search TW & US stocks/ETFs by ticker or name. Subclasses may query live market directories."""
        q = (query or "").strip()
        if not q:
            return []
        q_upper = q.upper()
        q_lower = q.lower()
        q_clean = q_upper.replace(".TWO", "").replace(".TW", "")
        hits: List[Tuple[int, Dict[str, object]]] = []
        us_etfs = {"QQQ", "VOO", "VTI", "VT", "SPY", "IVV", "SOXX", "SMH", "SOXQ", "SCHD", "TLT"}
        for sym, name in KNOWN_COMPANY_NAMES.items():
            sym_u = sym.upper()
            name_l = name.lower()
            if sym_u == q_clean or sym_u == q_upper:
                rank = 0
            elif name_l == q_lower:
                rank = 1
            elif sym_u.startswith(q_clean) or name_l.startswith(q_lower):
                rank = 2
            elif q_clean in sym_u or q_lower in name_l:
                rank = 3
            else:
                continue
            mkt = "TW" if is_tw_symbol(sym_u) else "US"
            is_etf = sym_u.startswith("00") if mkt == "TW" else (sym_u in us_etfs)
            hits.append(
                (
                    rank,
                    {
                        "symbol": sym_u,
                        "name": name,
                        "market": mkt,
                        "is_etf": is_etf,
                        "exchange": "TWSE/TPEX" if mkt == "TW" else "US",
                    },
                )
            )
        hits.sort(key=lambda x: (x[0], len(str(x[1]["symbol"])), str(x[1]["symbol"])))
        return [item for _, item in hits[: max(1, min(limit, 30))]]

    def get_fx_rate_for_date(self, db: Session, target_date: date) -> float:
        """Return USD/TWD exchange rate on target_date (or nearest prior trading day)."""
        _, fx_series = self.get_historical_closes(db, [], target_date - timedelta(days=7), target_date)
        if fx_series:
            if target_date in fx_series and fx_series[target_date] > 0:
                return fx_series[target_date]
            prior = [d for d in fx_series.keys() if d <= target_date and fx_series[d] > 0]
            if prior:
                return fx_series[max(prior)]
            earliest = [d for d in fx_series.keys() if fx_series[d] > 0]
            if earliest:
                return fx_series[min(earliest)]
        _, live_fx, _ = self.get_quotes([], force_refresh=False)
        return live_fx if live_fx > 0 else 32.2


class TwseTpexFallbackProvider:
    """Live quote fetcher using Taiwan TWSE/TPEX public MIS API."""

    ENDPOINT = "https://mis.twse.com.tw/stock/api/getStockInfo.jsp"
    HEADERS = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Referer": "https://mis.twse.com.tw/stock/fibest.jsp",
        "Accept": "application/json, text/javascript, */*; q=0.01",
    }

    def fetch_tw_quotes(self, symbols: List[str]) -> Dict[str, QuoteData]:
        if not symbols:
            return {}
        results: Dict[str, QuoteData] = {}
        chunk_size = 25

        def _parse_pos(val: Optional[str]) -> float:
            if not val or val in ("-", ""):
                return 0.0
            try:
                f = float(val)
                return f if (math.isfinite(f) and f > 0) else 0.0
            except ValueError:
                return 0.0

        try:
            ca_bundle = os.environ.get("SSL_CERT_FILE") or certifi.where()
            with httpx.Client(timeout=6.0, verify=ca_bundle, headers=self.HEADERS) as client:
                for i in range(0, len(symbols), chunk_size):
                    batch = symbols[i : i + chunk_size]
                    clean_codes = []
                    code_map: Dict[str, str] = {}
                    for sym in batch:
                        norm_sym = sym.strip().upper()
                        if norm_sym == "^TWII":
                            clean_codes.append("tse_t00.tw")
                            code_map["t00"] = sym
                        elif norm_sym.startswith("^") or "=" in norm_sym:
                            continue
                        else:
                            code = sym.replace(".TWO", "").replace(".TW", "")
                            clean_codes.append(f"tse_{code}.tw")
                            clean_codes.append(f"otc_{code}.tw")
                            code_map[code] = sym
                    if not clean_codes:
                        continue
                    ex_ch = "|".join(clean_codes)
                    resp = client.get(self.ENDPOINT, params={"ex_ch": ex_ch, "json": "1", "delay": "0"})
                    if resp.status_code != 200:
                        continue
                    payload = resp.json()
                    now = _utcnow()
                    for item in payload.get("msgArray", []):
                        code = item.get("c")
                        if not code or code not in code_map:
                            continue
                        orig_sym = code_map[code]
                        prev_close = _parse_pos(item.get("y"))
                        price = _parse_pos(item.get("z"))
                        if price <= 0:
                            # Fallback to best bid, best ask, or yesterday close during pre-market / lock
                            bid = (item.get("b", "") or "").split("_")[0]
                            ask = (item.get("a", "") or "").split("_")[0]
                            price = _parse_pos(bid) or _parse_pos(ask) or prev_close
                        if price > 0:
                            tw_name = str(item.get("n") or "").strip()
                            results[orig_sym] = QuoteData(
                                symbol=orig_sym,
                                price=price,
                                prev_close=prev_close if prev_close > 0 else price,
                                currency="TWD",
                                updated_at=now,
                                source="twse_tpex",
                                company_name=tw_name or resolve_known_company_name(orig_sym),
                            )
        except Exception as exc:
            logger.warning("TWSE/TPEX live quote fetch failed: %s", exc)
        return results

    def fetch_tw_names(self, symbols: List[str]) -> Dict[str, str]:
        """Batch-resolve official Traditional Chinese company names from TWSE/TPEX MIS API."""
        if not symbols:
            return {}
        names: Dict[str, str] = {}
        clean_codes = []
        code_map: Dict[str, str] = {}
        for sym in symbols:
            norm_sym = sym.strip().upper()
            if norm_sym == "^TWII":
                clean_codes.append("tse_t00.tw")
                code_map["t00"] = sym
            elif norm_sym.startswith("^") or "=" in norm_sym:
                continue
            else:
                code = sym.replace(".TWO", "").replace(".TW", "")
                clean_codes.append(f"tse_{code}.tw")
                clean_codes.append(f"otc_{code}.tw")
                code_map[code] = sym
        if not clean_codes:
            return names
        try:
            ex_ch = "|".join(clean_codes)
            ca_bundle = os.environ.get("SSL_CERT_FILE") or certifi.where()
            with httpx.Client(timeout=4.0, verify=ca_bundle) as client:
                resp = client.get(self.ENDPOINT, params={"ex_ch": ex_ch, "json": "1", "delay": "0"})
                if resp.status_code != 200:
                    return {}
                payload = resp.json()
                for item in payload.get("msgArray", []):
                    code = item.get("c")
                    tw_name = str(item.get("n") or "").strip()
                    if code and code in code_map and tw_name:
                        names[code_map[code]] = tw_name
        except Exception as exc:
            logger.debug("TWSE/TPEX name lookup failed: %s", exc)
        return names


class FinnhubUsProvider:
    """Real-time US quote fetcher using Finnhub `/api/v1/quote` during US market hours."""

    ENDPOINT = "https://finnhub.io/api/v1/quote"

    def __init__(self, api_key: str = ""):
        self.api_key = (api_key or "").strip()

    @property
    def enabled(self) -> bool:
        return bool(self.api_key)

    def fetch_us_quotes(self, symbols: List[str]) -> Dict[str, QuoteData]:
        if not self.enabled or not symbols:
            return {}
        valid_syms: List[str] = []
        seen = set()
        for raw_sym in symbols:
            sym = raw_sym.strip().upper()
            if not sym or sym.startswith("^") or "=" in sym or sym in seen:
                continue
            seen.add(sym)
            valid_syms.append(sym)
        if not valid_syms:
            return {}

        results: Dict[str, QuoteData] = {}
        ca_bundle = os.environ.get("SSL_CERT_FILE") or certifi.where()
        rate_limited = threading.Event()

        def _fetch_one(client: httpx.Client, sym: str) -> Optional[QuoteData]:
            if rate_limited.is_set():
                return None
            # Finnhub uses dot notation for share classes (e.g. BRK.B instead of BRK-B)
            fh_sym = sym.replace("-", ".")
            try:
                resp = client.get(
                    self.ENDPOINT,
                    params={"symbol": fh_sym, "token": self.api_key},
                )
                if resp.status_code == 429:
                    if not rate_limited.is_set():
                        logger.warning("Finnhub rate limit hit; falling back to yfinance")
                        rate_limited.set()
                    return None
                if resp.status_code != 200:
                    return None
                data = resp.json() or {}
                price = float(data.get("c") or 0)
                prev_close = float(data.get("pc") or 0)
                if math.isfinite(price) and price > 0:
                    return QuoteData(
                        symbol=sym,
                        price=price,
                        prev_close=prev_close if (math.isfinite(prev_close) and prev_close > 0) else price,
                        currency="USD",
                        updated_at=_utcnow(),
                        source="finnhub",
                        company_name=resolve_known_company_name(sym),
                    )
            except Exception as sym_exc:
                logger.debug("Finnhub quote error for %s: %s", sym, sym_exc)
            return None

        try:
            with httpx.Client(timeout=5.0, verify=ca_bundle) as client:
                if len(valid_syms) == 1:
                    q = _fetch_one(client, valid_syms[0])
                    if q is not None:
                        results[q.symbol] = q
                else:
                    max_workers = min(5, len(valid_syms))
                    with ThreadPoolExecutor(max_workers=max_workers) as pool:
                        futures = [pool.submit(_fetch_one, client, sym) for sym in valid_syms]
                        for fut in as_completed(futures):
                            q = fut.result()
                            if q is not None:
                                results[q.symbol] = q
        except Exception as exc:
            logger.warning("Finnhub HTTP client error: %s", exc)
        return results


class YFinanceMarketDataProvider(MarketDataProvider):
    """Primary MarketDataProvider powered by TWSE MIS + Finnhub live intraday + yfinance fallback & history."""

    FX_TICKER = "USDTWD=X"
    DEFAULT_USD_TWD = 32.2

    def __init__(self, ttl_seconds: Optional[int] = None, finnhub_api_key: Optional[str] = None):
        settings = get_settings()
        self.ttl_seconds = ttl_seconds if ttl_seconds is not None else settings.quote_cache_ttl_seconds
        self._quote_cache: Dict[str, Tuple[float, QuoteData]] = {}
        self._fx_cache: Optional[Tuple[float, float, datetime]] = None
        self._tw_ticker_map: Dict[str, str] = {}  # e.g. "2330" -> "2330.TW" or "6488" -> "6488.TWO"
        self._name_cache: Dict[str, str] = {}
        # (ts, data_map, fetch_succeeded)
        self._split_cache: Dict[str, Tuple[float, Dict[date, float], bool]] = {}
        self._div_cache: Dict[str, Tuple[float, Dict[date, float], bool]] = {}
        # In-memory historical price cache: cache_key -> (loaded_ts, query_start, end_date, price_map)
        self._hist_mem_cache: Dict[str, Tuple[float, date, date, Dict[date, float]]] = {}
        # Cooldown for yfinance history sync per (cache_key, end_date) -> (sync_ts, had_data)
        self._hist_sync_ts: Dict[Tuple[str, date], Tuple[float, bool]] = {}
        self._tw_fallback = TwseTpexFallbackProvider()
        resolved_fh_key = (
            finnhub_api_key
            if finnhub_api_key is not None
            else (settings.finnhub_api_key or os.environ.get("FINNHUB_API_KEY", ""))
        )
        self._us_finnhub = FinnhubUsProvider(resolved_fh_key)
        self._yf_lock = threading.Lock()
        # Full TW listed + OTC directory cache: (loaded_ts, list_of_items, succeeded)
        self._tw_catalog_cache: Optional[Tuple[float, List[Dict[str, object]], bool]] = None
        self._tw_catalog_lock = threading.Lock()
        # Remote yf.Search cache: normalized_query -> (ts, list_of_items)
        self._yf_search_cache: Dict[str, Tuple[float, List[Dict[str, object]]]] = {}
        self._yf_search_lock = threading.Lock()

    def _get_tw_catalog(self) -> List[Dict[str, object]]:
        """Lazily load and cache all TWSE (listed) & TPEX (OTC) stock/ETF symbols and names."""
        now = time.time()
        cached = self._tw_catalog_cache
        if cached is not None:
            ts, items, ok = cached
            ttl = 86400.0 if ok else 300.0
            if (now - ts) < ttl:
                return items

        with self._tw_catalog_lock:
            cached = self._tw_catalog_cache
            if cached is not None:
                ts, items, ok = cached
                ttl = 86400.0 if ok else 300.0
                if (now - ts) < ttl:
                    return items

            catalog_map: Dict[str, Dict[str, object]] = {}
            fetched_any = False
            ca_bundle = os.environ.get("SSL_CERT_FILE") or certifi.where()
            headers = {"User-Agent": "Mozilla/5.0"}

            try:
                with httpx.Client(timeout=6.0, verify=ca_bundle, headers=headers) as client:
                    # 1. TWSE Listed stocks & ETFs
                    try:
                        r_twse = client.get("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_AVG_ALL")
                        if r_twse.status_code == 200:
                            rows = r_twse.json()
                            if isinstance(rows, list):
                                for row in rows:
                                    code = str(row.get("Code") or "").strip().upper()
                                    name = str(row.get("Name") or "").strip()
                                    # Skip warrants (6-digit codes starting with 03-08 or 7xxxxx) to keep search clean
                                    if len(code) >= 6 and not code.startswith("00") and code[:2] in {"03", "04", "05", "06", "07", "08", "70", "71", "72", "73"}:
                                        continue
                                    if code and name:
                                        catalog_map[code] = {
                                            "symbol": code,
                                            "name": name,
                                            "market": "TW",
                                            "is_etf": code.startswith("00"),
                                            "exchange": "TWSE",
                                        }
                                fetched_any = fetched_any or bool(rows)
                    except Exception as exc:
                        logger.debug("TWSE catalog fetch failed: %s", exc)

                    # 2. TPEX OTC stocks & ETFs
                    try:
                        r_tpex = client.get("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes")
                        if r_tpex.status_code == 200:
                            rows = r_tpex.json()
                            if isinstance(rows, list):
                                for row in rows:
                                    code = str(row.get("SecuritiesCompanyCode") or "").strip().upper()
                                    name = str(row.get("CompanyName") or "").strip()
                                    if len(code) >= 6 and not code.startswith("00") and code[:2] in {"03", "04", "05", "06", "07", "08", "70", "71", "72", "73"}:
                                        continue
                                    if code and name and code not in catalog_map:
                                        catalog_map[code] = {
                                            "symbol": code,
                                            "name": name,
                                            "market": "TW",
                                            "is_etf": code.startswith("00"),
                                            "exchange": "TPEX",
                                        }
                                fetched_any = fetched_any or bool(rows)
                    except Exception as exc:
                        logger.debug("TPEX catalog fetch failed: %s", exc)
            except Exception as exc:
                logger.debug("TW catalog HTTP client init failed: %s", exc)

            # Always ensure KNOWN_COMPANY_NAMES TW entries exist as fallback
            for sym, name in KNOWN_COMPANY_NAMES.items():
                sym_u = sym.upper()
                if is_tw_symbol(sym_u) and sym_u not in catalog_map:
                    catalog_map[sym_u] = {
                        "symbol": sym_u,
                        "name": name,
                        "market": "TW",
                        "is_etf": sym_u.startswith("00"),
                        "exchange": "TWSE/TPEX",
                    }

            items = list(catalog_map.values())
            self._tw_catalog_cache = (time.time(), items, fetched_any)
            return items

    def _search_yfinance(self, query: str, limit: int = 10) -> List[Dict[str, object]]:
        q_key = query.strip().lower()
        if not q_key:
            return []
        now = time.time()
        with self._yf_search_lock:
            hit = self._yf_search_cache.get(q_key)
            if hit is not None and (now - hit[0]) < 600.0:
                return hit[1]

        results: List[Dict[str, object]] = []
        us_exchanges = {"NMS", "NYQ", "NGM", "NCM", "PCX", "ASE", "BTS", "BATS", "NASDAQ", "NYSE", "ARCA"}
        try:
            search_cls = getattr(yf, "Search", None)
            if search_cls is not None:
                s = search_cls(query, max_results=max(limit, 10))
                quotes = getattr(s, "quotes", None) or []
                for item in quotes:
                    if not isinstance(item, dict):
                        continue
                    raw_sym = str(item.get("symbol") or "").strip().upper()
                    if not raw_sym:
                        continue
                    qtype = str(item.get("quoteType") or "").upper()
                    if qtype and qtype not in ("EQUITY", "ETF", "INDEX", "MUTUALFUND"):
                        continue
                    exch = str(item.get("exchange") or "").upper()
                    name = str(item.get("shortname") or item.get("longname") or raw_sym).strip()

                    if raw_sym.endswith(".TW") or raw_sym.endswith(".TWO"):
                        clean_sym = raw_sym.replace(".TWO", "").replace(".TW", "")
                        tw_known = resolve_known_company_name(clean_sym)
                        results.append(
                            {
                                "symbol": clean_sym,
                                "name": tw_known or name,
                                "market": "TW",
                                "is_etf": clean_sym.startswith("00") or qtype == "ETF",
                                "exchange": "TPEX" if raw_sym.endswith(".TWO") else "TWSE",
                            }
                        )
                    elif raw_sym.startswith("^") or exch in us_exchanges or (
                        "." not in raw_sym and raw_sym.replace("-", "").isalpha()
                    ):
                        results.append(
                            {
                                "symbol": raw_sym,
                                "name": resolve_known_company_name(raw_sym) or name,
                                "market": "TW" if raw_sym == "^TWII" else "US",
                                "is_etf": qtype == "ETF",
                                "exchange": exch or "US",
                            }
                        )
        except Exception as exc:
            logger.debug("yfinance Search failed for %s: %s", query, exc)

        with self._yf_search_lock:
            if len(self._yf_search_cache) > 256:
                self._yf_search_cache.clear()
            self._yf_search_cache[q_key] = (time.time(), results)
        return results

    def search_stocks(self, query: str, limit: int = 12) -> List[Dict[str, object]]:
        raw_q = (query or "").strip()
        if not raw_q:
            return []
        max_items = max(1, min(limit, 30))

        # Support queries like "2330 台積電" or "台積電 2330" by extracting primary token
        tokens = raw_q.split()
        search_terms = [raw_q]
        if len(tokens) >= 2:
            search_terms.extend(tokens)

        q_upper = raw_q.upper()
        q_lower = raw_q.lower()
        q_clean = q_upper.replace(".TWO", "").replace(".TW", "")
        has_cjk = any("\u4e00" <= ch <= "\u9fff" for ch in raw_q)
        looks_tw_code = bool(re.match(r"^\d{4,6}[A-Za-z]?$", q_clean))

        merged: Dict[Tuple[str, str], Tuple[int, Dict[str, object]]] = {}

        def _add(item: Dict[str, object], bonus: int = 0) -> None:
            sym = str(item.get("symbol") or "").strip().upper()
            mkt = str(item.get("market") or "TW").upper()
            name = str(item.get("name") or sym).strip()
            if not sym or mkt not in ("TW", "US"):
                return
            sym_clean = sym.replace(".TWO", "").replace(".TW", "")
            name_l = name.lower()
            rank = 10
            for term in search_terms:
                tu = term.upper().replace(".TWO", "").replace(".TW", "")
                tl = term.lower()
                if sym_clean == tu or sym == term.upper():
                    rank = min(rank, 0)
                elif name_l == tl:
                    rank = min(rank, 1)
                elif sym_clean.startswith(tu):
                    rank = min(rank, 2)
                elif name_l.startswith(tl):
                    rank = min(rank, 3)
                elif tu in sym_clean or tl in name_l:
                    rank = min(rank, 4)
            rank += bonus
            key = (sym, mkt)
            prev = merged.get(key)
            if prev is None or rank < prev[0]:
                merged[key] = (rank, item)

        # 1. Built-in known list (instant, includes popular TW/US stocks & ETFs)
        for item in super().search_stocks(raw_q, limit=max_items):
            _add(item, bonus=0)

        # 2. Full TWSE + TPEX catalog (covers all ~2,000+ TW listed & OTC stocks/ETFs)
        if has_cjk or looks_tw_code or q_clean[:1].isdigit():
            for item in self._get_tw_catalog():
                sym_u = str(item["symbol"]).upper()
                name_l = str(item["name"]).lower()
                if (
                    q_clean in sym_u
                    or q_lower in name_l
                    or any(
                        (t.upper().replace(".TWO", "").replace(".TW", "") in sym_u)
                        or (t.lower() in name_l)
                        for t in tokens
                        if len(t) >= 2 or t.isdigit()
                    )
                ):
                    _add(item, bonus=0)

            # Direct MIS lookup if user typed an exact TW code not found in catalog (e.g. brand-new IPO/ETF)
            if looks_tw_code and (q_clean, "TW") not in merged:
                mis_names = self._tw_fallback.fetch_tw_names([q_clean])
                if q_clean in mis_names:
                    _add(
                        {
                            "symbol": q_clean,
                            "name": mis_names[q_clean],
                            "market": "TW",
                            "is_etf": q_clean.startswith("00"),
                            "exchange": "TWSE/TPEX",
                        },
                        bonus=0,
                    )

        # 3. Remote Yahoo Finance search for US stocks/ETFs/indices or if TW catalog yielded few hits
        need_yf = (not has_cjk and not looks_tw_code) or len(merged) < 3
        if need_yf and not os.environ.get("PYTEST_CURRENT_TEST"):
            yf_query = tokens[0] if (len(tokens) >= 2 and re.match(r"^[0-9A-Za-z.\-^]+$", tokens[0])) else raw_q
            for idx, item in enumerate(self._search_yfinance(yf_query, limit=max_items)):
                _add(item, bonus=1 if idx >= 3 else 0)

        ranked = sorted(
            merged.values(),
            key=lambda x: (x[0], len(str(x[1]["symbol"])), str(x[1]["symbol"])),
        )
        return [item for _, item in ranked[:max_items]]

    def _resolve_company_name_yf(self, sym: str, ticker: yf.Ticker) -> str:
        known = resolve_known_company_name(sym)
        if known:
            return known
        if sym in self._name_cache:
            return self._name_cache[sym]
        try:
            info = ticker.info or {}
            nm = str(info.get("shortName") or info.get("longName") or "").strip()
            if nm:
                self._name_cache[sym] = nm
                return nm
        except Exception:
            pass
        return ""

    def resolve_yf_ticker(self, symbol: str, market: str) -> List[str]:
        sym = symbol.strip().upper()
        if market.upper() == "US" or sym.startswith("^") or "=" in sym:
            return [sym]
        if sym.endswith(".TW") or sym.endswith(".TWO"):
            return [sym]
        if sym in self._tw_ticker_map:
            cached = self._tw_ticker_map[sym]
            other = f"{sym}.TWO" if cached.endswith(".TW") else f"{sym}.TW"
            return [cached, other]
        return [f"{sym}.TW", f"{sym}.TWO"]

    def _fetch_single_yf_quote(self, sym: str, market: str) -> Optional[QuoteData]:
        candidates = self.resolve_yf_ticker(sym, market)
        for yf_ticker in candidates:
            try:
                price: Optional[float] = None
                prev_close: Optional[float] = None
                company_name = ""
                with self._yf_lock:
                    ticker = yf.Ticker(yf_ticker)
                    # Prefer fast_info (real-time / latest market price) because history(period="5d")
                    # can return NaN for today's unfinished daily bar and lag by 1 trading day.
                    try:
                        fi = ticker.fast_info
                        lp = fi.get("lastPrice")
                        rp = fi.get("regularMarketPreviousClose") or fi.get("previousClose")
                        if lp is not None and math.isfinite(float(lp)) and float(lp) > 0:
                            price = float(lp)
                        if rp is not None and math.isfinite(float(rp)) and float(rp) > 0:
                            prev_close = float(rp)
                    except Exception:
                        pass

                    if price is None or prev_close is None or abs(price - prev_close) <= 1e-6:
                        hist = ticker.history(period="5d", auto_adjust=False)
                        if hist is not None and not hist.empty and "Close" in hist.columns:
                            closes = hist["Close"].dropna()
                            if not closes.empty:
                                if price is None or price <= 0:
                                    price = float(closes.iloc[-1])
                                if len(closes) >= 2 and (prev_close is None or abs(price - prev_close) <= 1e-6):
                                    cand_prev = float(closes.iloc[-2])
                                    if cand_prev > 0 and abs(price - cand_prev) > 1e-6:
                                        prev_close = cand_prev
                                elif prev_close is None:
                                    prev_close = price

                    if price is not None and price > 0:
                        company_name = self._resolve_company_name_yf(sym, ticker)

                if price is not None and price > 0:
                    if market.upper() == "TW" and not (sym.endswith(".TW") or sym.endswith(".TWO")):
                        self._tw_ticker_map[sym] = yf_ticker
                    return QuoteData(
                        symbol=sym,
                        price=price,
                        prev_close=prev_close if (prev_close is not None and prev_close > 0) else price,
                        currency="USD" if market.upper() == "US" else "TWD",
                        updated_at=_utcnow(),
                        source="yfinance",
                        company_name=company_name,
                    )
            except Exception as exc:
                logger.debug("yfinance quote error for %s: %s", yf_ticker, exc)
        return None

    def get_usd_twd_rate(self, force_refresh: bool = False) -> Tuple[float, datetime]:
        now_ts = time.time()
        if not force_refresh and self._fx_cache is not None:
            cached_ts, cached_rate, cached_dt = self._fx_cache
            if now_ts - cached_ts < self.ttl_seconds:
                return cached_rate, cached_dt

        try:
            rate: Optional[float] = None
            with self._yf_lock:
                ticker = yf.Ticker(self.FX_TICKER)
                try:
                    lp = ticker.fast_info.get("lastPrice")
                    if lp is not None and math.isfinite(float(lp)) and float(lp) > 0:
                        rate = float(lp)
                except Exception:
                    pass
                if rate is None:
                    hist = ticker.history(period="5d", auto_adjust=False)
                    if hist is not None and not hist.empty and "Close" in hist.columns:
                        closes = hist["Close"].dropna()
                        if not closes.empty:
                            rate = float(closes.iloc[-1])
            if rate is not None and rate > 0:
                dt = _utcnow()
                self._fx_cache = (now_ts, rate, dt)
                return rate, dt
        except Exception as exc:
            logger.warning("Failed to fetch USDTWD=X from yfinance: %s", exc)

        if self._fx_cache is not None:
            return self._fx_cache[1], self._fx_cache[2]
        return self.DEFAULT_USD_TWD, _utcnow()

    def get_quotes(
        self,
        symbols_with_market: List[Tuple[str, str]],
        force_refresh: bool = False,
    ) -> Tuple[Dict[str, QuoteData], float, datetime]:
        now_ts = time.time()
        results: Dict[str, QuoteData] = {}

        # Deduplicate
        unique_pairs: Dict[str, str] = {}
        for sym, mkt in symbols_with_market:
            unique_pairs[sym.strip().upper()] = mkt.upper()

        to_fetch: List[Tuple[str, str]] = []
        for sym, mkt in unique_pairs.items():
            cached = self._quote_cache.get(sym)
            if not force_refresh and cached is not None and (now_ts - cached[0] < self.ttl_seconds):
                results[sym] = cached[1]
            else:
                to_fetch.append((sym, mkt))

        # 1. Taiwan stocks/ETFs: fetch from official TWSE/TPEX MIS API FIRST (batch, ~0.2s, ~5s real-time during TW open).
        # During TW regular session, trust TWSE/TPEX MIS directly without overwriting with delayed yfinance;
        # outside TW session (weekends/holidays/pre-market where MIS returns z='-' so price == prev_close),
        # enrich with yfinance fast_info/5d history so last session's daily change is preserved.
        tw_open = is_tw_market_open()
        tw_to_fetch = [sym for sym, mkt in to_fetch if mkt == "TW"]
        if tw_to_fetch:
            tw_quotes = self._tw_fallback.fetch_tw_quotes(tw_to_fetch)
            for sym, q in tw_quotes.items():
                if q.company_name:
                    self._name_cache[sym] = q.company_name
                if not tw_open and abs(q.price - q.prev_close) <= 1e-6:
                    yf_q = self._fetch_single_yf_quote(sym, "TW")
                    if yf_q is not None and yf_q.price > 0 and abs(yf_q.price - yf_q.prev_close) > 1e-6:
                        if not yf_q.company_name and q.company_name:
                            yf_q.company_name = q.company_name
                        q = yf_q
                self._quote_cache[sym] = (now_ts, q)
                results[sym] = q

        # 2. US stocks/ETFs: during US regular market hours, prioritize Finnhub real-time API (when API key is set),
        # and automatically fall back to yfinance for any symbol missed or when Finnhub is unconfigured/off-hours.
        us_open = is_us_market_open()
        us_to_fetch = [sym for sym, mkt in to_fetch if mkt == "US" and sym not in results]
        if us_to_fetch and us_open and self._us_finnhub.enabled:
            fh_quotes = self._us_finnhub.fetch_us_quotes(us_to_fetch)
            for sym, q in fh_quotes.items():
                if not q.company_name:
                    q.company_name = self._name_cache.get(sym, "")
                elif sym not in self._name_cache:
                    self._name_cache[sym] = q.company_name
                self._quote_cache[sym] = (now_ts, q)
                results[sym] = q

        # 3. Remaining symbols (US off-hours / Finnhub fallback / any TW symbol missed by MIS) -> yfinance
        remaining_fetch: List[Tuple[str, str]] = [
            (sym, mkt) for sym, mkt in to_fetch if sym not in results
        ]
        for sym, mkt in remaining_fetch:
            q = self._fetch_single_yf_quote(sym, mkt)
            if q is not None:
                self._quote_cache[sym] = (now_ts, q)
                results[sym] = q
            elif sym in self._quote_cache:
                results[sym] = self._quote_cache[sym][1]

        usd_twd, fx_dt = self.get_usd_twd_rate(force_refresh=force_refresh)
        latest_dt = max((q.updated_at for q in results.values()), default=fx_dt)
        latest_dt = max(latest_dt, fx_dt)
        return results, usd_twd, latest_dt

    def resolve_company_names(self, symbols_with_market: List[Tuple[str, str]]) -> Dict[str, str]:
        resolved: Dict[str, str] = {}
        missing_tw: List[str] = []
        missing_us: List[str] = []
        seen: set[str] = set()

        for raw_sym, raw_mkt in symbols_with_market:
            sym = raw_sym.strip().upper()
            mkt = (raw_mkt or "TW").upper()
            if not sym or sym in seen:
                continue
            seen.add(sym)

            known = resolve_known_company_name(sym)
            if known:
                resolved[sym] = known
                self._name_cache[sym] = known
                continue
            cached_name = self._name_cache.get(sym)
            if cached_name and cached_name.upper() != sym:
                resolved[sym] = cached_name
                continue
            cached_q = self._quote_cache.get(sym)
            if cached_q and cached_q[1].company_name and cached_q[1].company_name.upper() != sym:
                resolved[sym] = cached_q[1].company_name
                self._name_cache[sym] = cached_q[1].company_name
                continue

            if mkt == "TW":
                missing_tw.append(sym)
            else:
                missing_us.append(sym)

        if missing_tw:
            try:
                tw_quotes = self._tw_fallback.fetch_tw_quotes(missing_tw)
                for sym, q in tw_quotes.items():
                    if q.company_name and q.company_name.upper() != sym:
                        resolved[sym] = q.company_name
                        self._name_cache[sym] = q.company_name
            except Exception as exc:
                logger.debug("TWSE/TPEX batch name resolution failed: %s", exc)

        for sym in missing_us:
            try:
                q = self._fetch_single_yf_quote(sym, "US")
                if q and q.company_name and q.company_name.upper() != sym:
                    resolved[sym] = q.company_name
                    self._name_cache[sym] = q.company_name
            except Exception as exc:
                logger.debug("US name resolution failed for %s: %s", sym, exc)

        return resolved

    _HIST_MEM_TTL = 300.0         # 5 minutes in-memory cache for DB historical closes
    _HIST_SYNC_COOLDOWN = 1800.0  # 30 minutes cooldown before re-querying yfinance on holidays/pre-market
    _HIST_EMPTY_COOLDOWN = 60.0   # 1 minute cooldown when a symbol returned empty history

    def _get_mem_cached_history(
        self,
        cache_key: str,
        query_start: date,
        end_date: date,
        now_ts: float,
    ) -> Optional[Dict[date, float]]:
        if os.environ.get("PYTEST_CURRENT_TEST"):
            return None
        mem_hit = self._hist_mem_cache.get(cache_key)
        if mem_hit is None:
            return None
        loaded_ts, cov_start, cov_end, data_map = mem_hit
        if (now_ts - loaded_ts) < self._HIST_MEM_TTL and cov_start <= query_start and cov_end >= end_date:
            return {d: p for d, p in data_map.items() if query_start <= d <= end_date}
        return None

    def _store_mem_cached_history(
        self,
        cache_key: str,
        query_start: date,
        end_date: date,
        data_map: Dict[date, float],
        now_ts: float,
    ) -> None:
        if os.environ.get("PYTEST_CURRENT_TEST"):
            return
        prev = self._hist_mem_cache.get(cache_key)
        if prev is not None and (now_ts - prev[0]) < self._HIST_MEM_TTL:
            merged = dict(prev[3])
            merged.update(data_map)
            cov_start = min(prev[1], query_start)
            cov_end = max(prev[2], end_date)
            self._hist_mem_cache[cache_key] = (now_ts, cov_start, cov_end, merged)
        else:
            if len(self._hist_mem_cache) > 256:
                self._hist_mem_cache.clear()
            self._hist_mem_cache[cache_key] = (now_ts, query_start, end_date, dict(data_map))

    def _load_and_sync_history(
        self,
        db: Session,
        cache_key: str,
        yf_candidates: List[str],
        start_date: date,
        end_date: date,
        preloaded_cached_map: Optional[Dict[date, float]] = None,
    ) -> Dict[date, float]:
        """
        Load cached daily closes from memory/DB; download only missing date range from yfinance
        and upsert back into `market_price_cache`.
        """
        # Fetch a slightly wider seed window (7 days before start_date) so ffill has a valid first value
        query_start = start_date - timedelta(days=7)
        now_ts = time.time()

        if preloaded_cached_map is None:
            mem_map = self._get_mem_cached_history(cache_key, query_start, end_date, now_ts)
            if mem_map is not None:
                return mem_map

            rows = (
                db.query(MarketPriceCache)
                .filter(
                    MarketPriceCache.symbol == cache_key,
                    MarketPriceCache.price_date >= query_start,
                    MarketPriceCache.price_date <= end_date,
                )
                .order_by(MarketPriceCache.price_date.asc())
                .all()
            )
            cached_map: Dict[date, float] = {r.price_date: r.close_price for r in rows}
        else:
            cached_map = dict(preloaded_cached_map)

        # Determine if we need to fetch from yfinance
        need_fetch = False
        fetch_start = query_start
        if not cached_map:
            need_fetch = True
        else:
            min_cached = min(cached_map.keys())
            max_cached = max(cached_map.keys())
            today_tw = datetime.now(ZoneInfo("Asia/Taipei")).date()
            target_wd = end_date
            if end_date >= today_tw:
                target_wd = end_date - timedelta(days=1)
            while target_wd.weekday() >= 5:
                target_wd -= timedelta(days=1)
            # If history starts well after start_date, fetch earlier segment too
            if min_cached > start_date + timedelta(days=5):
                need_fetch = True
                fetch_start = query_start
            # Refresh whenever latest cached close is older than the expected latest trading weekday
            elif max_cached < target_wd:
                need_fetch = True
                fetch_start = max_cached - timedelta(days=3)

        # Skip redundant yfinance retries during holidays/weekends/pre-market within cooldown window
        if need_fetch and not os.environ.get("PYTEST_CURRENT_TEST"):
            sync_info = self._hist_sync_ts.get((cache_key, end_date))
            if sync_info is not None:
                last_sync_ts, had_data = sync_info
                cooldown = self._HIST_SYNC_COOLDOWN if (had_data and cached_map) else self._HIST_EMPTY_COOLDOWN
                if (now_ts - last_sync_ts) < cooldown and fetch_start > query_start:
                    need_fetch = False
                elif not cached_map and (now_ts - last_sync_ts) < self._HIST_EMPTY_COOLDOWN:
                    need_fetch = False

        if need_fetch:
            yf_end = end_date + timedelta(days=1)
            for candidate in yf_candidates:
                try:
                    with self._yf_lock:
                        hist = yf.Ticker(candidate).history(
                            start=fetch_start.isoformat(),
                            end=yf_end.isoformat(),
                            auto_adjust=False,
                        )
                    if hist is not None and not hist.empty and "Close" in hist.columns:
                        closes = hist["Close"].dropna()
                        if not closes.empty:
                            # Remember resolved TW suffix
                            if candidate.endswith(".TW") or candidate.endswith(".TWO"):
                                base = candidate.replace(".TWO", "").replace(".TW", "")
                                if cache_key == base:
                                    self._tw_ticker_map[base] = candidate

                            fetched_map: Dict[date, float] = {}
                            for idx, val in closes.items():
                                d = idx.date() if hasattr(idx, "date") else pd.Timestamp(idx).date()
                                price = float(val)
                                if math.isfinite(price) and price > 0:
                                    fetched_map[d] = price

                            # Detect retrospective split adjustment on overlapping dates (>1% jump vs cache)
                            split_detected = False
                            if cached_map and fetch_start > query_start:
                                for d, new_p in fetched_map.items():
                                    old_p = cached_map.get(d)
                                    if old_p and old_p > 0 and abs(new_p - old_p) / old_p > 0.01:
                                        split_detected = True
                                        break

                            if split_detected:
                                logger.info(
                                    "Detected retrospective price discontinuity for %s; purging & re-fetching cache",
                                    cache_key,
                                )
                                db.query(MarketPriceCache).filter(MarketPriceCache.symbol == cache_key).delete(
                                    synchronize_session=False
                                )
                                cached_map.clear()
                                self._hist_mem_cache.pop(cache_key, None)
                                with self._yf_lock:
                                    full_hist = yf.Ticker(candidate).history(
                                        start=query_start.isoformat(),
                                        end=yf_end.isoformat(),
                                        auto_adjust=False,
                                    )
                                fetched_map = {}
                                if full_hist is not None and not full_hist.empty and "Close" in full_hist.columns:
                                    for idx, val in full_hist["Close"].dropna().items():
                                        d = idx.date() if hasattr(idx, "date") else pd.Timestamp(idx).date()
                                        price = float(val)
                                        if math.isfinite(price) and price > 0:
                                            fetched_map[d] = price

                            existing_rows = {
                                r.price_date: r
                                for r in db.query(MarketPriceCache)
                                .filter(
                                    MarketPriceCache.symbol == cache_key,
                                    MarketPriceCache.price_date.in_(list(fetched_map.keys())),
                                )
                                .all()
                            } if fetched_map else {}

                            new_records = []
                            dirty = split_detected
                            for d, price in fetched_map.items():
                                cached_map[d] = price
                                existing_row = existing_rows.get(d)
                                if existing_row is None:
                                    new_records.append(
                                        MarketPriceCache(
                                            symbol=cache_key,
                                            price_date=d,
                                            close_price=price,
                                        )
                                    )
                                    dirty = True
                                elif abs(existing_row.close_price - price) > 1e-6:
                                    existing_row.close_price = price
                                    dirty = True
                            if new_records:
                                db.bulk_save_objects(new_records)
                            if dirty:
                                db.commit()
                            break
                except Exception as exc:
                    db.rollback()
                    logger.debug("Historical download failed for %s: %s", candidate, exc)

            if len(self._hist_sync_ts) > 512:
                self._hist_sync_ts.clear()
            self._hist_sync_ts[(cache_key, end_date)] = (now_ts, bool(cached_map))

        if cached_map:
            self._store_mem_cached_history(cache_key, query_start, end_date, cached_map, now_ts)

        return cached_map

    def get_historical_closes(
        self,
        db: Session,
        symbols_with_market: List[Tuple[str, str]],
        start_date: date,
        end_date: date,
    ) -> Tuple[Dict[str, Dict[date, float]], Dict[date, float]]:
        price_series: Dict[str, Dict[date, float]] = {}
        unique_pairs = {s.strip().upper(): m.upper() for s, m in symbols_with_market}
        query_start = start_date - timedelta(days=7)
        now_ts = time.time()

        # 1. Serve any warm symbols directly from in-memory cache; batch-load the rest in ONE DB query
        all_keys = list(unique_pairs.keys()) + [self.FX_TICKER]
        mem_hits: Dict[str, Dict[date, float]] = {}
        db_keys_needed: List[str] = []
        for key in all_keys:
            hit = self._get_mem_cached_history(key, query_start, end_date, now_ts)
            if hit is not None:
                mem_hits[key] = hit
            else:
                db_keys_needed.append(key)

        db_maps: Dict[str, Dict[date, float]] = {k: {} for k in db_keys_needed}
        if db_keys_needed:
            rows = (
                db.query(
                    MarketPriceCache.symbol,
                    MarketPriceCache.price_date,
                    MarketPriceCache.close_price,
                )
                .filter(
                    MarketPriceCache.symbol.in_(db_keys_needed),
                    MarketPriceCache.price_date >= query_start,
                    MarketPriceCache.price_date <= end_date,
                )
                .order_by(MarketPriceCache.price_date.asc())
                .all()
            )
            for sym_k, p_date, close_p in rows:
                db_maps.setdefault(sym_k, {})[p_date] = close_p

        for sym, mkt in unique_pairs.items():
            if sym in mem_hits:
                price_series[sym] = mem_hits[sym]
            else:
                candidates = self.resolve_yf_ticker(sym, mkt)
                price_series[sym] = self._load_and_sync_history(
                    db=db,
                    cache_key=sym,
                    yf_candidates=candidates,
                    start_date=start_date,
                    end_date=end_date,
                    preloaded_cached_map=db_maps.get(sym, {}),
                )

        if self.FX_TICKER in mem_hits:
            fx_series = mem_hits[self.FX_TICKER]
        else:
            fx_series = self._load_and_sync_history(
                db=db,
                cache_key=self.FX_TICKER,
                yf_candidates=[self.FX_TICKER],
                start_date=start_date,
                end_date=end_date,
                preloaded_cached_map=db_maps.get(self.FX_TICKER, {}),
            )
        return price_series, fx_series

    def get_benchmark_history(
        self,
        db: Session,
        benchmark_symbol: str,
        start_date: date,
        end_date: date,
    ) -> Dict[date, float]:
        sym = benchmark_symbol.strip().upper()
        candidates = [sym]
        if is_tw_symbol(sym) and not (sym.endswith(".TW") or sym.endswith(".TWO")):
            candidates = [f"{sym}.TW", f"{sym}.TWO"]
        series = self._load_and_sync_history(
            db=db,
            cache_key=sym,
            yf_candidates=candidates,
            start_date=start_date,
            end_date=end_date,
        )
        # Overlay latest live benchmark price onto end_date so Benchmark KPIs & curve stay live
        today_tw = datetime.now(ZoneInfo("Asia/Taipei")).date()
        latest_wd = today_tw - timedelta(days=1)
        while latest_wd.weekday() >= 5:
            latest_wd -= timedelta(days=1)
        if end_date >= latest_wd and (end_date >= today_tw or end_date not in series):
            mkt = "TW" if (sym in ("^TWII", "^TWOII") or is_tw_symbol(sym)) else "US"
            try:
                quotes, _, _ = self.get_quotes([(sym, mkt)], force_refresh=False)
                q = quotes.get(sym)
                if q and q.price > 0:
                    series[end_date] = q.price
            except Exception:
                pass
        return series

    def get_dividend_history(
        self,
        symbol: str,
        market: str,
        start_date: date,
        end_date: date,
        db: Optional[Session] = None,
    ) -> Dict[date, float]:
        """Fetch historical per-share cash dividends via yfinance with DB persistence & safe TTL caching."""
        sym = symbol.strip().upper()
        now_ts = time.time()
        cached = self._div_cache.get(sym)
        if cached is not None:
            cached_ts, cached_map, fetch_ok = cached
            # Successful responses (even empty for non-dividend stocks) cache for 6h;
            # genuine network failures only cache for 30s to allow fast recovery.
            ttl = 21600.0 if (fetch_ok or cached_map) else 30.0
            if (now_ts - cached_ts) < ttl:
                return {d: v for d, v in cached_map.items() if start_date <= d <= end_date}

        all_divs: Dict[date, float] = {}
        fetch_succeeded = False
        candidates = self.resolve_yf_ticker(sym, market)
        for candidate in candidates:
            try:
                with self._yf_lock:
                    divs = yf.Ticker(candidate).dividends
                fetch_succeeded = True
                if divs is not None and not divs.empty:
                    if candidate.endswith(".TW") or candidate.endswith(".TWO"):
                        base = candidate.replace(".TWO", "").replace(".TW", "")
                        if sym == base:
                            self._tw_ticker_map[base] = candidate
                    for idx, val in divs.items():
                        d = idx.date() if hasattr(idx, "date") else pd.Timestamp(idx).date()
                        amt = float(val)
                        if math.isfinite(amt) and amt > 0:
                            all_divs[d] = amt
                    break
            except Exception as exc:
                logger.debug("yfinance dividend fetch failed for %s: %s", candidate, exc)

        # Persist non-empty results into DB cache; fall back to DB cache if external API flaked
        if db is not None:
            try:
                if all_divs:
                    existing_rows = {
                        r.ex_date: r
                        for r in db.query(MarketDividendCache).filter(MarketDividendCache.symbol == sym).all()
                    }
                    dirty = False
                    for d, amt in all_divs.items():
                        row = existing_rows.get(d)
                        if row is None:
                            db.add(MarketDividendCache(symbol=sym, ex_date=d, per_share=amt))
                            dirty = True
                        elif abs(row.per_share - amt) > 1e-6:
                            row.per_share = amt
                            dirty = True
                    if dirty:
                        db.commit()
                else:
                    rows = db.query(MarketDividendCache).filter(MarketDividendCache.symbol == sym).all()
                    for r in rows:
                        if r.per_share > 0:
                            all_divs[r.ex_date] = r.per_share
            except Exception as exc:
                db.rollback()
                logger.debug("MarketDividendCache sync error for %s: %s", sym, exc)

        self._div_cache[sym] = (now_ts, all_divs, fetch_succeeded)
        return {d: v for d, v in all_divs.items() if start_date <= d <= end_date}

    def get_split_history(
        self,
        symbol: str,
        market: str,
        start_date: date,
        end_date: date,
    ) -> Dict[date, float]:
        """Fetch historical stock split ratios via yfinance with safe TTL caching."""
        sym = symbol.strip().upper()
        now_ts = time.time()
        cached = self._split_cache.get(sym)
        if cached is not None:
            cached_ts, cached_map, fetch_ok = cached
            # Successful responses (including empty splits for 95%+ stocks) cache for 6h;
            # genuine network failures only cache for 30s.
            ttl = 21600.0 if (fetch_ok or cached_map) else 30.0
            if (now_ts - cached_ts) < ttl:
                return {d: r for d, r in cached_map.items() if start_date <= d <= end_date}

        all_splits: Dict[date, float] = {}
        fetch_succeeded = False
        candidates = self.resolve_yf_ticker(sym, market)
        for candidate in candidates:
            try:
                with self._yf_lock:
                    splits = yf.Ticker(candidate).splits
                fetch_succeeded = True
                if splits is not None and not splits.empty:
                    if candidate.endswith(".TW") or candidate.endswith(".TWO"):
                        base = candidate.replace(".TWO", "").replace(".TW", "")
                        if sym == base:
                            self._tw_ticker_map[base] = candidate
                    for idx, val in splits.items():
                        d = idx.date() if hasattr(idx, "date") else pd.Timestamp(idx).date()
                        ratio = float(val)
                        if math.isfinite(ratio) and ratio > 0 and abs(ratio - 1.0) > 1e-4:
                            all_splits[d] = ratio
                    break
            except Exception as exc:
                logger.debug("yfinance split fetch failed for %s: %s", candidate, exc)

        self._split_cache[sym] = (now_ts, all_splits, fetch_succeeded)
        return {d: r for d, r in all_splits.items() if start_date <= d <= end_date}


# Singleton provider instance (replaceable in tests via dependency override)
_default_provider = YFinanceMarketDataProvider()


def get_market_data_provider() -> MarketDataProvider:
    return _default_provider
