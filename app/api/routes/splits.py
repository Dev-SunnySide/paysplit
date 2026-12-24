from __future__ import annotations

from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import Field

from app.api.common import COMMON_ERRORS, CamelModel, IdempotencyKey, PageParams, paged_body
from app.api.deps import Ctx, User, assert_kyc_approved, limited
from app.api.dto import ExecutionDetailDto, ExecutionDto, page_model, to_allocation_dto, to_execution_dto
from app.context import AppContext
from app.errors import conflict, not_found
from app.services.idempotency import with_idempotency
from app.services.ledger import balance_of, get_user_account
from app.services.splits import preview_plan, run_now, skip_message, unsplit_receipts
from app.services.transfers import dispatch_transfer

router = APIRouter(tags=["Splits"], responses=COMMON_ERRORS)
ExecutionPage = page_model(ExecutionDto, "ExecutionPage")


class RunNowAllocation(CamelModel):
    rule_id: str
    rule_name: str
    destination_type: Literal["wallet", "beneficiary"]
    requested_amount: int
    allocated_amount: int
    outcome: Literal["allocate", "skip"]
    skip_message: str | None


class RunNowPlan(CamelModel):
    salary_receipt_id: str
    salary_amount: int
    available_amount: int
    total_to_wallets: int
    total_to_beneficiaries: int
    remaining_amount: int
    allocations: list[RunNowAllocation]


class RunNowPreview(CamelModel):
    eligible: bool
    reason: str | None = Field(description="Why Run Now is unavailable, when it is")
    unsplit_salary_count: int
    unsplit_salary_total: int
    salary_account_balance: int
    preview: RunNowPlan | None


class RunNowResult(CamelModel):
    executions: list[ExecutionDetailDto]


def load_execution_detail(ctx: AppContext, execution_id: str, user_id: str | None = None) -> dict[str, Any]:
    if user_id:
        e = ctx.db.one("select * from split_executions where id=%s and user_id=%s", (execution_id, user_id))
    else:
        e = ctx.db.one("select * from split_executions where id=%s", (execution_id,))
    if not e:
        raise not_found("Split execution")
    allocs = ctx.db.all("select * from split_allocations where execution_id=%s order by position", (e["id"],))
    return {**to_execution_dto(e), "allocations": [to_allocation_dto(a) for a in allocs]}


@router.get("/splits", response_model=ExecutionPage, summary="Split history (one entry per execution)")
def list_splits(
    user: User,
    ctx: Ctx,
    page: Annotated[PageParams, Depends()],
    status: Annotated[Literal["pending", "successful", "partially_completed", "failed"] | None, Query()] = None,
):
    where, params = "user_id=%s", [user["id"]]
    if status:
        where += " and status=%s"
        params.append(status)
    items = ctx.db.all(f"select * from split_executions where {where} order by created_at desc limit %s offset %s", (*params, page.page_size, page.offset))
    total = ctx.db.scalar(f"select count(*) from split_executions where {where}", params)
    return paged_body([to_execution_dto(e) for e in items], page.page, page.page_size, total)


@router.get(
    "/splits/run-now/preview",
    response_model=RunNowPreview,
    summary="Review what Run Now would do before confirming",
    description="Run Now only splits confirmed salary payments that have never been split. Funds already allocated or committed to pending transfers "
    "are never allocated again.",
)
def run_now_preview(user: User, ctx: Ctx):
    receipts = unsplit_receipts(ctx.db, user["id"])
    balance = balance_of(ctx.db, get_user_account(ctx.db, user["id"], "salary", user["currency"]))
    base = {"unsplitSalaryCount": len(receipts), "unsplitSalaryTotal": sum(r["amount"] for r in receipts), "salaryAccountBalance": balance}
    if user["kyc_status"] != "approved":
        return {**base, "eligible": False, "reason": "Identity verification is required.", "preview": None}
    if not receipts:
        return {**base, "eligible": False, "reason": "There is no confirmed salary that has not already been split.", "preview": None}
    first = receipts[0]
    available = min(first["amount"], balance)
    plan, rules, _ = preview_plan(ctx, user, first["amount"], available)
    if not rules:
        return {**base, "eligible": False, "reason": "You have no active split rules.", "preview": None}
    names = {r["id"]: r["name"] for r in rules}
    return {
        **base,
        "eligible": True,
        "reason": None,
        "preview": {
            "salaryReceiptId": first["id"],
            "salaryAmount": first["amount"],
            "availableAmount": available,
            "totalToWallets": plan.total_to_wallets,
            "totalToBeneficiaries": plan.total_to_beneficiaries,
            "remainingAmount": plan.remaining_amount,
            "allocations": [
                {
                    "ruleId": a.rule_id,
                    "ruleName": names[a.rule_id],
                    "destinationType": a.destination_type,
                    "requestedAmount": a.requested_amount,
                    "allocatedAmount": a.allocated_amount,
                    "outcome": a.outcome,
                    "skipMessage": skip_message(a.skip_reason),
                }
                for a in plan.allocations
            ],
        },
    }


@router.post(
    "/splits/run-now",
    response_model=RunNowResult,
    summary="Run Now: split eligible, unallocated salary immediately",
    description="Requires approved KYC and an Idempotency-Key. Each salary payment can be split only once, whether automatically or manually, so "
    "repeating Run Now never allocates the same funds twice. Returns each execution with successful, pending, failed and skipped allocations.",
    dependencies=[limited("run-now", 5, 60)],
)
def post_run_now(idempotency_key: IdempotencyKey, user: User, ctx: Ctx):
    assert_kyc_approved(user)

    def run() -> tuple[int, Any]:
        results = run_now(ctx, user)
        executed = [r for _, r in results if r.outcome == "executed"]
        if not executed:
            reason = results[0][1].reason if results and results[0][1].outcome == "blocked" else "nothing_to_split"
            raise conflict(
                "nothing_to_split",
                "You have no active split rules." if reason == "no_active_rules" else "There is no eligible salary that has not already been split.",
                {"reason": reason},
            )
        # Submit transfers now so the response shows the latest status (pending if the bank is slow).
        for e in executed:
            for tid in e.transfer_ids:
                dispatch_transfer(ctx, tid)
        return 200, {"executionIds": [e.execution_id for e in executed]}

    _, body, _ = with_idempotency(ctx, f"user:{user['id']}:run-now", idempotency_key, {}, run)
    return {"executions": [load_execution_detail(ctx, eid, user["id"]) for eid in body["executionIds"]]}


@router.get(
    "/splits/{id}",
    response_model=ExecutionDetailDto,
    summary="Execution breakdown per rule",
    description="Each allocation keeps a snapshot of the rule and destination as they were at execution time.",
)
def get_split(id: UUID, user: User, ctx: Ctx):
    return load_execution_detail(ctx, str(id), user["id"])
