from __future__ import annotations

from dataclasses import replace
from datetime import date, datetime, timedelta
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from pydantic import AfterValidator, BaseModel, Field

from app.api.common import COMMON_ERRORS, Accepted, CamelModel, Email, KycStatus, Ok, PageParams, Password, PositiveMoney, StrictBody, paged_body
from app.api.deps import Admin, Ctx, admin_actor, client_ip, limited, user_agent
from app.api.dto import (
    BeneficiaryDto,
    ExecutionDetailDto,
    ExecutionDto,
    RuleDto,
    TokenPairDto,
    WalletDto,
    page_model,
    to_beneficiary_dto,
    to_execution_dto,
    to_rule_dto,
    to_wallet_dto,
)
from app.api.routes.splits import load_execution_detail
from app.context import AppContext, require_payments
from app.errors import bad_request, conflict, not_found, unauthorized, unprocessable
from app.references import new_reference
from app.security import dummy_password_hash, hash_password, verify_password
from app.services.audit import Actor, audit
from app.services.auth import consume_reset_token, create_reset_token
from app.services.email_outbox import kick_emails
from app.services.ledger import balances_of, get_user_account, get_wallet_account, trial_balance
from app.services.notifications import queue_email
from app.services.payment_events import apply_admin_payin_update
from app.services.reconciliation import reconcile_collection_credits
from app.services.tokens import issue_tokens, revoke_all_sessions, revoke_refresh_token, rotate_refresh_token
from app.services.transfers import reconcile_open_transfers

router = APIRouter(prefix="/admin", tags=["Admin"], responses=COMMON_ERRORS)
AdminName = Annotated[str, AfterValidator(str.strip), Field(min_length=1, max_length=80)]

# ------------------------------------------------------------------ models


class AdminDto(CamelModel):
    id: str
    first_name: str
    last_name: str
    email: str
    phone: str | None


class AdminSession(BaseModel):
    admin: AdminDto
    tokens: TokenPairDto


class LoginBody(StrictBody):
    email: Email
    password: Annotated[str, Field(min_length=1, max_length=128)]


class RefreshBody(StrictBody):
    refresh_token: str


class EmailBody(StrictBody):
    email: Email


class ResetBody(StrictBody):
    token: Annotated[str, Field(min_length=20)]
    new_password: Password


class AdminPatch(StrictBody):
    first_name: AdminName | None = None
    last_name: AdminName | None = None
    phone: Annotated[str, AfterValidator(str.strip), Field(min_length=7, max_length=20)] | None = None


class ChangePasswordBody(StrictBody):
    current_password: str
    new_password: Password


class Overview(CamelModel):
    total_users: int
    verified_users: int
    unverified_users: int
    total_salary_confirmed: int = Field(description="Confirmed live salary receipts")
    total_test_salary_confirmed: int = Field(description="Confirmed admin test pay-ins (sandbox)")
    open_transfers: int
    open_reconciliation_issues: int


class AdminUserRow(CamelModel):
    id: str
    first_name: str
    last_name: str
    email: str
    email_verified: bool
    kyc_status: KycStatus
    salary_account_status: Literal["not_provisioned", "pending", "active", "failed"]
    payin_eligible: bool
    payin_ineligible_reason: str | None
    created_at: datetime


class AdminUserFull(AdminUserRow):
    phone: str | None
    country: str | None
    expected_salary_day: int | None


class Verification(CamelModel):
    status: str
    id_type: str | None
    id_number_masked: str | None
    provider: str
    approved_at: datetime | None


class SalaryAccountSummary(CamelModel):
    status: str
    account_number: str | None
    bank_name: str | None
    account_name: str | None
    balance: int


class SalaryTxDto(CamelModel):
    id: str
    user_id: str
    user_name: str
    user_email: str
    amount: int
    currency: str
    source: Literal["virtual_account", "admin_test_payin"]
    is_test: bool
    provider: str
    provider_reference: str
    pay_cycle: str
    received_at: datetime
    split_status: str = Field(description='Status of the split execution, or "not_split"')
    execution_id: str | None


