"""Request dependencies: the app context, authentication guards, client metadata and rate limits."""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from typing import Annotated, Any

from fastapi import Depends, Request, Security
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app.context import AppContext
from app.errors import AppError, forbidden, unauthorized
from app.services.audit import Actor
from app.services.tokens import verify_access_token


def get_ctx(request: Request) -> AppContext:
    return request.app.state.ctx


Ctx = Annotated[AppContext, Depends(get_ctx)]


def client_ip(request: Request) -> str | None:
    return request.client.host if request.client else None


def user_agent(request: Request) -> str:
    return request.headers.get("user-agent", "")


def _bearer(request: Request) -> str:
    h = request.headers.get("authorization", "")
    if not h.startswith("Bearer "):
        raise unauthorized()
    return h[len("Bearer ") :].strip()


_user_scheme = HTTPBearer(auto_error=False, scheme_name="bearerAuth", description="Customer access token")
_admin_scheme = HTTPBearer(auto_error=False, scheme_name="adminBearerAuth", description="Admin access token")
UserCreds = Annotated[HTTPAuthorizationCredentials | None, Security(_user_scheme)]
AdminCreds = Annotated[HTTPAuthorizationCredentials | None, Security(_admin_scheme)]


def _load_user(request: Request, verified_email: bool) -> dict[str, Any]:
    ctx = get_ctx(request)
    uid, ver = verify_access_token(ctx, _bearer(request), "user")
    user = ctx.db.one("select * from users where id=%s", (uid,))
    # token_version lets password changes / logout-everywhere invalidate outstanding access tokens.
    if not user or user["status"] != "active" or user["token_version"] != ver:
        raise unauthorized("Session is no longer valid", "invalid_token")
    if verified_email and not user["email_verified_at"]:
        raise forbidden("email_not_verified", "Verify your email address to continue.", {"nextStep": "POST /v1/auth/verify-email"})
    return user


def require_user(request: Request, _creds: UserCreds) -> dict[str, Any]:
    """Authenticated customer with a verified email."""
    return _load_user(request, True)


def require_any_user(request: Request, _creds: UserCreds) -> dict[str, Any]:
    """Authenticated customer, email verified or not."""
    return _load_user(request, False)


def require_admin(request: Request, _creds: AdminCreds) -> dict[str, Any]:
    """Admin dashboard access. Customer tokens carry a different audience and are rejected."""
    ctx = get_ctx(request)
    aid, ver = verify_access_token(ctx, _bearer(request), "admin")
    admin = ctx.db.one("select * from admins where id=%s", (aid,))
    if not admin or admin["token_version"] != ver:
        raise unauthorized("Session is no longer valid", "invalid_token")
    return admin


User = Annotated[dict[str, Any], Depends(require_user)]
AnyUser = Annotated[dict[str, Any], Depends(require_any_user)]
Admin = Annotated[dict[str, Any], Depends(require_admin)]


def user_actor(request: Request, user: dict[str, Any]) -> Actor:
    return Actor("user", user["id"], client_ip(request))


def admin_actor(request: Request, admin: dict[str, Any]) -> Actor:
    return Actor("admin", admin["id"], client_ip(request))


def assert_kyc_approved(user: dict[str, Any]) -> None:
    """Restricted financial actions need approved KYC. Enforced server-side on every such route."""
    if user["kyc_status"] != "approved":
        raise forbidden(
            "kyc_required", "Complete identity verification to perform this action.", {"kycStatus": user["kyc_status"], "nextStep": "GET /v1/kyc"}
        )


# ------------------------------------------------------------------ rate limiting


class RateLimiter:
    """Fixed-window counters per (bucket, client IP), in process memory. Good enough for one instance;
    a multi-instance deployment would move these counters to Redis or Postgres."""

    def __init__(self) -> None:
        self._hits: dict[tuple[str, str], tuple[float, int]] = {}
        self._lock = threading.Lock()

    def hit(self, bucket: str, key: str, limit: int, window: float) -> float | None:
        """Counts one request; returns seconds to wait if over the limit, else None."""
        now = time.monotonic()
        with self._lock:
            if len(self._hits) > 50_000:
                self._hits = {k: v for k, v in self._hits.items() if v[0] > now}
            reset, count = self._hits.get((bucket, key), (now + window, 0))
            if reset <= now:
                reset, count = now + window, 0
            count += 1
            self._hits[(bucket, key)] = (reset, count)
            return reset - now if count > limit else None


def rate_limit(bucket: str, limit: int, window_seconds: int) -> Callable[[Request], None]:
    def dep(request: Request) -> None:
        ctx = get_ctx(request)
        if not ctx.settings.RATE_LIMIT_ENABLED:
            return
        limiter: RateLimiter = request.app.state.limiter
        wait = limiter.hit(bucket, client_ip(request) or "?", limit, window_seconds)
        if wait is not None:
            raise AppError(429, "rate_limited", f"Too many requests. Retry in {int(wait) + 1}s.")

    return dep


def limited(bucket: str, limit: int, window_seconds: int) -> Any:
    return Depends(rate_limit(bucket, limit, window_seconds))
