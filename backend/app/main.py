import asyncio
import logging
import os
import threading
import time
from contextlib import asynccontextmanager
from datetime import date

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import inspect, text
from sqlalchemy.exc import InterfaceError, OperationalError

from app.auth import hash_password
from app.config import get_settings
from app.database import Base, SessionLocal, engine, get_db
from app.models import Account, Dividend, Transaction, User
from app.routers import accounts, admin as admin_router, auth, paper as paper_router, portfolio, settings as settings_router, transactions
from app.services.accounting import compute_accounting_state
from app.services.dividend_sync import sync_dividends_from_market
from app.services.market_data import get_market_data_provider, is_tw_market_open, is_us_market_open
from app.services.portfolio_builder import (
    orm_to_account_configs,
    orm_to_dividend_records,
    orm_to_tx_records,
    today_taipei,
)

cfg = get_settings()
logger = logging.getLogger(__name__)


def _ensure_multi_user_schema() -> None:
    """
    Idempotently upgrade legacy single-user DBs (SQLite & PostgreSQL) to multi-user:
    - Adds `users.is_admin` (marking the first/admin user as admin)
    - Adds `accounts.user_id` and replaces global UNIQUE(name) with UNIQUE(user_id, name)
    - Assigns all pre-existing accounts to the admin user without losing any transactions/dividends.
    """
    insp = inspect(engine)
    table_names = set(insp.get_table_names())
    if "users" not in table_names or "accounts" not in table_names:
        return

    user_cols = {c["name"] for c in insp.get_columns("users")}
    acct_cols = {c["name"] for c in insp.get_columns("accounts")}
    tx_cols = {c["name"] for c in insp.get_columns("transactions")} if "transactions" in table_names else set()
    dialect = engine.dialect.name
    needs_sqlite_acct_rebuild = "user_id" not in acct_cols and dialect == "sqlite"

    with engine.begin() as conn:
        if "transactions" in table_names:
            if "target_symbol" not in tx_cols:
                conn.execute(text("ALTER TABLE transactions ADD COLUMN target_symbol VARCHAR(32)"))
            if "target_name" not in tx_cols:
                conn.execute(text("ALTER TABLE transactions ADD COLUMN target_name VARCHAR(128)"))
        if "dividends" in table_names:
            div_indexes = {ix["name"] for ix in insp.get_indexes("dividends")}
            if "ix_dividends_acct_sym_date" not in div_indexes:
                conn.execute(
                    text("CREATE INDEX IF NOT EXISTS ix_dividends_acct_sym_date ON dividends (account_id, symbol, pay_date)")
                )
        if "is_admin" not in user_cols:
            conn.execute(text("ALTER TABLE users ADD COLUMN is_admin BOOLEAN NOT NULL DEFAULT FALSE"))
            # Mark 'admin' (or earliest user) as administrator
            row = conn.execute(
                text("SELECT id FROM users ORDER BY CASE WHEN lower(username)='admin' THEN 0 ELSE 1 END, id ASC LIMIT 1")
            ).fetchone()
            if row:
                conn.execute(text("UPDATE users SET is_admin = TRUE WHERE id = :uid"), {"uid": row[0]})
        if "is_viewer" not in user_cols:
            conn.execute(text("ALTER TABLE users ADD COLUMN is_viewer BOOLEAN NOT NULL DEFAULT FALSE"))

        # Find admin user id for backfilling existing accounts
        admin_row = conn.execute(
            text("SELECT id FROM users ORDER BY is_admin DESC, id ASC LIMIT 1")
        ).fetchone()
        admin_id = admin_row[0] if admin_row else None

        # Ensure at least one user is admin if users exist
        if admin_id is not None:
            has_admin = conn.execute(text("SELECT COUNT(*) FROM users WHERE is_admin = TRUE")).scalar()
            if not has_admin:
                conn.execute(text("UPDATE users SET is_admin = TRUE WHERE id = :uid"), {"uid": admin_id})

        if "user_id" not in acct_cols and not needs_sqlite_acct_rebuild:
            conn.execute(text("ALTER TABLE accounts ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE"))
            if admin_id is not None:
                conn.execute(text("UPDATE accounts SET user_id = :uid WHERE user_id IS NULL"), {"uid": admin_id})
            try:
                conn.execute(text("ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_name_key"))
            except Exception:
                pass
            try:
                conn.execute(text("ALTER TABLE accounts ADD CONSTRAINT uq_account_user_name UNIQUE (user_id, name)"))
            except Exception:
                pass
        elif "user_id" in acct_cols and admin_id is not None:
            # Backfill any orphaned accounts with NULL user_id
            conn.execute(text("UPDATE accounts SET user_id = :uid WHERE user_id IS NULL"), {"uid": admin_id})

    if needs_sqlite_acct_rebuild:
        # PRAGMA foreign_keys MUST be toggled outside an active transaction in SQLite
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as raw_conn:
            raw_conn.execute(text("PRAGMA foreign_keys=OFF"))
            try:
                raw_conn.execute(text("BEGIN"))
                raw_conn.execute(
                    text(
                        """
                        CREATE TABLE accounts_new (
                            id INTEGER NOT NULL PRIMARY KEY,
                            user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                            name VARCHAR(100) NOT NULL,
                            account_type VARCHAR(32) NOT NULL,
                            currency VARCHAR(8) NOT NULL,
                            note TEXT,
                            tw_fee_rate FLOAT NOT NULL,
                            tw_fee_discount FLOAT NOT NULL,
                            tw_min_fee FLOAT NOT NULL,
                            tw_odd_lot_min_fee FLOAT NOT NULL,
                            tw_tax_rate FLOAT NOT NULL,
                            tw_etf_tax_rate FLOAT NOT NULL,
                            us_fee_rate FLOAT NOT NULL,
                            us_min_fee FLOAT NOT NULL,
                            us_fee_free BOOLEAN NOT NULL,
                            us_dividend_tax_rate FLOAT NOT NULL,
                            default_margin_rate FLOAT NOT NULL,
                            default_pledge_rate FLOAT NOT NULL,
                            maintenance_alert_threshold FLOAT NOT NULL,
                            created_at DATETIME NOT NULL,
                            CONSTRAINT uq_account_user_name UNIQUE (user_id, name)
                        )
                        """
                    )
                )
                raw_conn.execute(
                    text(
                        """
                        INSERT INTO accounts_new (
                            id, user_id, name, account_type, currency, note,
                            tw_fee_rate, tw_fee_discount, tw_min_fee, tw_odd_lot_min_fee,
                            tw_tax_rate, tw_etf_tax_rate, us_fee_rate, us_min_fee, us_fee_free,
                            us_dividend_tax_rate, default_margin_rate, default_pledge_rate,
                            maintenance_alert_threshold, created_at
                        )
                        SELECT
                            id, :uid, name, account_type, currency, note,
                            tw_fee_rate, tw_fee_discount, tw_min_fee, tw_odd_lot_min_fee,
                            tw_tax_rate, tw_etf_tax_rate, us_fee_rate, us_min_fee, us_fee_free,
                            us_dividend_tax_rate, default_margin_rate, default_pledge_rate,
                            maintenance_alert_threshold, created_at
                        FROM accounts
                        """
                    ),
                    {"uid": admin_id},
                )
                raw_conn.execute(text("DROP TABLE accounts"))
                raw_conn.execute(text("ALTER TABLE accounts_new RENAME TO accounts"))
                raw_conn.execute(text("CREATE INDEX IF NOT EXISTS ix_accounts_id ON accounts (id)"))
                raw_conn.execute(text("CREATE INDEX IF NOT EXISTS ix_accounts_user_id ON accounts (user_id)"))
                raw_conn.execute(text("COMMIT"))
            except Exception:
                raw_conn.execute(text("ROLLBACK"))
                raise
            finally:
                raw_conn.execute(text("PRAGMA foreign_keys=ON"))