class SalaryTxDetail(SalaryTxDto):
    sender: dict[str, Any] | None
    execution: ExecutionDetailDto | None


class AdminUserDetail(CamelModel):
    user: AdminUserFull
    verification: Verification | None
    salary_account: SalaryAccountSummary | None
    wallets: list[WalletDto]
    beneficiaries: list[BeneficiaryDto]
    split_rules: list[RuleDto]
    salary_transactions: list[SalaryTxDto]
    executions: list[ExecutionDto]


class PayinDto(CamelModel):
    id: str
    reference: str
    user_id: str
    user_name: str
    admin_id: str
    amount: int
    currency: str
    status: Literal["initiated", "confirmed", "failed"]
    provider_status: str | None
    checkout_url: str | None = Field(description="Complete the test payment here (provider sandbox checkout)")
    failure_reason: str | None
    salary_receipt_id: str | None
    created_at: datetime
    confirmed_at: datetime | None


class PayinDetailDto(PayinDto):
    execution: ExecutionDetailDto | None


class PayinBody(StrictBody):
    user_id: UUID
    amount: PositiveMoney


class AccountShort(CamelModel):
    account_number: str | None
    bank_name: str | None
    account_name: str | None


class PayinReview(CamelModel):
    eligible: bool
    reason: str | None
    salary_account: AccountShort | None
    active_rules: list[RuleDto]


class AuditLogDto(CamelModel):
    id: str
    actor_type: str
    actor_id: str | None
    action: str
    target_type: str | None
    target_id: str | None
    ip: str | None
    metadata: dict[str, Any]
    created_at: datetime


class LedgerCheck(BaseModel):
    debits: int
    credits: int
    balanced: bool


class IssueDto(CamelModel):
    id: str
    kind: str
    subject_type: str
    subject_id: str
    details: dict[str, Any]
    created_at: datetime


class ProviderBalance(CamelModel):
    currency: str
    available: int
    in_transit: int


class ProviderState(BaseModel):
    reachable: bool
    balances: list[ProviderBalance]


class ReconReport(CamelModel):
    ledger: LedgerCheck
    transfers_by_status: dict[str, int]
    open_issues: list[IssueDto]
    provider: ProviderState


class ReconRun(ReconReport):
    transfers_checked: int
    credits_imported: int


class ResolveBody(StrictBody):
    note: Annotated[str, Field(max_length=500)]


UserPage = page_model(AdminUserRow, "AdminUserPage")
SalaryTxPage = page_model(SalaryTxDto, "SalaryTransactionPage")
PayinPage = page_model(PayinDto, "PayinPage")
AuditPage = page_model(AuditLogDto, "AuditLogPage")


def _admin_dto(a: dict[str, Any]) -> dict[str, Any]:
    return {"id": a["id"], "firstName": a["first_name"], "lastName": a["last_name"], "email": a["email"], "phone": a["phone"]}


def _payin_ineligibility(kyc_status: str, acct_status: str | None) -> str | None:
    if kyc_status != "approved":
        return "User is not verified (KYC not approved)."
    if acct_status != "active":
        return "User has no provisioned salary account."
    return None


def _user_row(u: dict[str, Any], acct_status: str | None) -> dict[str, Any]:
    reason = _payin_ineligibility(u["kyc_status"], acct_status)
    return {
        "id": u["id"],
        "firstName": u["first_name"],
        "lastName": u["last_name"],
        "email": u["email"],
        "emailVerified": bool(u["email_verified_at"]),
        "kycStatus": u["kyc_status"],
        "salaryAccountStatus": acct_status or "not_provisioned",
        "payinEligible": reason is None,
        "payinIneligibleReason": reason,
        "createdAt": u["created_at"],
    }


def _like(term: str) -> str:
    return "%" + term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


# ------------------------------------------------------------------ admin auth


