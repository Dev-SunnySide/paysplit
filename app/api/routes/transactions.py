from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

from app.api.common import COMMON_ERRORS, CamelModel, Ok, PageParams, paged_body
from app.api.deps import Ctx, User, limited, user_actor
from app.api.dto import (
    CollectionAccountDto,
    ExecutionDto,
    NotificationDto,
    TransactionDto,
    WalletDto,
    page_model,
    to_collection_account_dto,
    to_execution_dto,
    to_notification_dto,
    to_transaction_dto,
    to_wallet_dto,
)
from app.api.routes.wallets import TransactionPage
from app.context import AppContext
from app.dates import add_days, days_in_month, local_date_in, next_expected_salary_date, pay_cycle_of, start_of_local_day
from app.errors import bad_request, not_found
from app.security import mask_account_number
from app.services.audit import audit
from app.services.ledger import balances_of, get_user_account, get_wallet_account
from app.services.splits import unsplit_receipts
from app.services.statements import build_statement, receipt_pdf, statement_csv, statement_pdf

router = APIRouter(responses=COMMON_ERRORS)
NotificationPage = page_model(NotificationDto, "NotificationPage")

TxnType = Literal["salary_credit", "wallet_allocation", "beneficiary_transfer", "wallet_to_salary", "reversal"]
TxnStatus = Literal["pending", "retrying", "success", "failed", "reversed"]
DateQ = Annotated[date | None, Query(description="YYYY-MM-DD (inclusive, user timezone)")]


class TransferInfo(CamelModel):
    recipient_name: str
    recipient_bank: str
    recipient_account_masked: str
    attempts: int
    provider_status: str | None
    next_step: str | None


class TransactionDetailDto(TransactionDto):
    execution_reference: str | None
    rule_name: str | None
    transfer: TransferInfo | None


class Period(BaseModel):
    label: str
    from_: str = Field(alias="from")
    to: str


class Prompt(BaseModel):
    code: str
    message: str
    action: str


class DashboardDto(CamelModel):
    period: Period
    salary_account: CollectionAccountDto
    salary_received: int = Field(description="Confirmed salary received in the period")
    total_allocated: int = Field(description="Successful wallet allocations + settled beneficiary transfers in the period")
    total_to_wallets: int
    total_to_beneficiaries: int
    total_wallet_balance: int
    salary_remaining: int = Field(description="Current salary account balance")
    pending_transfers_amount: int
    next_expected_salary_date: str | None
    next_expected_split_date: str | None
    salary_status: Literal["not_configured", "awaiting", "received", "overdue"] = Field(description="For the current pay cycle")
    run_now_available: bool
    wallets: list[WalletDto]
    recent_splits: list[ExecutionDto]
    recent_transactions: list[TransactionDto]
    unread_notifications: int
    prompts: list[Prompt]


def _range(tz: str, start: date | None, end: date | None) -> tuple[datetime | None, datetime | None]:
    return (start_of_local_day(start, tz) if start else None, start_of_local_day(add_days(end, 1), tz) if end else None)


def _load_txn(ctx: AppContext, user_id: str, tid: UUID) -> dict[str, Any]:
    t = ctx.db.one("select * from transactions where id=%s and user_id=%s", (str(tid), user_id))
    if not t:
        raise not_found("Transaction")
    return t


