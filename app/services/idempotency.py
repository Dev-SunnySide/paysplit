"""
Client Idempotency-Key handling for money-moving endpoints.
Same key + same request -> the stored response is replayed (no second money movement).
Same key + different request -> 422. Same key while the first call is still running -> 409.
A failed call releases the key so the client can retry.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import psycopg

from app.context import AppContext
from app.db import jsonb
from app.errors import conflict, unprocessable
from app.security import sha256


def with_idempotency(ctx: AppContext, scope: str, key: str, request: Any, run: Callable[[], tuple[int, Any]]) -> tuple[int, Any, bool]:
    request_hash = sha256(json.dumps(request, sort_keys=True, default=str))
    try:
        ctx.db.execute("insert into idempotency_keys (scope, key, request_hash) values (%s,%s,%s)", (scope, key, request_hash))
    except psycopg.errors.UniqueViolation:
        existing = ctx.db.one("select * from idempotency_keys where scope=%s and key=%s", (scope, key))
        if not existing:
            raise conflict("idempotency_in_progress", "Retry this request.") from None
        if existing["request_hash"] != request_hash:
            raise unprocessable("idempotency_key_reused", "This Idempotency-Key was already used with a different request.") from None
        if existing["response_status"] is None:
            raise conflict("idempotency_in_progress", "The original request is still being processed.") from None
        return existing["response_status"], existing["response_body"], True
    try:
        status, body = run()
    except BaseException:
        ctx.db.execute("delete from idempotency_keys where scope=%s and key=%s", (scope, key))
        raise
    ctx.db.execute(
        "update idempotency_keys set response_status=%s, response_body=%s where scope=%s and key=%s", (status, jsonb(body), scope, key)
    )
    return status, body, False