@router.post("/auth/login", response_model=AdminSession, summary="Admin sign-in", dependencies=[limited("admin-auth", 10, 15 * 60)])
def admin_login(body: LoginBody, request: Request, ctx: Ctx):
    admin = ctx.db.one("select * from admins where email=%s", (body.email,))
    ok = verify_password(body.password, admin["password_hash"] if admin else dummy_password_hash())
    ip = client_ip(request)
    if not admin or not ok:
        audit(ctx.db, Actor("admin", admin["id"] if admin else None, ip), "admin.login_failed")
        raise unauthorized("Email or password is incorrect", "invalid_credentials")
    tokens = issue_tokens(ctx, subject_type="admin", subject_id=admin["id"], token_version=admin["token_version"], user_agent=user_agent(request), ip=ip)
    audit(ctx.db, Actor("admin", admin["id"], ip), "admin.login")
    return {"admin": _admin_dto(admin), "tokens": tokens}


@router.post("/auth/refresh", response_model=TokenPairDto, summary="Rotate admin refresh token")
def admin_refresh(body: RefreshBody, request: Request, ctx: Ctx):
    def load_version(aid: str) -> int | None:
        return ctx.db.scalar("select token_version from admins where id=%s", (aid,))

    res = rotate_refresh_token(ctx, body.refresh_token, "admin", user_agent=user_agent(request), ip=client_ip(request), load_version=load_version)
    if res.reuse_detected:
        audit(ctx.db, Actor("admin", res.subject_id, client_ip(request)), "admin.refresh_token_reuse")
        raise unauthorized("Refresh token already used; please sign in again", "refresh_token_reused")
    return res.pair


@router.post("/auth/logout", response_model=Ok, summary="Admin sign-out")
def admin_logout(body: RefreshBody, ctx: Ctx):
    revoke_refresh_token(ctx, body.refresh_token, "admin")
    return {"ok": True}


@router.post("/auth/forgot-password", status_code=202, response_model=Accepted, summary="Admin forgot password", dependencies=[limited("admin-forgot", 5, 15 * 60)])
def admin_forgot(body: EmailBody, request: Request, ctx: Ctx):
    admin = ctx.db.one("select * from admins where email=%s", (body.email,))
    if admin:
        token = create_reset_token(ctx, "admin", admin["id"])
        queue_email(
            ctx.db,
            dedupe_key=f"admin-reset:{admin['id']}:{token[:12]}",
            to=admin["email"],
            subject="Reset your PaySplit admin password",
            text=f"Hi {admin['first_name']},\n\nYour admin password reset token (valid 30 minutes):\n\n{token}\n\n"
            "Submit it to POST /v1/admin/auth/reset-password. If you did not request this, alert the security team.\n\n— PaySplit",
        )
        audit(ctx.db, Actor("admin", admin["id"], client_ip(request)), "admin.password_reset_requested")
        kick_emails(ctx)
    return {"message": "If the account exists, a reset email has been sent."}


@router.post("/auth/reset-password", response_model=Ok, summary="Admin reset password", dependencies=[limited("admin-auth", 10, 15 * 60)])
def admin_reset(body: ResetBody, request: Request, ctx: Ctx):
    aid = consume_reset_token(ctx, "admin", body.token)
    ctx.db.execute(
        "update admins set password_hash=%s, token_version=token_version+1, updated_at=%s where id=%s", (hash_password(body.new_password), ctx.now(), aid)
    )
    revoke_all_sessions(ctx, "admin", aid)
    audit(ctx.db, Actor("admin", aid, client_ip(request)), "admin.password_reset")
    return {"ok": True}


@router.get("/me", response_model=AdminDto, summary="Admin profile")
def admin_me(admin: Admin):
    return _admin_dto(admin)


@router.patch("/me", response_model=AdminDto, summary="Edit admin profile")
def admin_patch(body: AdminPatch, admin: Admin, request: Request, ctx: Ctx):
    given = body.model_fields_set
    sets = {f: getattr(body, f) for f in ("first_name", "last_name", "phone") if f in given}
    if sets.get("first_name", "x") is None or sets.get("last_name", "x") is None:
        raise unprocessable("invalid_field", "Names cannot be null.")
    cols = "".join(f"{k}=%s, " for k in sets)
    updated = ctx.db.one(f"update admins set {cols}updated_at=%s where id=%s returning *", (*sets.values(), ctx.now(), admin["id"]))
    audit(ctx.db, admin_actor(request, admin), "admin.profile_updated", ("admin", admin["id"]), {"fields": sorted(body.model_dump(by_alias=True, include=given))})
    return _admin_dto(updated or admin)


