from __future__ import annotations

import uuid
from dataclasses import dataclass
from datetime import timedelta
from typing import Callable, Literal

import jwt

from app.context import AppContext
from app.errors import unauthorized
from app.security import random_token, sha256

SubjectType = Literal["user", "admin"]
ACCESS_TOKEN_TTL_SECONDS = 15 * 60
REFRESH_TOKEN_TTL_DAYS = 30
ISSUER = "paysplit-api"


def _audience(t: SubjectType) -> str:
    return f"paysplit:{t}"


def issue_tokens(ctx: AppContext, *, subject_type: SubjectType, subject_id: str, token_version: int, user_agent: str | None, ip: str | None, family_id: str | None = None) -> dict:
    # Issued and verified against the same clock (ctx.now).
    iat = int(ctx.now().timestamp())
    access = jwt.encode(
        {"sub": subject_id, "ver": token_version, "iss": ISSUER, "aud": _audience(subject_type), "iat": iat, "exp": iat + ACCESS_TOKEN_TTL_SECONDS},
        ctx.settings.JWT_SECRET,
        algorithm="HS256",
    )
    refresh = random_token(32)
    ctx.db.execute(
        "insert into sessions (subject_type, subject_id, token_hash, family_id, user_agent, ip, expires_at) values (%s,%s,%s,%s,%s,%s,%s)",
        (subject_type, subject_id, sha256(refresh), family_id or str(uuid.uuid4()), (user_agent or "")[:300] or None, ip, ctx.now() + timedelta(days=REFRESH_TOKEN_TTL_DAYS)),
    )
    return {"accessToken": access, "refreshToken": refresh, "tokenType": "Bearer", "expiresIn": ACCESS_TOKEN_TTL_SECONDS}


def verify_access_token(ctx: AppContext, token: str, subject_type: SubjectType) -> tuple[str, int]:
    try:
        claims = jwt.decode(
            token,
            ctx.settings.JWT_SECRET,
            algorithms=["HS256"],
            audience=_audience(subject_type),
            issuer=ISSUER,
            options={"verify_exp": False, "verify_iat": False, "require": ["sub", "exp", "ver"]},
        )
    except jwt.PyJWTError as exc:
        raise unauthorized("Invalid or expired access token", "invalid_token") from exc
    if int(claims["exp"]) <= int(ctx.now().timestamp()) or not isinstance(claims.get("ver"), int):
        raise unauthorized("Invalid or expired access token", "invalid_token")
    return str(claims["sub"]), int(claims["ver"])


@dataclass
class Rotation:
    subject_id: str
    reuse_detected: bool
    pair: dict | None = None


def rotate_refresh_token(ctx: AppContext, token: str, subject_type: SubjectType, *, user_agent: str | None, ip: str | None, load_version: Callable[[str], int | None]) -> Rotation:
    """Presenting a token that was already rotated or revoked is treated as theft: the whole session
    family is revoked and the caller must sign in again."""
    s = ctx.db.one("select * from sessions where token_hash=%s and subject_type=%s", (sha256(token), subject_type))
    if not s:
        raise unauthorized("Invalid refresh token", "invalid_token")
    if s["revoked_at"] or s["rotated_at"]:
        revoke_family(ctx, s["family_id"])
        return Rotation(s["subject_id"], True)
    if s["expires_at"] <= ctx.now():
        raise unauthorized("Refresh token expired", "invalid_token")
    version = load_version(s["subject_id"])
    if version is None:
        raise unauthorized("Account unavailable", "invalid_token")
    # Conditional update: only one concurrent refresh can win the rotation.
    claimed = ctx.db.execute("update sessions set rotated_at=%s where id=%s and rotated_at is null and revoked_at is null", (ctx.now(), s["id"]))
    if claimed == 0:
        revoke_family(ctx, s["family_id"])
        return Rotation(s["subject_id"], True)
    pair = issue_tokens(ctx, subject_type=subject_type, subject_id=s["subject_id"], token_version=version, user_agent=user_agent, ip=ip, family_id=s["family_id"])
    return Rotation(s["subject_id"], False, pair)


def revoke_refresh_token(ctx: AppContext, token: str, subject_type: SubjectType) -> None:
    ctx.db.execute(
        "update sessions set revoked_at=%s where token_hash=%s and subject_type=%s and revoked_at is null", (ctx.now(), sha256(token), subject_type)
    )


def revoke_family(ctx: AppContext, family_id: str) -> None:
    ctx.db.execute("update sessions set revoked_at=%s where family_id=%s and revoked_at is null", (ctx.now(), family_id))


def revoke_all_sessions(ctx: AppContext, subject_type: SubjectType, subject_id: str) -> None:
    ctx.db.execute(
        "update sessions set revoked_at=%s where subject_type=%s and subject_id=%s and revoked_at is null", (ctx.now(), subject_type, subject_id)
    )
