from __future__ import annotations

import re
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import AfterValidator, BaseModel, Field, create_model, model_validator
from pydantic.alias_generators import to_camel

from app.api.common import COMMON_ERRORS, CamelModel, Money, Name, Ok, Password, StrictBody, respond
from app.api.deps import Ctx, User, AnyUser, limited, user_actor
from app.api.dto import UserDto, to_beneficiary_dto, to_execution_dto, to_transaction_dto, to_user_dto
from app.dates import is_valid_timezone
from app.db import jsonb
from app.errors import bad_request, conflict, forbidden
from app.security import hash_password, verify_password
from app.services.audit import audit
from app.services.email_outbox import kick_emails
from app.services.ledger import balances_of, get_user_account, get_wallet_account
from app.services.notifications import OPTIONAL_EMAIL_CATEGORIES, notify
from app.services.splits import limits_for
from app.services.tokens import revoke_all_sessions

router = APIRouter(tags=["Profile"], responses=COMMON_ERRORS)


def normalise_phone(country: str, phone: str) -> str | None:
    """Normalises a phone number for the selected country. Nigeria gets strict local validation."""
    p = re.sub(r"[\s()-]", "", phone)
    if country == "NG":
        m = re.fullmatch(r"(?:\+?234|0)([789][01]\d{8})", p)
        return f"+234{m.group(1)}" if m else None
    return p if re.fullmatch(r"\+[1-9]\d{7,14}", p) else None


def camel_row(row: dict[str, Any]) -> dict[str, Any]:
    return {to_camel(k): v for k, v in row.items()}


def _tz(v: str) -> str:
    if not is_valid_timezone(v):
        raise ValueError("Unknown IANA timezone")
    return v


class ProfilePatch(StrictBody):
    first_name: Name | None = None
    last_name: Name | None = None
    country: Annotated[str, Field(min_length=2, max_length=2, description="ISO 3166-1 alpha-2, e.g. NG"), AfterValidator(str.upper)] | None = None
    phone: Annotated[str, Field(min_length=7, max_length=20)] | None = None
    expected_salary_day: Annotated[int, Field(ge=1, le=31)] | None = None
    expected_salary_amount: Money | None = Field(default=None, description="Optional. Used to warn about over-allocation when activating rules.")
    timezone: Annotated[str, AfterValidator(_tz)] | None = None


class ChangePasswordBody(StrictBody):
    current_password: str
    new_password: Password
    confirm_password: str

    @model_validator(mode="after")
    def _match(self):
        if self.new_password != self.confirm_password:
            raise ValueError("Passwords do not match")
        return self


class PasswordBody(StrictBody):
    password: str


EmailPrefs = create_model("EmailPrefs", **{c: (bool, ...) for c in OPTIONAL_EMAIL_CATEGORIES})  # type: ignore[call-overload]
EmailPrefsPatch = create_model("EmailPrefsPatch", __config__={"extra": "forbid"}, **{c: (bool | None, None) for c in OPTIONAL_EMAIL_CATEGORIES})  # type: ignore[call-overload]


class PrefsResponse(BaseModel):
    email: EmailPrefs  # type: ignore[valid-type]
    mandatory: list[str] = Field(description="Notices that cannot be switched off")
    channels: list[str]


class PrefsBody(BaseModel):
    model_config = {"extra": "forbid"}
    email: EmailPrefsPatch  # type: ignore[valid-type]


class LimitsDto(CamelModel):
    tier: Literal["unverified", "verified"]
    per_transfer_limit: int
    daily_outbound_limit: int
    daily_outbound_used: int
    remaining_daily_outbound: int
    min_transfer_amount: int
    note: str


def _prefs_of(u: dict[str, Any]) -> dict[str, Any]:
    prefs = u["notification_prefs"] or {}
    return {
        "email": {c: prefs.get(f"email.{c}") is not False for c in OPTIONAL_EMAIL_CATEGORIES},
        "mandatory": ["security alerts", "verification results", "failed transfer alerts", "password and account changes"],
        "channels": ["in_app", "email"],
    }