@router.post("/me/password", response_model=Ok, summary="Change admin password")
def admin_password(body: ChangePasswordBody, admin: Admin, request: Request, ctx: Ctx):
    if not verify_password(body.current_password, admin["password_hash"]):
        raise bad_request("invalid_password", "Current password is incorrect.")
    ctx.db.execute(
        "update admins set password_hash=%s, token_version=token_version+1, updated_at=%s where id=%s",
        (hash_password(body.new_password), ctx.now(), admin["id"]),
    )
    revoke_all_sessions(ctx, "admin", admin["id"])
    audit(ctx.db, admin_actor(request, admin), "admin.password_changed", ("admin", admin["id"]))
    return {"ok": True}


# ------------------------------------------------------------------ overview & users


@router.get("/overview", response_model=Overview, summary="Platform overview")
def overview(admin: Admin, ctx: Ctx):
    u = ctx.db.one("select count(*) as total, count(*) filter (where kyc_status='approved') as verified from users") or {}
    s = ctx.db.one(
        "select coalesce(sum(amount) filter (where not is_test),0) as live, coalesce(sum(amount) filter (where is_test),0) as test from salary_receipts"
    ) or {}
    t = ctx.db.scalar("select count(*) from transfers where status in ('queued','submitting','pending','unknown')")
    i = ctx.db.scalar("select count(*) from reconciliation_issues where resolved_at is null")
    total, verified = int(u.get("total", 0)), int(u.get("verified", 0))
    return {
        "totalUsers": total,
        "verifiedUsers": verified,
        "unverifiedUsers": total - verified,
        "totalSalaryConfirmed": int(s.get("live", 0)),
        "totalTestSalaryConfirmed": int(s.get("test", 0)),
        "openTransfers": int(t),
        "openReconciliationIssues": int(i),
    }


@router.get("/users", response_model=UserPage, summary="Search users (with pay-in eligibility)")
def admin_users(
    admin: Admin,
    ctx: Ctx,
    page: Annotated[PageParams, Depends()],
    search: Annotated[str | None, Query(max_length=80)] = None,
    kyc_status: Annotated[KycStatus | None, Query(alias="kycStatus")] = None,
):
    where, params = ["true"], []
    if kyc_status:
        where.append("u.kyc_status=%s")
        params.append(kyc_status)
    if search and search.strip():
        like = _like(search.strip())
        where.append("(u.email ilike %s or u.first_name ilike %s or u.last_name ilike %s)")
        params += [like, like, like]
    w = " and ".join(where)
    rows = ctx.db.all(
        f"""select u.*, c.status as acct_status from users u left join collection_accounts c on c.user_id = u.id
             where {w} order by u.created_at desc limit %s offset %s""",
        (*params, page.page_size, page.offset),
    )
    total = ctx.db.scalar(f"select count(*) from users u where {w}", params)
    return paged_body([_user_row(r, r["acct_status"]) for r in rows], page.page, page.page_size, total)


def salary_list(
    ctx: AppContext,
    *,
    receipt_id: str | None = None,
    user_id: str | None = None,
    start: datetime | None = None,
    end: datetime | None = None,
    split_status: str | None = None,
    is_test: bool | None = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[dict[str, Any]], int]:
    where, params = ["true"], []
    for cond, val in (("s.id=%s", receipt_id), ("s.user_id=%s", user_id), ("s.received_at >= %s", start), ("s.received_at < %s", end)):
        if val is not None:
            where.append(cond)
            params.append(val)
    if is_test is not None:
        where.append("s.is_test=%s")
        params.append(is_test)
    if split_status == "not_split":
        where.append("e.id is null")
    elif split_status:
        where.append("e.status=%s")
        params.append(split_status)
    w = " and ".join(where)
    rows = ctx.db.all(
        f"""select s.*, u.first_name, u.last_name, u.email, e.id as exec_id, e.status as exec_status
              from salary_receipts s join users u on u.id = s.user_id left join split_executions e on e.salary_receipt_id = s.id
             where {w} order by s.received_at desc limit %s offset %s""",
        (*params, limit, offset),
    )
    total = ctx.db.scalar(f"select count(*) from salary_receipts s left join split_executions e on e.salary_receipt_id = s.id where {w}", params)
    items = [
        {
            "id": x["id"],
            "userId": x["user_id"],
            "userName": f"{x['first_name']} {x['last_name']}",
            "userEmail": x["email"],
            "amount": x["amount"],
            "currency": x["currency"],
            "source": x["source"],
            "isTest": x["is_test"],
            "provider": x["provider"],
            "providerReference": x["provider_reference"],
            "payCycle": x["pay_cycle"],
            "receivedAt": x["received_at"],
            "splitStatus": x["exec_status"] or "not_split",
            "executionId": x["exec_id"],
            "_sender": x["sender"],
        }
        for x in rows
    ]
    return items, int(total)


