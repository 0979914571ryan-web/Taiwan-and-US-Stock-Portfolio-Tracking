from functools import lru_cache
from typing import List, Optional
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    environment: str = "development"  # development / production
    enable_docs: Optional[bool] = None  # Defaults to False in production, True in development

    database_url: str = "sqlite:///./portfolio.db"
    jwt_secret_key: str = "dev-secret-key-please-change-in-production-32chars"
    jwt_algorithm: str = "HS256"
    jwt_expire_minutes: int = 1440  # 24 hours

    initial_username: str = ""
    initial_password: str = ""
    allow_public_registration: bool = True
    ai_daily_limit_per_user: int = 20  # Per non-admin user daily AI parse limit (0 = unlimited)
    max_upload_bytes: int = 10 * 1024 * 1024  # 10 MB
    rate_limit_enabled: bool = True

    quote_cache_ttl_seconds: int = 5
    auto_refresh_quotes_seconds: int = 60
    auto_sync_dividends_seconds: int = 3600
    enable_background_scheduler: bool = True
    cors_origins: str = "http://localhost:5173,http://127.0.0.1:5173,http://localhost:3000"
    cookie_secure: bool = False
    cookie_samesite: str = "lax"  # lax (same-domain) / none (cross-domain HTTPS e.g. Cloudflare Pages + Render)

    ai_provider: str = "gemini"  # gemini / openai_compatible
    ai_api_key: str = ""
    ai_model: str = ""
    ai_base_url: str = ""
    gemini_api_key: str = ""
    openai_api_key: str = ""
    finnhub_api_key: str = ""

    @property
    def is_production(self) -> bool:
        return self.environment.strip().lower() in ("prod", "production")

    @property
    def docs_enabled(self) -> bool:
        if self.enable_docs is not None:
            return bool(self.enable_docs)
        return not self.is_production

    @property
    def cors_origin_list(self) -> List[str]:
        return [o.strip().rstrip("/") for o in self.cors_origins.split(",") if o.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()
