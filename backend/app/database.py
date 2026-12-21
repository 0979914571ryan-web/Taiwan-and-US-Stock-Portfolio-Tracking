from sqlalchemy import create_engine, event
from sqlalchemy.orm import DeclarativeBase, sessionmaker
from app.config import get_settings

settings = get_settings()

def _normalize_database_url(url: str) -> str:
    """Normalize Render / Neon / Railway postgres:// or postgresql:// URLs for SQLAlchemy + psycopg2."""
    u = url.strip()
    if u.startswith("postgres://"):
        return "postgresql+psycopg2://" + u[len("postgres://") :]
    if u.startswith("postgresql://"):
        return "postgresql+psycopg2://" + u[len("postgresql://") :]
    return u


_db_url = _normalize_database_url(settings.database_url)
_is_sqlite = _db_url.startswith("sqlite")

connect_args = {}
engine_kwargs = {"pool_pre_ping": True}
if _is_sqlite:
    connect_args = {"check_same_thread": False, "timeout": 15}
else:
    # Keep connections resilient with serverless PostgreSQL (e.g. Neon scale-to-zero / idle drops)
    connect_args = {
        "connect_timeout": 15,
        "keepalives": 1,
        "keepalives_idle": 30,
        "keepalives_interval": 10,
        "keepalives_count": 5,
    }
    engine_kwargs["pool_recycle"] = 300
    engine_kwargs["pool_size"] = 3
    engine_kwargs["max_overflow"] = 5
    engine_kwargs["pool_timeout"] = 15

engine = create_engine(
    _db_url,
    connect_args=connect_args,
    **engine_kwargs,
)

if _is_sqlite:
    @event.listens_for(engine, "connect")
    def _set_sqlite_pragmas(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA synchronous=NORMAL")
            cursor.execute("PRAGMA busy_timeout=15000")
            cursor.execute("PRAGMA foreign_keys=ON")
        finally:
            cursor.close()

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


class Base(DeclarativeBase):
    pass


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