def _strip(item: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in item.items() if not k.startswith("_")}


@router.get("/users/{id}", response_model=AdminUserDetail, summary="User detail: profile, verification, salary account, destinations, rules, executions")
def admin_user(id: UUID, admin: Admin, request: Request, ctx: Ctx):
    u = ctx.db.one("select * from users where id=%s", (str(id),))
    if not u:
        raise not_found("User")
    uid = u["id"]
    acct = ctx.db.one("select * from collection_accounts where user_id=%s", (uid,))
    kyc = ctx.db.one("select * from kyc_verifications where user_id=%s", (uid,))
    ws = ctx.db.all("select * from wallets where user_id=%s and deleted_at is null order by created_at", (uid,))
    bs = ctx.db.all("select * from beneficiaries where user_id=%s and deleted_at is null order by created_at", (uid,))
    rules = ctx.db.all("select * from split_rules where user_id=%s and deleted_at is null order by priority, created_at", (uid,))
    salary_acct = get_user_account(ctx.db, uid, "salary", u["currency"])
    w_accts = [get_wallet_account(ctx.db, uid, w["id"], w["currency"]) for w in ws]
    balances = balances_of(ctx.db, [salary_acct, *w_accts])
    execs = ctx.db.all("select * from split_executions where user_id=%s order by created_at desc limit 50", (uid,))
    salary, _ = salary_list(ctx, user_id=uid, limit=50)
    audit(ctx.db, admin_actor(request, admin), "admin.user_viewed", ("user", uid))
    by_w = {r["wallet_id"]: r["id"] for r in rules if r["wallet_id"]}
    by_b = {r["beneficiary_id"]: r["id"] for r in rules if r["beneficiary_id"]}
    dests = {d["id"]: d for d in [*ws, *bs]}
    approved = u["kyc_status"] == "approved"
    return {
        "user": {**_user_row(u, acct["status"] if acct else None), "phone": u["phone"], "country": u["country"], "expectedSalaryDay": u["expected_salary_day"]},
        "verification": {
            "status": kyc["status"],
            "idType": kyc["id_type"],
            "idNumberMasked": f"*******{kyc['id_number_last4']}" if kyc["id_number_last4"] else None,
            "provider": kyc["provider"],
            "approvedAt": kyc["approved_at"],
        }
        if kyc
        else None,
        "salaryAccount": {
            "status": acct["status"],
            "accountNumber": acct["account_number"],
            "bankName": acct["bank_name"],
            "accountName": acct["account_name"],
            "balance": balances.get(salary_acct, 0),
        }
        if acct
        else None,
        "wallets": [to_wallet_dto(w, balances.get(a, 0), by_w.get(w["id"])) for w, a in zip(ws, w_accts)],
        "beneficiaries": [to_beneficiary_dto(b, by_b.get(b["id"])) for b in bs],
        "splitRules": [to_rule_dto(r, dests.get(r["wallet_id"] or r["beneficiary_id"]), approved) for r in rules],
        "salaryTransactions": [_strip(s) for s in salary],
        "executions": [to_execution_dto(e) for e in execs],
    }


# ------------------------------------------------------------------ salary transactions