_DB_INIT_LOCK = threading.Lock()
_DB_INITIALIZED = False
_LAST_API_ACTIVITY_TS = 0.0
_LAST_DB_TOUCH_TS = 0.0
_POOL_DIRTY = False
_IDLE_DB_THRESHOLD_SECONDS = 300.0  # Allow serverless Postgres (Neon) to auto-suspend when no user is active
_ACTIVE_SYMBOLS_CACHE_TTL = 900.0  # 15 minutes in-memory symbol list cache to avoid repeating DB scans
_ACTIVE_SYMBOLS_CACHE: tuple[float, list[tuple[str, str]]] = (0.0, [])


def _is_db_quota_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return "exceeded the quota" in msg or "compute time quota" in msg or "quota" in msg and "upgrade your plan" in msg


def _format_db_error_detail(exc: Exception) -> str:
    if _is_db_quota_error(exc):
        return "資料庫（Neon）已達本月免費額度上限，請前往 Neon 控制台檢查額度、升級方案或更換資料庫連線。"
    return "資料庫連線暫時中斷或正在喚醒中，請稍等 5～10 秒後重試。"


def _ensure_db_ready() -> None:
    """Idempotently initialize tables, schema migrations, and optional seed user."""
    global _DB_INITIALIZED, _POOL_DIRTY, _LAST_DB_TOUCH_TS
    if _DB_INITIALIZED:
        return
    with _DB_INIT_LOCK:
        if _DB_INITIALIZED:
            return
        Base.metadata.create_all(bind=engine)
        _ensure_multi_user_schema()

        if cfg.initial_username and cfg.initial_password:
            db = SessionLocal()
            try:
                if db.query(User).count() == 0:
                    db.add(
                        User(
                            username=cfg.initial_username.strip(),
                            password_hash=hash_password(cfg.initial_password),
                            is_admin=True,
                        )
                    )
                    db.commit()
            finally:
                db.close()

        _DB_INITIALIZED = True
        _POOL_DIRTY = True
        _LAST_DB_TOUCH_TS = time.monotonic()


