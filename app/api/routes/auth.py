from __future__ import annotations

from datetime import timedelta
from typing import Annotated

from fastapi import APIRouter, Request
from pydantic import Field, model_validator

from app.api.common import COMMON_ERRORS, Accepted, Email, Name, Ok, Password, StrictBody
from app.api.deps import AnyUser, Ctx, client_ip, limited, user_agent
from app.api.dto import SessionDto, TokenPairDto, to_user_dto
from app.context import AppContext
from app.db import is_unique_violation
from app.errors import bad_request, forbidden, unauthorized
from app.security import dummy_password_hash, hash_password, verify_password
from app.services.audit import Actor, audit
from app.services.auth import (
    PASSWORD_RULES,
    consume_email_code,
    consume_reset_token,
    create_email_code,
    create_reset_token,
    recent_email_codes,
)
from app.services.email_outbox import kick_emails
from app.services.ledger import get_user_account
from app.services.notifications import notify, queue_email
from app.services.tokens import issue_tokens, revoke_all_sessions, revoke_refresh_token, rotate_refresh_token

router = APIRouter(tags=["Auth"], responses=COMMON_ERRORS)
AUTH_LIMIT = limited("auth", 10, 15 * 60)


class RegisterBody(StrictBody):
    first_name: Name
    last_name: Name
    email: Email
    password: Password
    confirm_password: str

    @model_validator(mode="after")
    def _match(self):
        if self.password != self.confirm_password:
            raise ValueError("Passwords do not match")
        return self


class VerifyEmailBody(StrictBody):
    email: Email
    code: Annotated[str, Field(pattern=r"^\d{6}$")]


class EmailBody(StrictBody):
    email: Email


class LoginBody(StrictBody):
    email: Email
    password: Annotated[str, Field(min_length=1, max_length=128)]


class RefreshBody(StrictBody):
    refresh_token: Annotated[str, Field(min_length=10)]


class LogoutBody(StrictBody):
    refresh_token: str


class ResetBody(StrictBody):
    token: Annotated[str, Field(min_length=20)]
    new_password: Password
    confirm_password: str

    @model_validator(mode="after")
    def _match(self):
        if self.new_password != self.confirm_password:
            raise ValueError("Passwords do not match")
        return self


def send_verification_code(ctx: AppContext, user_id: str, email: str, first_name: str) -> None:
    code = create_email_code(ctx, user_id)
    queue_email(
        ctx.db,
        dedupe_key=f"verify:{user_id}:{int(ctx.now().timestamp() * 1000)}",
        to=email,
        subject=f"{code} is your PaySplit verification code",
        text=f"Hi {first_name},\n\nYour PaySplit verification code is {code}. It expires in 15 minutes.\n\n"
        "If you did not create an account, ignore this email.\n\n— PaySplit",
    )
    kick_emails(ctx)


@router.post(
    "/auth/register",
    status_code=202,
    response_model=Accepted,
    summary="Register a new account",
    description=f"Creates the account and emails a 6-digit verification code. Password rules: {PASSWORD_RULES} "
    "The response is identical whether or not the email is already registered (prevents account enumeration).",
    dependencies=[AUTH_LIMIT],
)
def register(body: RegisterBody, request: Request, ctx: Ctx):
    message = "If this email can be registered, a verification code has been sent to it."
    existing = ctx.db.one("select * from users where email=%s", (body.email,))
    if existing:
        if existing["email_verified_at"]:
            queue_email(
                ctx.db,
                dedupe_key=f"dup-register:{existing['id']}:{ctx.now().strftime('%Y-%m-%dT%H')}",
                to=body.email,
                subject="Someone tried to register with your email",
                text=f"Hi {existing['first_name']},\n\nSomeone tried to create a PaySplit account with this email address. "
                "You already have an account, so nothing changed. If it was you, sign in or reset your password.\n\n— PaySplit",
            )
            kick_emails(ctx)
        elif recent_email_codes(ctx, existing["id"], timedelta(minutes=1)) == 0:
            send_verification_code(ctx, existing["id"], body.email, existing["first_name"])
        return {"message": message}
    password_hash = hash_password(body.password)
    try:
        with ctx.db.tx() as tx:
            u = tx.one(
                "insert into users (first_name, last_name, email, password_hash) values (%s,%s,%s,%s) returning *",
                (body.first_name, body.last_name, body.email, password_hash),
            )
            assert u is not None
            get_user_account(tx, u["id"], "salary", u["currency"])
            get_user_account(tx, u["id"], "payout_clearing", u["currency"])
            audit(tx, Actor("user", u["id"], client_ip(request)), "user.registered", ("user", u["id"]))
        send_verification_code(ctx, u["id"], body.email, body.first_name)
    except Exception as err:
        if not is_unique_violation(err):
            raise  # a concurrent duplicate registration gets the same generic answer
    return {"message": message}