@router.get("/salary-transactions", response_model=SalaryTxPage, summary="Platform-wide salary transactions")
def salary_transactions(
    admin: Admin,
    ctx: Ctx,
    page: Annotated[PageParams, Depends()],
    user_id: Annotated[UUID | None, Query(alias="userId")] = None,
    from_: Annotated[date | None, Query(alias="from")] = None,
    to: Annotated[date | None, Query()] = None,
    split_status: Annotated[Literal["not_split", "pending", "successful", "partially_completed", "failed"] | None, Query(alias="splitStatus")] = None,
    is_test: Annotated[Literal["true", "false"] | None, Query(alias="isTest")] = None,
):
    from datetime import UTC

    start = datetime(from_.year, from_.month, from_.day, tzinfo=UTC) if from_ else None
    end = datetime(to.year, to.month, to.day, tzinfo=UTC) + timedelta(days=1) if to else None
    items, total = salary_list(
        ctx,
        user_id=str(user_id) if user_id else None,
        start=start,
        end=end,
        split_status=split_status,
        is_test=None if is_test is None else is_test == "true",
        limit=page.page_size,
        offset=page.offset,
    )
    return paged_body([_strip(i) for i in items], page.page, page.page_size, total)


@router.get("/salary-transactions/{id}", response_model=SalaryTxDetail, summary="Salary transaction with its split outcome")
def salary_transaction(id: UUID, admin: Admin, ctx: Ctx):
    items, _ = salary_list(ctx, receipt_id=str(id), limit=1)
    if not items:
        raise not_found("Salary transaction")
    item = items[0]
    return {
        **_strip(item),
        "sender": item["_sender"],
        "execution": load_execution_detail(ctx, item["executionId"]) if item["executionId"] else None,
    }


@router.get("/executions/{id}", response_model=ExecutionDetailDto, summary="Split execution breakdown")
def admin_execution(id: UUID, admin: Admin, ctx: Ctx):
    return load_execution_detail(ctx, str(id))


# ------------------------------------------------------------------ test pay-ins


def payin_view(ctx: AppContext, pid: str, with_execution: bool = True) -> dict[str, Any]:
    p = ctx.db.one("select p.*, u.first_name, u.last_name from admin_payins p join users u on u.id = p.user_id where p.id=%s", (pid,))
    if not p:
        raise not_found("Pay-in")
    view = {
        "id": p["id"],
        "reference": p["reference"],
        "userId": p["user_id"],
        "userName": f"{p['first_name']} {p['last_name']}",
        "adminId": p["admin_id"],
        "amount": p["amount"],
        "currency": p["currency"],
        "status": p["status"],
        "providerStatus": p["provider_status"],
        "checkoutUrl": p["checkout_url"],
        "failureReason": p["failure_reason"],
        "salaryReceiptId": p["salary_receipt_id"],
        "createdAt": p["created_at"],
        "confirmedAt": p["confirmed_at"],
    }
    if with_execution:
        eid = ctx.db.scalar("select id from split_executions where salary_receipt_id=%s", (p["salary_receipt_id"],)) if p["salary_receipt_id"] else None
        view["execution"] = load_execution_detail(ctx, eid) if eid else None
    return view


@router.get("/payins/review/{id}", response_model=PayinReview, summary="Before a pay-in: the user's salary account and active split rules")
def payin_review(id: UUID, admin: Admin, ctx: Ctx):
    u = ctx.db.one("select * from users where id=%s", (str(id),))
    if not u:
        raise not_found("User")
    acct = ctx.db.one("select * from collection_accounts where user_id=%s", (u["id"],))
    rules = ctx.db.all(
        "select * from split_rules where user_id=%s and status='active' and deleted_at is null order by priority, created_at", (u["id"],)
    )
    reason = _payin_ineligibility(u["kyc_status"], acct["status"] if acct else None)
    out_rules = []
    for r in rules:
        dest = (
            ctx.db.one("select * from wallets where id=%s", (r["wallet_id"],))
            if r["wallet_id"]
            else ctx.db.one("select * from beneficiaries where id=%s", (r["beneficiary_id"],))
        )
        out_rules.append(to_rule_dto(r, dest, u["kyc_status"] == "approved"))
    return {
        "eligible": reason is None,
        "reason": reason,
        "salaryAccount": {"accountNumber": acct["account_number"], "bankName": acct["bank_name"], "accountName": acct["account_name"]} if acct else None,
        "activeRules": out_rules,
    }


