"""
FastAPI application factory.

    uvicorn app.main:create_app_from_env --factory --proxy-headers --forwarded-allow-ips="*"

`create_app(ctx)` builds the app around an explicit AppContext, so tests run the real HTTP stack
with fake providers and their own database.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.api.deps import RateLimiter
from app.api.routes import admin, auth, beneficiaries, kyc, me, split_rules, splits, system, transactions, wallets
from app.config import Settings, load_settings
from app.context import AppContext
from app.db import Database, run_migrations
from app.errors import AppError
from app.providers.email import EmailSender, LogEmailSender, SmtpEmailSender
from app.providers.errors import ProviderError
from app.providers.kyc.dojah import DojahProvider
from app.providers.kyc.router import VerificationRouter
from app.providers.kyc.types import VerificationProvider
from app.providers.payments.hepaid import HePaidProvider
from app.security import FieldCipher
from app.services.scheduler import Scheduler

log = logging.getLogger("paysplit")

DESCRIPTION = """PaySplit routes a confirmed salary into Wallets and Beneficiaries using rules the user defines.

**Conventions**
- All amounts are integers in minor units (kobo for NGN). `60000000` = ₦600,000.00.
- Percentages are basis points: `1000` = 10.00%.
- Errors always use `{ "error": { "code", "message", "details?" } }`.
- Authenticate with `Authorization: Bearer <accessToken>` (15 min). Renew with `POST /v1/auth/refresh`.
- Money-moving POSTs require an `Idempotency-Key` header."""

TAGS = [
    {"name": "Auth", "description": "Registration, email verification, sessions, password reset"},
    {"name": "Profile", "description": "Profile, salary date, preferences, limits, data export"},
    {"name": "KYC", "description": "Identity verification (BVN/NIN) and liveness"},
    {"name": "Salary account", "description": "Dedicated collection account that receives salary"},
    {"name": "Banks", "description": "Bank list and account name lookup"},
    {"name": "Wallets", "description": "Internal purpose-based wallets"},
    {"name": "Beneficiaries", "description": "External payout recipients"},
    {"name": "Split rules", "description": "Allocation instructions"},
    {"name": "Splits", "description": "Split executions and Run Now"},
    {"name": "Transactions", "description": "History, receipts and statements"},
    {"name": "Dashboard", "description": "Overview"},
    {"name": "Notifications", "description": "In-app notifications"},
    {"name": "Admin", "description": "Admin dashboard API (separate credentials)"},
    {"name": "Webhooks", "description": "Provider callbacks"},
    {"name": "System", "description": "Health and scheduler"},
]

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=15552000; includeSubDomains",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-DNS-Prefetch-Control": "off",
}


def _error(status: int, code: str, message: str, details: dict[str, Any] | None = None, headers: dict[str, str] | None = None) -> JSONResponse:
    body: dict[str, Any] = {"code": code, "message": message}
    if details is not None:
        body["details"] = details
    return JSONResponse(status_code=status, content={"error": body}, headers=headers)


def _issue_path(loc: tuple[Any, ...]) -> str:
    parts = [str(p) for p in loc]
    if parts and parts[0] in ("body", "query", "path", "header"):
        parts = parts[1:]
    return ".".join(parts)


def create_app(ctx: AppContext, *, migrate: bool = False, scheduler: bool | None = None) -> FastAPI:
    run_scheduler = ctx.settings.SCHEDULER_ENABLED if scheduler is None else scheduler

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        if migrate:
            applied = run_migrations(ctx.settings.DATABASE_URL)
            if applied:
                log.info("migrations applied: %s", ", ".join(applied))
        sched = Scheduler(ctx) if run_scheduler else None
        if sched:
            sched.start()
        log.info(
            "PaySplit starting payments=%s webhook_secret=%s kyc=%s email=%s scheduler=%s",
            ctx.payments.name if ctx.payments else "not configured",
            bool(ctx.settings.HEPAID_WEBHOOK_SECRET),
            ctx.verification.supported_countries(),
            getattr(ctx.email, "name", "?"),
            run_scheduler,
        )
        try:
            yield
        finally:
            if sched:
                sched.stop()
            ctx.background.drain(timeout=30)

    app = FastAPI(
        title="PaySplit API",
        version="1.0.0",
        description=DESCRIPTION,
        openapi_tags=TAGS,
        servers=[{"url": ctx.settings.PUBLIC_BASE_URL}],
        docs_url="/docs",
        redoc_url=None,
        lifespan=lifespan,
    )
    app.state.ctx = ctx
    app.state.limiter = RateLimiter()

    if ctx.settings.cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=ctx.settings.cors_origins,
            allow_credentials=False,
            allow_methods=["GET", "POST", "PATCH", "PUT", "DELETE"],
            allow_headers=["Authorization", "Content-Type", "Idempotency-Key"],
        )

    @app.middleware("http")
    async def guard(request: Request, call_next):
        # Global per-IP limit (route-level limits are stricter where it matters).
        if ctx.settings.RATE_LIMIT_ENABLED and request.url.path not in ("/health", "/ready", "/v1/webhooks/hepaid"):
            ip = request.client.host if request.client else "?"
            wait = app.state.limiter.hit("global", ip, 300, 60)
            if wait is not None:
                return _error(429, "rate_limited", f"Too many requests. Retry in {int(wait) + 1}s.")
        response = await call_next(request)
        for k, v in SECURITY_HEADERS.items():
            response.headers.setdefault(k, v)
        if request.url.path.startswith("/v1/"):
            response.headers.setdefault("Cache-Control", "no-store")
        return response

    @app.exception_handler(AppError)
    async def app_error(_: Request, err: AppError) -> JSONResponse:
        return _error(err.status_code, err.code, err.message, err.details)

    @app.exception_handler(RequestValidationError)
    async def validation_error(_: Request, err: RequestValidationError) -> JSONResponse:
        issues = [{"path": _issue_path(tuple(e.get("loc", ()))), "message": e.get("msg", "invalid")} for e in err.errors()]
        return _error(400, "validation_failed", "Request validation failed", {"issues": issues})

    @app.exception_handler(ProviderError)
    async def provider_error(_: Request, err: ProviderError) -> JSONResponse:
        log.warning("provider error provider=%s kind=%s code=%s", err.provider, err.kind, err.code)
        if err.kind == "transient":
            return _error(503, "provider_unavailable", "A provider is temporarily unavailable. Please try again shortly.")
        return _error(422, "provider_rejected", err.message, {"providerCode": err.code})

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request: Request, err: StarletteHTTPException) -> JSONResponse:
        if err.status_code == 404:
            return _error(404, "route_not_found", f"No route for {request.method} {request.url.path}")
        if err.status_code == 405:
            return _error(405, "method_not_allowed", f"{request.method} is not allowed on {request.url.path}")
        return _error(err.status_code, "http_error", str(err.detail))

    @app.exception_handler(Exception)
    async def unhandled(_: Request, err: Exception) -> JSONResponse:
        log.exception("unhandled error", exc_info=err)
        return _error(500, "internal_error", "Something went wrong. It has been logged.")

    app.include_router(system.system)
    for module in (auth, me, kyc, wallets, beneficiaries, split_rules, splits, transactions, admin):
        app.include_router(module.router, prefix="/v1")
    app.include_router(system.webhooks, prefix="/v1")
    return app


def build_context(settings: Settings) -> AppContext:
    payments = (
        HePaidProvider(base_url=settings.HEPAID_BASE_URL, secret_key=settings.HEPAID_SECRET_KEY, webhook_secret=settings.HEPAID_WEBHOOK_SECRET)
        if settings.HEPAID_SECRET_KEY
        else None
    )
    adapters: list[VerificationProvider] = []
    if settings.DOJAH_APP_ID and settings.DOJAH_SECRET_KEY:
        adapters.append(DojahProvider(base_url=settings.DOJAH_BASE_URL, app_id=settings.DOJAH_APP_ID, secret_key=settings.DOJAH_SECRET_KEY))
    email: EmailSender = (
        SmtpEmailSender(
            host=settings.SMTP_HOST,
            port=settings.SMTP_PORT,
            secure=settings.SMTP_SECURE,
            user=settings.SMTP_USER,
            password=settings.SMTP_PASSWORD,
            sender=settings.EMAIL_FROM,
        )
        if settings.SMTP_HOST
        else LogEmailSender()
    )
    return AppContext(
        settings=settings,
        db=Database(settings.DATABASE_URL, settings.DB_POOL_MAX),
        payments=payments,
        verification=VerificationRouter(adapters),
        email=email,
        cipher=FieldCipher(settings.DATA_ENCRYPTION_KEY),
    )


def create_app_from_env() -> FastAPI:
    settings = load_settings()
    logging.basicConfig(level=settings.LOG_LEVEL.upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s")
    return create_app(build_context(settings), migrate=True)