def _has_recent_user_activity(now_monotonic: float | None = None) -> bool:
    if _LAST_API_ACTIVITY_TS <= 0:
        return False
    now = time.monotonic() if now_monotonic is None else now_monotonic
    return (now - _LAST_API_ACTIVITY_TS) < _IDLE_DB_THRESHOLD_SECONDS


def _refresh_active_quotes_sync() -> None:
    global _ACTIVE_SYMBOLS_CACHE, _POOL_DIRTY, _LAST_DB_TOUCH_TS
    now_mono = time.monotonic()
    cached_ts, cached_symbols = _ACTIVE_SYMBOLS_CACHE
    if cached_ts > 0 and (now_mono - cached_ts) < _ACTIVE_SYMBOLS_CACHE_TTL:
        symbols_with_market = list(cached_symbols)
    else:
        symbols_with_market = []
        seen = set()
        today = today_taipei()
        db = SessionLocal()
        try:
            for u in db.query(User).all():
                accts_orm = db.query(Account).filter(Account.user_id == u.id).all()
                if not accts_orm:
                    continue
                acct_ids = [a.id for a in accts_orm]
                txs = orm_to_tx_records(db.query(Transaction).filter(Transaction.account_id.in_(acct_ids)).all())
                if not txs:
                    continue
                divs = orm_to_dividend_records(db.query(Dividend).filter(Dividend.account_id.in_(acct_ids)).all())
                state = compute_accounting_state(
                    orm_to_account_configs(accts_orm), txs, divs, as_of_date=today, strict=False
                )
                for (_, sym, _), lots in state.lots.items():
                    if lots and sym not in seen:
                        symbols_with_market.append((sym, lots[0].market))
                        seen.add(sym)
            _ACTIVE_SYMBOLS_CACHE = (now_mono, list(symbols_with_market))
            _POOL_DIRTY = True
            _LAST_DB_TOUCH_TS = now_mono
        except Exception as exc:
            logger.debug("Scheduled quote refresh DB read failed: %s", exc)
            return
        finally:
            # Release DB connection immediately before external market-data HTTP calls
            db.close()

    if symbols_with_market:
        try:
            provider = get_market_data_provider()
            provider.get_quotes(symbols_with_market, force_refresh=True)
        except Exception as exc:
            logger.debug("Scheduled quote refresh fetch failed: %s", exc)