@router.get("/transactions", tags=["Transactions"], response_model=TransactionPage, summary="Search and filter transaction history")
def list_transactions(
    user: User,
    ctx: Ctx,
    page: Annotated[PageParams, Depends()],
    type: Annotated[TxnType | None, Query()] = None,
    status: Annotated[TxnStatus | None, Query()] = None,
    wallet_id: Annotated[UUID | None, Query(alias="walletId")] = None,
    beneficiary_id: Annotated[UUID | None, Query(alias="beneficiaryId")] = None,
    q: Annotated[str | None, Query(min_length=1, max_length=80, description="Search reference or description")] = None,
    from_: Annotated[date | None, Query(alias="from", description="YYYY-MM-DD (inclusive, user timezone)")] = None,
    to: DateQ = None,
):
    start, end = _range(user["timezone"], from_, to)
    where, params = ["user_id=%s"], [user["id"]]
    for col, val in (("type", type), ("status", status), ("wallet_id", wallet_id and str(wallet_id)), ("beneficiary_id", beneficiary_id and str(beneficiary_id))):
        if val:
            where.append(f"{col}=%s")
            params.append(val)
    if start:
        where.append("created_at >= %s")
        params.append(start)
    if end:
        where.append("created_at < %s")
        params.append(end)
    term = (q or "").strip()
    if term:
        like = "%" + term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        where.append("(reference ilike %s or description ilike %s)")
        params += [like, like]
    w = " and ".join(where)
    items = ctx.db.all(f"select * from transactions where {w} order by created_at desc limit %s offset %s", (*params, page.page_size, page.offset))
    total = ctx.db.scalar(f"select count(*) from transactions where {w}", params)
    return paged_body([to_transaction_dto(t) for t in items], page.page, page.page_size, total)


@router.get("/transactions/{id}", tags=["Transactions"], response_model=TransactionDetailDto, summary="Transaction detail")
def get_transaction(id: UUID, user: User, ctx: Ctx):
    t = _load_txn(ctx, user["id"], id)
    exec_ref = ctx.db.scalar("select reference from split_executions where id=%s", (t["execution_id"],)) if t["execution_id"] else None
    rule_name = ctx.db.scalar("select name from split_rules where id=%s", (t["rule_id"],)) if t["rule_id"] else None
    tr = ctx.db.one("select * from transfers where id=%s", (t["transfer_id"],)) if t["transfer_id"] else None
    next_step = {
        "failed": "The money was returned to your salary account. Check the beneficiary details; your next salary split will try again.",
        "retrying": "The bank has not confirmed this transfer yet. We are checking with the bank and will only retry if it was not received. No action needed.",
        "pending": "Waiting for the bank to confirm.",
    }.get(t["status"])
    return {
        **to_transaction_dto(t),
        "executionReference": exec_ref,
        "ruleName": rule_name,
        "transfer": {
            "recipientName": tr["recipient"]["accountName"],
            "recipientBank": tr["recipient"].get("bankName", ""),
            "recipientAccountMasked": mask_account_number(tr["recipient"]["accountNumber"]),
            "attempts": tr["attempts"],
            "providerStatus": tr["provider_status"],
            "nextStep": next_step,
        }
        if tr
        else None,
    }


_PDF = {200: {"content": {"application/pdf": {}}, "description": "PDF document"}}


@router.get(
    "/transactions/{id}/receipt",
    tags=["Transactions"],
    summary="Download a PDF receipt (successful transactions)",
    response_class=Response,
    responses=_PDF,
)
def get_receipt(id: UUID, user: User, ctx: Ctx) -> Response:
    t = _load_txn(ctx, user["id"], id)
    if t["status"] != "success":
        raise bad_request("receipt_unavailable", "Receipts are available once a transaction has succeeded.")
    tr = ctx.db.one("select recipient from transfers where id=%s", (t["transfer_id"],)) if t["transfer_id"] else None
    exec_ref = ctx.db.scalar("select reference from split_executions where id=%s", (t["execution_id"],)) if t["execution_id"] else None
    pdf = receipt_pdf(t, recipient_account=tr["recipient"]["accountNumber"] if tr else None, execution_reference=exec_ref)
    return Response(pdf, media_type="application/pdf", headers={"Content-Disposition": f'attachment; filename="receipt-{t["reference"]}.pdf"'})