@router.get("/me", response_model=UserDto, summary="Current user profile")
def get_me(user: AnyUser, ctx: Ctx):
    return to_user_dto(user, ctx.now())


@router.patch(
    "/me",
    response_model=UserDto,
    summary="Update profile, country/phone and expected salary date",
    description="Country + phone are required before identity verification. Names are locked once identity verification has passed. "
    "expectedSalaryDay (1-31) is an estimate used for display only; a day that does not exist in a month falls back to the last day of that month.",
)
def patch_me(body: ProfilePatch, user: User, request: Request, ctx: Ctx):
    given = body.model_fields_set
    kyc = ctx.db.one("select identity_status from kyc_verifications where user_id=%s", (user["id"],))
    identity_locked = bool(kyc and kyc["identity_status"] == "passed")
    if (body.first_name or body.last_name or body.country) and identity_locked:
        raise forbidden("identity_locked", "Name and country cannot change after identity verification.")
    country = body.country or user["country"]
    phone = None
    if "phone" in given or "country" in given:
        raw = body.phone or user["phone"]
        if raw:
            if not country:
                raise bad_request("country_required", "Set your country to validate the phone number.")
            phone = normalise_phone(country, raw)
            if not phone:
                raise bad_request("invalid_phone", f"Phone number is not valid for {country}.")

    sets: dict[str, Any] = {}
    if body.first_name:
        sets["first_name"] = body.first_name
    if body.last_name:
        sets["last_name"] = body.last_name
    if body.country:
        sets["country"] = body.country
    if phone:
        sets["phone"] = phone
    if "expected_salary_day" in given:
        sets["expected_salary_day"] = body.expected_salary_day
    if "expected_salary_amount" in given:
        sets["expected_salary_amount"] = body.expected_salary_amount
    if body.timezone:
        sets["timezone"] = body.timezone
    cols = ", ".join(f"{k}=%s" for k in sets)
    updated = ctx.db.one(
        f"update users set {cols + ', ' if cols else ''}updated_at=%s where id=%s returning *", (*sets.values(), ctx.now(), user["id"])
    )
    audit(ctx.db, user_actor(request, user), "user.profile_updated", ("user", user["id"]), {"fields": sorted(to_camel(f) for f in given)})
    return to_user_dto(updated or user, ctx.now())


@router.post("/me/password", response_model=Ok, summary="Change password (signs out other sessions)", dependencies=[limited("password", 5, 15 * 60)])
def change_password(body: ChangePasswordBody, user: User, request: Request, ctx: Ctx):
    if not verify_password(body.current_password, user["password_hash"]):
        raise bad_request("invalid_password", "Current password is incorrect.")
    ctx.db.execute(
        "update users set password_hash=%s, token_version=token_version+1, updated_at=%s where id=%s",
        (hash_password(body.new_password), ctx.now(), user["id"]),
    )
    revoke_all_sessions(ctx, "user", user["id"])
    audit(ctx.db, user_actor(request, user), "user.password_changed", ("user", user["id"]))
    notify(
        ctx.db,
        user_id=user["id"],
        type="security",
        title="Password changed",
        body="Your password was changed. Other sessions were signed out.",
        dedupe_key=f"pw_change:{user['id']}:{int(ctx.now().timestamp() * 1000)}",
        email={
            "subject": "Your PaySplit password was changed",
            "text": "Your password was changed and all sessions were signed out. If this was not you, reset your password now.",
        },
    )
    kick_emails(ctx)
    return {"ok": True}


@router.get("/me/notification-preferences", response_model=PrefsResponse, summary="Notification preferences")
def get_prefs(user: User):
    return _prefs_of(user)


@router.put(
    "/me/notification-preferences",
    response_model=PrefsResponse,
    summary="Update optional email notifications",
    description="Preferences never change how or whether money moves.",
)
def put_prefs(body: PrefsBody, user: User, ctx: Ctx):
    nxt = dict(user["notification_prefs"] or {})
    for k, v in body.email.model_dump(exclude_none=True).items():  # type: ignore[attr-defined]
        nxt[f"email.{k}"] = v
    updated = ctx.db.one("update users set notification_prefs=%s, updated_at=%s where id=%s returning *", (jsonb(nxt), ctx.now(), user["id"]))
    return _prefs_of(updated or user)