@router.post(
    "/payins",
    status_code=201,
    response_model=PayinDetailDto,
    summary="Initiate a test salary pay-in for a verified user",
    description="Creates a payment with the provider (sandbox) tagged as a salary pay-in for the user. Complete it at checkoutUrl; the provider then "
    "sends payment.succeeded, which credits the salary account and runs the split with the same logic as a real salary. Nothing is shown as "
    "successful until the provider confirms. Use POST /admin/payins/{id}/verify to pull the status if a webhook is delayed.",
    dependencies=[limited("payins", 20, 60)],
)
def create_payin(body: PayinBody, admin: Admin, request: Request, ctx: Ctx):
    payments = require_payments(ctx)
    u = ctx.db.one("select * from users where id=%s", (str(body.user_id),))
    if not u:
        raise not_found("User")
    acct_status = ctx.db.scalar("select status from collection_accounts where user_id=%s", (u["id"],))
    reason = _payin_ineligibility(u["kyc_status"], acct_status)
    if reason:
        raise unprocessable("user_not_eligible", reason)
    if body.amount < 100:
        raise bad_request("amount_too_small", "Minimum pay-in is 100 minor units.")
    reference = new_reference("PAYIN", ctx.now())
    pid = ctx.db.scalar(
        "insert into admin_payins (reference, admin_id, user_id, amount, currency, status) values (%s,%s,%s,%s,%s,'initiated') returning id",
        (reference, admin["id"], u["id"], body.amount, u["currency"]),
    )
    name = f"{u['first_name']} {u['last_name']}"
    try:
        checkout_url, payment = payments.create_checkout_payment(
            reference=reference,
            amount=body.amount,
            currency=u["currency"],
            customer={"email": u["email"], "name": name},
            description=f"PaySplit test salary pay-in for {name}",
            callback_url=f"{ctx.settings.PUBLIC_BASE_URL}/v1/payins/callback",
            metadata={"purpose": "salary_test_payin", "userId": u["id"], "payinId": pid},
        )
    except Exception as err:
        ctx.db.execute("update admin_payins set status='failed', failure_reason=%s where id=%s", ((getattr(err, "message", None) or str(err))[:500], pid))
        raise
    ctx.db.execute("update admin_payins set checkout_url=%s, provider_status=%s where id=%s", (checkout_url, payment.provider_status, pid))
    audit(ctx.db, admin_actor(request, admin), "admin.payin_initiated", ("admin_payin", pid), {"userId": u["id"], "amount": body.amount})
    return payin_view(ctx, pid)


@router.post("/payins/{id}/verify", response_model=PayinDetailDto, summary="Ask the provider for the pay-in status and apply it")
def verify_payin(id: UUID, admin: Admin, request: Request, ctx: Ctx):
    payments = require_payments(ctx)
    p = ctx.db.one("select * from admin_payins where id=%s", (str(id),))
    if not p:
        raise not_found("Pay-in")
    if p["status"] == "confirmed":
        return payin_view(ctx, p["id"])
    payment = payments.verify_payment(p["reference"])
    apply_admin_payin_update(ctx, replace(payment, metadata={**payment.metadata, "purpose": "salary_test_payin"}))
    audit(ctx.db, admin_actor(request, admin), "admin.payin_verified", ("admin_payin", p["id"]), {"providerStatus": payment.provider_status})
    return payin_view(ctx, p["id"])


@router.get("/payins", response_model=PayinPage, summary="History of admin-initiated pay-ins")
def list_payins(admin: Admin, ctx: Ctx, page: Annotated[PageParams, Depends()]):
    ids = ctx.db.all("select id from admin_payins order by created_at desc limit %s offset %s", (page.page_size, page.offset))
    total = ctx.db.scalar("select count(*) from admin_payins")
    return paged_body([payin_view(ctx, r["id"], with_execution=False) for r in ids], page.page, page.page_size, total)