@router.get(
    "/statements",
    tags=["Transactions"],
    summary="Download an account statement (CSV or PDF)",
    description="Defaults to the current month. Totals are computed from the ledger and the response header X-Statement-Reconciled says whether "
    "opening + in - out = closing.",
    response_class=Response,
    responses={200: {"content": {"text/csv": {}, "application/pdf": {}}, "description": "Statement file"}},
    dependencies=[limited("statements", 20, 60)],
)
def get_statement(
    user: User,
    request: Request,
    ctx: Ctx,
    from_: Annotated[date | None, Query(alias="from", description="YYYY-MM-DD (inclusive, user timezone)")] = None,
    to: DateQ = None,
    format: Annotated[Literal["csv", "pdf"], Query()] = "csv",
) -> Response:
    tz = user["timezone"]
    today = local_date_in(tz, ctx.now())
    start_d = from_ or today.replace(day=1)
    end_d = to or today
    start, end = _range(tz, start_d, end_d)
    assert start and end
    if start >= end:
        raise bad_request("invalid_range", '"from" must be on or before "to".')
    if end - start > timedelta(days=400):
        raise bad_request("invalid_range", "Statements cover at most ~13 months.")
    s = build_statement(ctx, user, start, end)
    audit(ctx.db, user_actor(request, user), "statement.downloaded", ("user", user["id"]), {"from": start_d.isoformat(), "to": end_d.isoformat(), "format": format})
    name = f"paysplit-statement-{start_d.isoformat()}-to-{end_d.isoformat()}"
    headers = {"X-Statement-Reconciled": str(s.totals["reconciled"]).lower(), "Content-Disposition": f'attachment; filename="{name}.{format}"'}
    if format == "pdf":
        return Response(statement_pdf(s), media_type="application/pdf", headers=headers)
    return Response(statement_csv(s), media_type="text/csv; charset=utf-8", headers=headers)


# ------------------------------------------------------------------ dashboard


@router.get(
    "/dashboard",
    tags=["Dashboard"],
    response_model=DashboardDto,
    summary="Overview: salary account, allocations, wallets, upcoming split, prompts",
    description="All balances come from the ledger. salaryReceived counts only confirmed incoming salary; internal wallet allocations are never counted "
    "as income. The expected salary date is an estimate, not a confirmation.",
)
def dashboard(user: User, ctx: Ctx):
    now = ctx.now()
    tz = user["timezone"]
    today = local_date_in(tz, now)
    month_start = start_of_local_day(today.replace(day=1), tz)
    uid = user["id"]
    salary_acct = get_user_account(ctx.db, uid, "salary", user["currency"])
    acct = ctx.db.one("select * from collection_accounts where user_id=%s", (uid,))
    ws = ctx.db.all("select * from wallets where user_id=%s and deleted_at is null order by created_at", (uid,))
    w_accts = [get_wallet_account(ctx.db, uid, w["id"], w["currency"]) for w in ws]
    balances = balances_of(ctx.db, [salary_acct, *w_accts])
    rules = ctx.db.all("select id, wallet_id, status from split_rules where user_id=%s and deleted_at is null", (uid,))
    sums = ctx.db.one(
        """select coalesce(sum(case when type='salary_credit' and status='success' then amount else 0 end),0) as received,
                  coalesce(sum(case when type='wallet_allocation' and status='success' then amount else 0 end),0) as to_wallets,
                  coalesce(sum(case when type='beneficiary_transfer' and status='success' then amount else 0 end),0) as to_bens
             from transactions where user_id=%s and created_at >= %s""",
        (uid, month_start),
    ) or {}
    pending = int(
        ctx.db.scalar(
            "select coalesce(sum(amount),0) from transactions where user_id=%s and type='beneficiary_transfer' and status in ('pending','retrying')", (uid,)
        )
    )
    recent_splits = ctx.db.all("select * from split_executions where user_id=%s order by created_at desc limit 5", (uid,))
    recent_tx = ctx.db.all("select * from transactions where user_id=%s order by created_at desc limit 10", (uid,))
    unread = ctx.db.scalar("select count(*) from notifications where user_id=%s and read_at is null", (uid,))

    received = int(sums.get("received", 0))
    to_w, to_b = int(sums.get("to_wallets", 0)), int(sums.get("to_bens", 0))
    cycle = pay_cycle_of(tz, now)
    salary_status, next_salary = "not_configured", None
    day = user["expected_salary_day"]
    if day:
        next_salary = next_expected_salary_date(day, tz, now).isoformat()
        this_month_expected = min(day, days_in_month(today.year, today.month))
        salary_status = "received" if received > 0 else ("overdue" if today.day > this_month_expected else "awaiting")
    elif received > 0:
        salary_status = "received"

    approved = user["kyc_status"] == "approved"
    unsplit = unsplit_receipts(ctx.db, uid) if approved else []
    has_active = any(r["status"] == "active" for r in rules)
    prompts = []
    if not user["country"] or not user["phone"]:
        prompts.append({"code": "complete_profile", "message": "Add your country and phone number.", "action": "PATCH /v1/me"})
    if not approved:
        prompts.append({"code": "kyc_required", "message": "Verify your identity to unlock your salary account and splits.", "action": "GET /v1/kyc"})
    if approved and (not acct or acct["status"] != "active"):
        prompts.append({"code": "salary_account_pending", "message": "Your salary account is being set up.", "action": "GET /v1/salary-account"})
    if not day:
        prompts.append({"code": "set_salary_date", "message": "Tell us when your salary usually arrives.", "action": "PATCH /v1/me"})
    if not has_active:
        prompts.append({"code": "create_rules", "message": "Create and activate split rules to automate your salary.", "action": "POST /v1/split-rules"})
    if salary_status == "overdue":
        prompts.append(
            {"code": "salary_overdue", "message": "Your salary has not arrived yet this month. Nothing will be split until it does.", "action": "GET /v1/salary-account"}
        )
    rule_by_wallet = {r["wallet_id"]: r["id"] for r in rules if r["wallet_id"]}
    return {
        "period": {"label": f"This month ({cycle})", "from": month_start.isoformat(), "to": now.isoformat()},
        "salaryAccount": to_collection_account_dto(acct, balances.get(salary_acct, 0), user["currency"], approved),
        "salaryReceived": received,
        "totalAllocated": to_w + to_b,
        "totalToWallets": to_w,
        "totalToBeneficiaries": to_b,
        "totalWalletBalance": sum(balances.get(a, 0) for a in w_accts),
        "salaryRemaining": balances.get(salary_acct, 0),
        "pendingTransfersAmount": pending,
        "nextExpectedSalaryDate": next_salary,
        "nextExpectedSplitDate": next_salary if has_active else None,
        "salaryStatus": salary_status,
        "runNowAvailable": has_active and len(unsplit) > 0,
        "wallets": [to_wallet_dto(w, balances.get(a, 0), rule_by_wallet.get(w["id"])) for w, a in zip(ws, w_accts)],
        "recentSplits": [to_execution_dto(e) for e in recent_splits],
        "recentTransactions": [to_transaction_dto(t) for t in recent_tx],
        "unreadNotifications": int(unread),
        "prompts": prompts,
    }