@router.get("/me/limits", response_model=LimitsDto, summary="Transaction limits for the current tier")
def get_limits(user: User, ctx: Ctx):
    lim = limits_for(ctx, ctx.db, user)
    note = (
        "Verify your identity to unlock transfers, splits and wallet withdrawals."
        if lim["tier"] == "unverified"
        else "Daily limit resets at midnight in your timezone."
    )
    return {**lim, "note": note}


@router.get(
    "/me/export",
    response_model=dict[str, Any],
    summary="Download all your personal and financial data (JSON)",
    dependencies=[limited("export", 5, 3600)],
)
def export_me(user: User, request: Request, ctx: Ctx) -> JSONResponse:
    uid = user["id"]
    ws = ctx.db.all("select * from wallets where user_id=%s", (uid,))
    bs = ctx.db.all("select * from beneficiaries where user_id=%s", (uid,))
    rules = ctx.db.all("select * from split_rules where user_id=%s", (uid,))
    execs = ctx.db.all("select * from split_executions where user_id=%s", (uid,))
    txns = ctx.db.all("select * from transactions where user_id=%s order by created_at desc", (uid,))
    acct = ctx.db.one("select * from collection_accounts where user_id=%s", (uid,))
    kyc = ctx.db.one("select * from kyc_verifications where user_id=%s", (uid,))
    events = ctx.db.all(
        "select action, created_at, ip from audit_logs where actor_type='user' and actor_id=%s order by created_at desc limit 500", (uid,)
    )
    audit(ctx.db, user_actor(request, user), "user.data_exported", ("user", uid))
    body = {
        "exportedAt": ctx.now(),
        "profile": to_user_dto(user, ctx.now()),
        "verification": {"status": kyc["status"], "idType": kyc["id_type"], "idNumberLast4": kyc["id_number_last4"], "approvedAt": kyc["approved_at"]}
        if kyc
        else None,
        "salaryAccount": {
            "accountNumber": acct["account_number"],
            "bankName": acct["bank_name"],
            "accountName": acct["account_name"],
            "status": acct["status"],
        }
        if acct
        else None,
        "wallets": [camel_row(w) for w in ws],
        "beneficiaries": [to_beneficiary_dto(b, None) for b in bs],
        "splitRules": [camel_row(r) for r in rules],
        "splitExecutions": [to_execution_dto(e) for e in execs],
        "transactions": [to_transaction_dto(t) for t in txns],
        "activity": [{"action": e["action"], "at": e["created_at"], "ip": e["ip"]} for e in events],
    }
    return respond(200, body, {"Content-Disposition": f'attachment; filename="paysplit-export-{uid}.json"'})


@router.post(
    "/me/close",
    response_model=Ok,
    summary="Close the account",
    description="Only possible when every balance is zero and nothing is in flight. Financial records are retained as required; sign-in is disabled.",
)
def close_me(body: PasswordBody, user: User, request: Request, ctx: Ctx):
    if not verify_password(body.password, user["password_hash"]):
        raise bad_request("invalid_password", "Password is incorrect.")
    cur = user["currency"]
    ids = [get_user_account(ctx.db, user["id"], "salary", cur), get_user_account(ctx.db, user["id"], "payout_clearing", cur)]
    for w in ctx.db.all("select id from wallets where user_id=%s", (user["id"],)):
        ids.append(get_wallet_account(ctx.db, user["id"], w["id"], cur))
    total = sum(balances_of(ctx.db, ids).values())
    if total != 0:
        raise conflict("balance_not_zero", "Move or withdraw all funds before closing your account.", {"totalBalance": total})
    with ctx.db.tx() as tx:
        tx.execute("update users set status='closed', token_version=token_version+1, updated_at=%s where id=%s", (ctx.now(), user["id"]))
        tx.execute("update split_rules set status='paused', updated_at=%s where user_id=%s", (ctx.now(), user["id"]))
    revoke_all_sessions(ctx, "user", user["id"])
    audit(ctx.db, user_actor(request, user), "user.closed", ("user", user["id"]))
    return {"ok": True}