@router.get("/payins/{id}", response_model=PayinDetailDto, summary="Pay-in run detail and split outcome")
def get_payin(id: UUID, admin: Admin, ctx: Ctx):
    return payin_view(ctx, str(id))


# ------------------------------------------------------------------ audit & reconciliation


@router.get("/audit-logs", response_model=AuditPage, summary="Audit trail")
def audit_logs(
    admin: Admin,
    ctx: Ctx,
    page: Annotated[PageParams, Depends()],
    actor_type: Annotated[Literal["user", "admin", "system", "provider"] | None, Query(alias="actorType")] = None,
    actor_id: Annotated[str | None, Query(alias="actorId")] = None,
    action: Annotated[str | None, Query()] = None,
    target_id: Annotated[str | None, Query(alias="targetId")] = None,
):
    where, params = ["true"], []
    for col, val in (("actor_type", actor_type), ("actor_id", actor_id), ("action", action), ("target_id", target_id)):
        if val:
            where.append(f"{col}=%s")
            params.append(val)
    w = " and ".join(where)
    rows = ctx.db.all(f"select * from audit_logs where {w} order by created_at desc limit %s offset %s", (*params, page.page_size, page.offset))
    total = ctx.db.scalar(f"select count(*) from audit_logs where {w}", params)
    items = [
        {
            "id": r["id"],
            "actorType": r["actor_type"],
            "actorId": r["actor_id"],
            "action": r["action"],
            "targetType": r["target_type"],
            "targetId": r["target_id"],
            "ip": r["ip"],
            "metadata": r["metadata"] or {},
            "createdAt": r["created_at"],
        }
        for r in rows
    ]
    return paged_body(items, page.page, page.page_size, total)


def recon_report(ctx: AppContext) -> dict[str, Any]:
    by_status = ctx.db.all("select status, count(*) as n from transfers group by status")
    issues = ctx.db.all("select * from reconciliation_issues where resolved_at is null order by created_at desc limit 100")
    provider: dict[str, Any] = {"reachable": False, "balances": []}
    try:
        provider = {"reachable": True, "balances": require_payments(ctx).get_balances()}
    except Exception:
        pass  # reported as unreachable
    return {
        "ledger": trial_balance(ctx.db),
        "transfersByStatus": {r["status"]: int(r["n"]) for r in by_status},
        "openIssues": [
            {
                "id": i["id"],
                "kind": i["kind"],
                "subjectType": i["subject_type"],
                "subjectId": i["subject_id"],
                "details": i["details"] or {},
                "createdAt": i["created_at"],
            }
            for i in issues
        ],
        "provider": provider,
    }


@router.get("/reconciliation", response_model=ReconReport, summary="Reconciliation report")
def reconciliation(admin: Admin, ctx: Ctx):
    return recon_report(ctx)


@router.post(
    "/reconciliation/run",
    response_model=ReconRun,
    summary="Reconcile now: open transfers and collection-account credits against the provider",
    dependencies=[limited("recon", 5, 60)],
)
def run_reconciliation(admin: Admin, request: Request, ctx: Ctx):
    require_payments(ctx)
    checked = reconcile_open_transfers(ctx, 200)
    imported = reconcile_collection_credits(ctx, force=True)
    audit(ctx.db, admin_actor(request, admin), "admin.reconciliation_run", None, {"transfersChecked": checked, "creditsImported": imported})
    return {**recon_report(ctx), "transfersChecked": checked, "creditsImported": imported}


@router.post("/reconciliation/issues/{id}/resolve", response_model=Ok, summary="Mark a reconciliation issue resolved")
def resolve_issue(id: UUID, body: ResolveBody, admin: Admin, request: Request, ctx: Ctx):
    n = ctx.db.execute("update reconciliation_issues set resolved_at=%s where id=%s and resolved_at is null", (ctx.now(), str(id)))
    if not n:
        raise conflict("not_open", "Issue not found or already resolved.")
    audit(ctx.db, admin_actor(request, admin), "admin.reconciliation_issue_resolved", ("reconciliation_issue", str(id)), {"note": body.note})
    return {"ok": True}