# ------------------------------------------------------------------ notifications


@router.get("/notifications", tags=["Notifications"], response_model=NotificationPage, summary="In-app notifications")
def list_notifications(user: User, ctx: Ctx, page: Annotated[PageParams, Depends()], unread_only: Annotated[bool, Query(alias="unreadOnly")] = False):
    where = "user_id=%s" + (" and read_at is null" if unread_only else "")
    items = ctx.db.all(f"select * from notifications where {where} order by created_at desc limit %s offset %s", (user["id"], page.page_size, page.offset))
    total = ctx.db.scalar(f"select count(*) from notifications where {where}", (user["id"],))
    return paged_body([to_notification_dto(n) for n in items], page.page, page.page_size, total)


@router.post("/notifications/read-all", tags=["Notifications"], response_model=Ok, summary="Mark all as read")
def read_all(user: User, ctx: Ctx):
    ctx.db.execute("update notifications set read_at=%s where user_id=%s and read_at is null", (ctx.now(), user["id"]))
    return {"ok": True}


@router.post("/notifications/{id}/read", tags=["Notifications"], response_model=Ok, summary="Mark one as read")
def read_one(id: UUID, user: User, ctx: Ctx):
    n = ctx.db.execute("update notifications set read_at=coalesce(read_at, %s) where id=%s and user_id=%s", (ctx.now(), str(id), user["id"]))
    if not n:
        raise not_found("Notification")
    return {"ok": True}