@router.post("/auth/verify-email", response_model=SessionDto, summary="Verify email with the 6-digit code and sign in", dependencies=[AUTH_LIMIT])
def verify_email(body: VerifyEmailBody, request: Request, ctx: Ctx):
    user = ctx.db.one("select * from users where email=%s", (body.email,))
    if not user:
        raise bad_request("invalid_code", "The code is invalid or has expired. Request a new one.")
    if user["email_verified_at"]:
        raise bad_request("already_verified", "This email is already verified. Sign in instead.")
    consume_email_code(ctx, user["id"], body.code)
    ctx.db.execute("update users set email_verified_at=%s, updated_at=%s where id=%s", (ctx.now(), ctx.now(), user["id"]))
    notify(
        ctx.db,
        user_id=user["id"],
        type="welcome",
        title="Welcome to PaySplit",
        body="Your email is verified. Next: add your country and phone number, then verify your identity.",
        dedupe_key=f"welcome:{user['id']}",
        email={
            "subject": "Welcome to PaySplit",
            "text": "Your email is verified. Next steps:\n1. Add your country and phone number.\n2. Verify your identity (BVN or NIN + a selfie).\n"
            "3. Share your dedicated salary account with your employer and set up your split rules.",
        },
    )
    audit(ctx.db, Actor("user", user["id"], client_ip(request)), "user.email_verified", ("user", user["id"]))
    kick_emails(ctx)
    fresh = ctx.db.one("select * from users where id=%s", (user["id"],))
    assert fresh is not None
    tokens = issue_tokens(
        ctx, subject_type="user", subject_id=user["id"], token_version=fresh["token_version"], user_agent=user_agent(request), ip=client_ip(request)
    )
    return {"user": to_user_dto(fresh, ctx.now()), "tokens": tokens}


@router.post(
    "/auth/resend-verification",
    status_code=202,
    response_model=Accepted,
    summary="Resend the email verification code",
    description="At most one code per minute and five per hour per account. Always answers 202.",
    dependencies=[limited("resend", 5, 15 * 60)],
)
def resend_verification(body: EmailBody, ctx: Ctx):
    user = ctx.db.one("select * from users where email=%s", (body.email,))
    if user and not user["email_verified_at"]:
        if recent_email_codes(ctx, user["id"], timedelta(minutes=1)) == 0 and recent_email_codes(ctx, user["id"], timedelta(hours=1)) < 5:
            send_verification_code(ctx, user["id"], user["email"], user["first_name"])
    return {"message": "If the account exists and is unverified, a new code has been sent."}


@router.post("/auth/login", response_model=SessionDto, summary="Sign in with email and password", dependencies=[AUTH_LIMIT])
def login(body: LoginBody, request: Request, ctx: Ctx):
    user = ctx.db.one("select * from users where email=%s", (body.email,))
    # Always run a hash comparison so response time does not reveal whether the email exists.
    ok = verify_password(body.password, user["password_hash"] if user else dummy_password_hash())
    ip = client_ip(request)
    if not user or not ok or user["status"] != "active":
        audit(ctx.db, Actor("user", user["id"] if user else None, ip), "auth.login_failed")
        raise unauthorized("Email or password is incorrect", "invalid_credentials")
    if not user["email_verified_at"]:
        raise forbidden("email_not_verified", "Verify your email before signing in.", {"nextStep": "POST /v1/auth/verify-email"})
    ua = user_agent(request)
    tokens = issue_tokens(ctx, subject_type="user", subject_id=user["id"], token_version=user["token_version"], user_agent=ua, ip=ip)
    audit(ctx.db, Actor("user", user["id"], ip), "auth.login", ("user", user["id"]))
    notify(
        ctx.db,
        user_id=user["id"],
        type="security",
        title="New sign-in",
        body=f"New sign-in from {ua or 'an unknown device'}.",
        dedupe_key=f"login:{user['id']}:{tokens['refreshToken'][:16]}",
        email={
            "subject": "New sign-in to your PaySplit account",
            "text": f"We noticed a new sign-in to your account.\n\nTime: {ctx.now().isoformat()}\nDevice: {ua or 'unknown'}\nIP: {ip}\n\n"
            "If this wasn't you, reset your password immediately.",
        },
    )
    kick_emails(ctx)
    return {"user": to_user_dto(user, ctx.now()), "tokens": tokens}