def _sync_dividends_sync() -> None:
    global _POOL_DIRTY, _LAST_DB_TOUCH_TS
    db = SessionLocal()
    try:
        if db.query(Transaction).count() == 0:
            return
        provider = get_market_data_provider()
        sync_dividends_from_market(db, provider)
        _POOL_DIRTY = True
        _LAST_DB_TOUCH_TS = time.monotonic()
    except Exception as exc:
        logger.debug("Scheduled dividend sync failed: %s", exc)
    finally:
        db.close()


async def _idle_db_pool_reaper_loop() -> None:
    """Close idle DB pool sockets after inactivity so serverless Postgres (Neon) always auto-suspends."""
    global _POOL_DIRTY
    while True:
        await asyncio.sleep(60)
        if not _POOL_DIRTY:
            continue
        last_touch = max(_LAST_API_ACTIVITY_TS, _LAST_DB_TOUCH_TS)
        if last_touch > 0 and (time.monotonic() - last_touch) >= _IDLE_DB_THRESHOLD_SECONDS:
            _POOL_DIRTY = False
            try:
                await asyncio.to_thread(engine.dispose)
                logger.info("Disposed idle DB connection pool so serverless Postgres can suspend cleanly.")
            except Exception:
                pass


async def _periodic_quote_loop(interval_seconds: int) -> None:
    interval = max(30, interval_seconds)
    while True:
        await asyncio.sleep(interval)
        # Never wake serverless Postgres (Neon) when no user is active or both markets are closed
        if not _DB_INITIALIZED or not _has_recent_user_activity():
            continue
        if not (is_tw_market_open() or is_us_market_open()):
            continue
        await asyncio.to_thread(_refresh_active_quotes_sync)


async def _periodic_dividend_loop(interval_seconds: int) -> None:
    interval = max(300, interval_seconds)
    while True:
        await asyncio.sleep(interval)
        # Only run background dividend sync while a user is actively using the app
        if not _DB_INITIALIZED or not _has_recent_user_activity():
            continue
        await asyncio.to_thread(_sync_dividends_sync)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Enforce strong JWT secret in production; warn in development
    weak_jwt = (
        cfg.jwt_secret_key.startswith("dev-secret-key")
        or cfg.jwt_secret_key.startswith("change-this")
        or cfg.jwt_secret_key == "please-change-me-in-production-secret"
        or len(cfg.jwt_secret_key) < 32
    )
    if not os.environ.get("PYTEST_CURRENT_TEST") and weak_jwt:
        if cfg.is_production:
            raise RuntimeError(
                "SECURITY ERROR: Refusing to start in production with a weak or default JWT_SECRET_KEY. "
                "Generate a strong 32+ char key (e.g. `openssl rand -hex 32`) and set JWT_SECRET_KEY in .env."
            )
        logger.warning(
            "SECURITY WARNING: JWT_SECRET_KEY is using a weak or default value. "
            "Set a strong random 32+ char JWT_SECRET_KEY in .env before exposing externally."
        )

    # Ensure database tables exist and migrate legacy single-user DB cleanly.
    # If the DB is temporarily unreachable or over quota at boot, degrade gracefully so /api/health
    # stays responsive and API requests return clear 503 messages instead of an infinite crash-loop.
    try:
        _ensure_db_ready()
    except (OperationalError, InterfaceError) as exc:
        logger.error("Database unavailable during startup (will retry on first request): %s", exc)

    bg_tasks = []
    if not os.environ.get("PYTEST_CURRENT_TEST"):
        # Always run the lightweight idle DB pool reaper so startup/idle connections never keep Neon awake
        bg_tasks.append(asyncio.create_task(_idle_db_pool_reaper_loop()))
        if cfg.enable_background_scheduler:
            bg_tasks.append(asyncio.create_task(_periodic_quote_loop(cfg.auto_refresh_quotes_seconds)))
            bg_tasks.append(asyncio.create_task(_periodic_dividend_loop(cfg.auto_sync_dividends_seconds)))
            logger.info(
                "Background scheduler enabled (activity-gated): quotes every %ds (market hours only), dividends every %ds",
                cfg.auto_refresh_quotes_seconds,
                cfg.auto_sync_dividends_seconds,
            )

    try:
        yield
    finally:
        for task in bg_tasks:
            task.cancel()
        if bg_tasks:
            await asyncio.gather(*bg_tasks, return_exceptions=True)


