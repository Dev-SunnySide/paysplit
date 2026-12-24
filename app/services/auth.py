from __future__ import annotations

import re
from datetime import timedelta

from app.context import AppContext
from app.errors import bad_request
from app.security import keyed_hash, random_numeric_code, random_token, safe_equal

PASSWORD_RULES = "At least 10 characters, with an uppercase letter, a lowercase letter and a number."
CODE_TTL = timedelta(minutes=15)
RESET_TTL = timedelta(minutes=30)
MAX_CODE_ATTEMPTS = 5


def password_problem(p: str) -> str | None:
    if len(p) < 10 or len(p) > 128 or not re.search(r"[A-Z]", p) or not re.search(r"[a-z]", p) or not re.search(r"[0-9]", p):
        return PASSWORD_RULES
    return None


def create_email_code(ctx: AppContext, user_id: str) -> str:
    """6-digit email verification code, stored as a keyed hash. Returns the plain code to email."""
    code = random_numeric_code(6)
    with ctx.db.tx() as tx:
        # Only the latest code works.
        tx.execute(
            "update one_time_tokens set consumed_at=%s where purpose='email_verification' and subject_id=%s and consumed_at is null", (ctx.now(), user_id)
        )
        tx.execute(
            "insert into one_time_tokens (purpose, subject_type, subject_id, token_hash, expires_at) values ('email_verification','user',%s,%s,%s)",
            (user_id, keyed_hash(ctx.settings.HASH_PEPPER, f"email:{user_id}:{code}"), ctx.now() + CODE_TTL),
        )
    return code


def recent_email_codes(ctx: AppContext, user_id: str, window: timedelta) -> int:
    return ctx.db.scalar(
        "select count(*) from one_time_tokens where purpose='email_verification' and subject_id=%s and created_at >= %s", (user_id, ctx.now() - window)
    )


def consume_email_code(ctx: AppContext, user_id: str, code: str) -> None:
    token = ctx.db.one(
        "select * from one_time_tokens where purpose='email_verification' and subject_id=%s and consumed_at is null order by created_at desc limit 1",
        (user_id,),
    )
    invalid = bad_request("invalid_code", "The code is invalid or has expired. Request a new one.")
    if not token or token["expires_at"] < ctx.now() or token["attempts"] >= MAX_CODE_ATTEMPTS:
        raise invalid
    if not safe_equal(token["token_hash"], keyed_hash(ctx.settings.HASH_PEPPER, f"email:{user_id}:{code}")):
        ctx.db.execute("update one_time_tokens set attempts=attempts+1 where id=%s", (token["id"],))
        raise invalid
    ctx.db.execute("update one_time_tokens set consumed_at=%s where id=%s and consumed_at is null", (ctx.now(), token["id"]))


def create_reset_token(ctx: AppContext, subject_type: str, subject_id: str) -> str:
    token = random_token(32)
    with ctx.db.tx() as tx:
        tx.execute(
            "update one_time_tokens set consumed_at=%s where purpose='password_reset' and subject_type=%s and subject_id=%s and consumed_at is null",
            (ctx.now(), subject_type, subject_id),
        )
        tx.execute(
            "insert into one_time_tokens (purpose, subject_type, subject_id, token_hash, expires_at) values ('password_reset',%s,%s,%s,%s)",
            (subject_type, subject_id, keyed_hash(ctx.settings.HASH_PEPPER, f"reset:{token}"), ctx.now() + RESET_TTL),
        )
    return token


def consume_reset_token(ctx: AppContext, subject_type: str, token: str) -> str:
    """Validates and consumes a password reset token; returns whose password to change."""
    sid = ctx.db.scalar(
        """update one_time_tokens set consumed_at=%s
            where purpose='password_reset' and subject_type=%s and token_hash=%s and consumed_at is null and expires_at >= %s
        returning subject_id""",
        (ctx.now(), subject_type, keyed_hash(ctx.settings.HASH_PEPPER, f"reset:{token}"), ctx.now()),
    )
    if not sid:
        raise bad_request("invalid_token", "The reset link is invalid or has expired.")
    return sid