@router.post(
    "/auth/refresh",
    response_model=TokenPairDto,
    summary="Exchange a refresh token for a new token pair (rotation)",
    description="Refresh tokens are single use. Re-using a rotated token revokes every session in its family.",
    dependencies=[limited("refresh", 30, 60)],
)
def refresh(body: RefreshBody, request: Request, ctx: Ctx):
    def load_version(uid: str) -> int | None:
        u = ctx.db.one("select status, token_version from users where id=%s", (uid,))
        return u["token_version"] if u and u["status"] == "active" else None

    result = rotate_refresh_token(ctx, body.refresh_token, "user", user_agent=user_agent(request), ip=client_ip(request), load_version=load_version)
    if result.reuse_detected:
        sid = result.subject_id
        audit(ctx.db, Actor("user", sid, client_ip(request)), "auth.refresh_token_reuse", ("user", sid))
        notify(
            ctx.db,
            user_id=sid,
            type="security",
            title="Sessions signed out",
            body="An old sign-in token was reused, so we signed out your sessions to protect you.",
            dedupe_key=f"refresh_reuse:{sid}:{ctx.now().strftime('%Y-%m-%dT%H:%M')}",
            email={
                "subject": "We signed you out for your security",
                "text": "A previously used sign-in token was presented again. As a precaution we signed out all sessions in that chain. "
                "Sign in again, and reset your password if you did not expect this.",
            },
        )
        raise unauthorized("Refresh token already used; please sign in again", "refresh_token_reused")
    return result.pair


@router.post("/auth/logout", response_model=Ok, summary="Revoke a refresh token")
def logout(body: LogoutBody, ctx: Ctx):
    revoke_refresh_token(ctx, body.refresh_token, "user")
    return {"ok": True}


@router.post("/auth/logout-all", response_model=Ok, summary="Sign out everywhere")
def logout_all(user: AnyUser, request: Request, ctx: Ctx):
    ctx.db.execute("update users set token_version=token_version+1 where id=%s", (user["id"],))
    revoke_all_sessions(ctx, "user", user["id"])
    audit(ctx.db, Actor("user", user["id"], client_ip(request)), "auth.logout_all", ("user", user["id"]))
    return {"ok": True}


@router.post(
    "/auth/forgot-password",
    status_code=202,
    response_model=Accepted,
    summary="Email a password reset token",
    dependencies=[limited("forgot", 5, 15 * 60)],
)
def forgot_password(body: EmailBody, request: Request, ctx: Ctx):
    user = ctx.db.one("select * from users where email=%s", (body.email,))
    if user and user["status"] == "active":
        token = create_reset_token(ctx, "user", user["id"])
        queue_email(
            ctx.db,
            dedupe_key=f"reset:{user['id']}:{token[:12]}",
            to=user["email"],
            subject="Reset your PaySplit password",
            text=f"Hi {user['first_name']},\n\nUse this token to reset your password within 30 minutes:\n\n{token}\n\n"
            "(Submit it to POST /v1/auth/reset-password, or follow the link in the PaySplit app.)\n\n"
            "If you did not ask for this, ignore this email.\n\n— PaySplit",
        )
        audit(ctx.db, Actor("user", user["id"], client_ip(request)), "auth.password_reset_requested", ("user", user["id"]))
        kick_emails(ctx)
    return {"message": "If the account exists, a reset email has been sent."}


@router.post(
    "/auth/reset-password",
    response_model=Ok,
    summary="Set a new password with a reset token",
    description="Signs out every existing session.",
    dependencies=[AUTH_LIMIT],
)
def reset_password(body: ResetBody, request: Request, ctx: Ctx):
    user_id = consume_reset_token(ctx, "user", body.token)
    ctx.db.execute(
        "update users set password_hash=%s, token_version=token_version+1, updated_at=%s where id=%s",
        (hash_password(body.new_password), ctx.now(), user_id),
    )
    revoke_all_sessions(ctx, "user", user_id)
    audit(ctx.db, Actor("user", user_id, client_ip(request)), "auth.password_reset", ("user", user_id))
    notify(
        ctx.db,
        user_id=user_id,
        type="security",
        title="Password changed",
        body="Your password was reset and all sessions were signed out.",
        dedupe_key=f"pw_reset:{user_id}:{int(ctx.now().timestamp() * 1000)}",
        email={
            "subject": "Your PaySplit password was changed",
            "text": "Your password was just reset and every session was signed out. If this was not you, contact support immediately.",
        },
    )
    kick_emails(ctx)
    return {"ok": True}