app = FastAPI(
    title="個人台美股整合資產追蹤與槓桿風控系統",
    version="1.0.0",
    lifespan=lifespan,
    docs_url="/docs" if cfg.docs_enabled else None,
    redoc_url="/redoc" if cfg.docs_enabled else None,
    openapi_url="/openapi.json" if cfg.docs_enabled else None,
)


@app.middleware("http")
async def _security_headers_middleware(request: Request, call_next):
    global _LAST_API_ACTIVITY_TS, _LAST_DB_TOUCH_TS, _POOL_DIRTY
    is_api_route = request.url.path.startswith("/api/") and request.url.path != "/api/health"
    is_real_api_call = is_api_route and request.method != "OPTIONS"
    try:
        if is_real_api_call:
            _POOL_DIRTY = True
            _LAST_DB_TOUCH_TS = time.monotonic()
            if not _DB_INITIALIZED and get_db not in app.dependency_overrides:
                await asyncio.to_thread(_ensure_db_ready)
        response = await call_next(request)
        # Only count genuine successful API responses (not 401/404 bot probes) as user activity
        if is_real_api_call and response.status_code < 400:
            _LAST_API_ACTIVITY_TS = time.monotonic()
    except (OperationalError, InterfaceError) as exc:
        logger.warning("Database connection error on %s %s: %s", request.method, request.url.path, exc)
        response = JSONResponse(
            status_code=503,
            content={"detail": _format_db_error_detail(exc)},
        )
    except Exception:
        # Handling unhandled exceptions inside this middleware (which sits INSIDE CORSMiddleware)
        # guarantees Access-Control-Allow-Origin headers are preserved instead of Starlette's
        # outer ServerErrorMiddleware stripping CORS and triggering fake network errors in browsers.
        logger.exception("Unhandled error on %s %s", request.method, request.url.path)
        response = JSONResponse(
            status_code=500,
            content={"detail": "伺服器處理請求時發生暫時性錯誤，請稍後重試。"},
        )
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    return response

_cors_origins = cfg.cors_origin_list
_cors_allow_credentials = True
if "*" in _cors_origins:
    logger.warning("CORS_ORIGINS contains '*'; disabling allow_credentials for security.")
    _cors_allow_credentials = False

app.add_middleware(GZipMiddleware, minimum_size=1000)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_credentials=_cors_allow_credentials,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],
)

app.include_router(auth.router)
app.include_router(admin_router.router)
app.include_router(accounts.router)
app.include_router(transactions.router)
app.include_router(portfolio.router)
app.include_router(paper_router.router)
app.include_router(settings_router.router)


@app.exception_handler(OperationalError)
@app.exception_handler(InterfaceError)
async def _db_connection_exception_handler(request: Request, exc: Exception):
    logger.warning("Database connection error on %s %s: %s", request.method, request.url.path, exc)
    return JSONResponse(
        status_code=503,
        content={"detail": _format_db_error_detail(exc)},
    )


@app.exception_handler(Exception)
async def _unhandled_exception_handler(request: Request, exc: Exception):
    # Returning a JSONResponse inside FastAPI's ExceptionMiddleware ensures CORSMiddleware
    # still attaches Access-Control-Allow-Origin headers instead of browsers reporting a fake network error.
    logger.exception("Unhandled error on %s %s", request.method, request.url.path)
    return JSONResponse(
        status_code=500,
        content={"detail": "伺服器處理請求時發生暫時性錯誤，請稍後重試。"},
    )


@app.get("/api/health")
async def health_check():
    return {"status": "ok", "db_initialized": _DB_INITIALIZED}
