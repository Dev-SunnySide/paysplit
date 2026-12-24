from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import RedirectResponse
from pydantic import BaseModel

from app.api.common import ErrorResponse, respond
from app.api.deps import Ctx, limited
from app.errors import bad_request, not_found, unauthorized
from app.security import safe_equal, sha256
from app.services.payment_events import handle_payment_webhook
from app.services.scheduler import run_scheduler_tick

system = APIRouter(tags=["System"])
webhooks = APIRouter(tags=["Webhooks"])


class Health(BaseModel):
    status: Literal["ok"]
    time: str


class Ready(BaseModel):
    status: Literal["ready"]
    database: Literal["ok"]
    payments: bool
    verification: list[str]
    email: str


class TickResult(BaseModel):
    ok: Literal[True]
    jobs: dict[str, int]


class WebhookAck(BaseModel):
    received: Literal[True]
    status: str


class Message(BaseModel):
    message: str


@system.get("/", include_in_schema=False)
def root() -> RedirectResponse:
    return RedirectResponse("/docs")


@system.get("/health", response_model=Health, summary="Liveness probe")
def health(ctx: Ctx):
    return {"status": "ok", "time": ctx.now().isoformat()}


@system.get(
    "/ready",
    response_model=Ready,
    summary="Readiness probe (database and provider configuration)",
    responses={503: {"model": ErrorResponse}},
)
def ready(ctx: Ctx):
    try:
        ctx.db.scalar("select 1")
    except Exception:
        return respond(503, {"error": {"code": "database_unavailable", "message": "Database is not reachable"}})
    return {
        "status": "ready",
        "database": "ok",
        "payments": ctx.payments is not None,
        "verification": ctx.verification.supported_countries(),
        "email": getattr(ctx.email, "name", type(ctx.email).__name__),
    }


@system.post(
    "/internal/cron/tick",
    response_model=TickResult,
    summary="Run one scheduler tick (for an external cron on hosts that sleep)",
    description="Requires the `X-Cron-Secret` header to equal CRON_SECRET. Every job in the tick is idempotent.",
    responses={401: {"model": ErrorResponse}, 404: {"model": ErrorResponse}},
    dependencies=[limited("cron", 30, 60)],
)
def cron_tick(request: Request, ctx: Ctx):
    expected = ctx.settings.CRON_SECRET
    if not expected:
        raise not_found("Route")
    given = request.headers.get("x-cron-secret")
    # Compare digests so the comparison is constant-time regardless of input length.
    if not given or not safe_equal(sha256(given), sha256(expected)):
        raise unauthorized("Invalid cron secret", "invalid_cron_secret")
    return {"ok": True, "jobs": run_scheduler_tick(ctx)}


@webhooks.post(
    "/webhooks/hepaid",
    response_model=WebhookAck,
    summary="HePaid webhook receiver",
    description="Receives `virtual_account.credited`, `payment.*` and `transfer.*` events. The `HePaid-Signature` header "
    '(`t=<unix>,v1=<hex HMAC-SHA256 of "{t}.{rawBody}">`) is verified with the webhook secret; unsigned, stale or tampered requests get 401. '
    "Duplicate deliveries are acknowledged and ignored. A processing error returns 500 so HePaid redelivers.",
    responses={400: {"model": ErrorResponse}, 401: {"model": ErrorResponse}},
)
async def hepaid_webhook(request: Request, ctx: Ctx):
    # Signatures cover the exact bytes sent, so read the raw body (never a re-serialised JSON).
    raw = await request.body()
    if not raw:
        raise bad_request("invalid_body", "Expected a JSON body")
    if len(raw) > 1024 * 1024:
        raise bad_request("invalid_body", "Body too large")
    headers = {k.lower(): v for k, v in request.headers.items()}
    res = await run_in_threadpool(handle_payment_webhook, ctx, raw, headers)
    ctx.log.info("webhook handled event=%s status=%s", res["eventId"], res["status"])
    return {"received": True, "status": res["status"]}


@webhooks.get(
    "/payins/callback",
    response_model=Message,
    summary="Checkout return page for admin test pay-ins",
    description="Where the HePaid checkout sends the browser after payment. The pay-in is confirmed by webhook or by POST /v1/admin/payins/{id}/verify, "
    "never by this redirect.",
)
def payin_callback():
    return {"message": "Payment submitted. PaySplit confirms it with HePaid before crediting the salary account; you can close this page."}
