"""Configuration from environment variables (and a local .env file). Secrets never have defaults."""

from __future__ import annotations

import base64
import binascii
from typing import Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_ignore_empty=True, extra="ignore")

    APP_ENV: Literal["development", "test", "production"] = "development"
    PORT: int = 3000
    PUBLIC_BASE_URL: str = "http://localhost:3000"
    CORS_ORIGINS: str = ""
    LOG_LEVEL: str = "INFO"

    DATABASE_URL: str
    # Neon (`neon init`) sets DATABASE_URL to its pooled (PgBouncer) host and this to the direct host.
    # The app keeps its own pool and the migration runner holds a session-level advisory lock, which a
    # transaction-mode pooler cannot keep, so the direct URL wins when both are present.
    DATABASE_URL_UNPOOLED: str | None = None
    DB_POOL_MAX: int = 10

    @property
    def database_url(self) -> str:
        """The URL every connection uses: the direct (unpooled) one when it is set."""
        return self.DATABASE_URL_UNPOOLED or self.DATABASE_URL

    JWT_SECRET: str = Field(min_length=32)
    DATA_ENCRYPTION_KEY: str
    HASH_PEPPER: str = Field(min_length=16)
    CRON_SECRET: str | None = None

    HEPAID_BASE_URL: str = "https://hepaid-be-dev-14573850302.europe-west1.run.app/v1"
    HEPAID_SECRET_KEY: str | None = None
    HEPAID_WEBHOOK_SECRET: str | None = None

    DOJAH_BASE_URL: str = "https://sandbox.dojah.io"
    DOJAH_APP_ID: str | None = None
    DOJAH_SECRET_KEY: str | None = None
    KYC_ENFORCE_UNIQUE_IDENTITY: bool = False

    SMTP_HOST: str | None = None
    SMTP_PORT: int = 587
    SMTP_SECURE: bool = False
    SMTP_USER: str | None = None
    SMTP_PASSWORD: str | None = None
    EMAIL_FROM: str = "PaySplit <noreply@talentnation.ai>"

    SCHEDULER_ENABLED: bool = False
    SCHEDULER_INTERVAL_SECONDS: int = Field(default=30, ge=5)

    LIMIT_VERIFIED_PER_TRANSFER: int = Field(default=500_000_000, gt=0)
    LIMIT_VERIFIED_DAILY_OUTBOUND: int = Field(default=2_000_000_000, gt=0)

    RATE_LIMIT_ENABLED: bool = True

    @field_validator("DATA_ENCRYPTION_KEY")
    @classmethod
    def _key_is_32_bytes(cls, v: str) -> str:
        try:
            raw = base64.b64decode(v, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError("DATA_ENCRYPTION_KEY must be base64") from exc
        if len(raw) != 32:
            raise ValueError("DATA_ENCRYPTION_KEY must be 32 bytes, base64")
        return v

    @property
    def cors_origins(self) -> list[str]:
        return [o.strip() for o in self.CORS_ORIGINS.split(",") if o.strip()]


def load_settings(**overrides) -> Settings:
    return Settings(**overrides)  # type: ignore[call-arg]
