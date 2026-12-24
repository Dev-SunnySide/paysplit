from __future__ import annotations

import uuid
from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Body, Query, Request
from pydantic import AfterValidator, Field, model_validator

from app.api.common import COMMON_ERRORS, CamelModel, Ok, PositiveMoney, StrictBody
from app.api.deps import Ctx, User, assert_kyc_approved, user_actor
from app.api.dto import RuleDto, to_rule_dto
from app.context import AppContext
from app.db import is_unique_violation
from app.domain.split_engine import requested_amount_for
from app.errors import conflict, not_found, unprocessable
from app.services.audit import audit
from app.services.splits import preview_plan, skip_message

router = APIRouter(tags=["Split rules"], responses=COMMON_ERRORS)

RuleName = Annotated[str, AfterValidator(str.strip), Field(min_length=1, max_length=60)]
Priority = Annotated[int, Field(ge=1, le=10, description="1 = highest, executes first")]
Bps = Annotated[int, Field(ge=1, le=10_000, description="Basis points: 1000 = 10%")]
Method = Literal["fixed", "percentage"]


def _allocation_problem(method: str, fixed_amount: int | None, percentage_bps: int | None) -> str | None:
    if method == "fixed" and not fixed_amount:
        return "fixedAmount is required for fixed rules"
    if method == "percentage" and not percentage_bps:
        return "percentageBps is required for percentage rules"
    return None


class CreateRuleBody(StrictBody):
    name: RuleName
    destination_type: Literal["wallet", "beneficiary"]
    destination_id: UUID
    priority: Priority
    activate: bool = False
    method: Method
    fixed_amount: PositiveMoney | None = None
    percentage_bps: Bps | None = None

    @model_validator(mode="after")
    def _check(self):
        problem = _allocation_problem(self.method, self.fixed_amount, self.percentage_bps)
        if problem:
            raise ValueError(problem)
        return self


class PatchRuleBody(StrictBody):
    name: RuleName | None = None
    priority: Priority | None = None
    method: Method | None = None
    fixed_amount: PositiveMoney | None = None
    percentage_bps: Bps | None = None


class PreviewBody(StrictBody):
    salary_amount: PositiveMoney


class ConfirmBody(StrictBody):
    confirm: Literal[True] = Field(description="Explicit confirmation after reviewing the rule")


class PreviewAllocation(CamelModel):
    rule_id: str
    rule_name: str
    destination_type: Literal["wallet", "beneficiary"]
    priority: int
    requested_amount: int
    allocated_amount: int
    outcome: Literal["allocate", "skip"]
    skip_reason: str | None
    skip_message: str | None


class PreviewDto(CamelModel):
    salary_amount: int
    total_to_wallets: int
    total_to_beneficiaries: int
    remaining_amount: int
    allocations: list[PreviewAllocation]


class RuleHistoryItem(CamelModel):
    execution_id: str
    execution_reference: str
    executed_at: datetime
    requested_amount: int
    allocated_amount: int
    status: Literal["success", "pending", "failed", "skipped"]
    skip_message: str | None


class RuleDetailDto(RuleDto):
    history: list[RuleHistoryItem]


def destination_of(ctx: AppContext, r: dict[str, Any]) -> dict[str, Any] | None:
    if r["wallet_id"]:
        return ctx.db.one("select * from wallets where id=%s", (r["wallet_id"],))
    return ctx.db.one("select * from beneficiaries where id=%s", (r["beneficiary_id"],))


def load_rule(ctx: AppContext, user: dict[str, Any], rid: UUID | str) -> dict[str, Any]:
    rule = ctx.db.one("select * from split_rules where id=%s and user_id=%s and deleted_at is null", (str(rid), user["id"]))
    if not rule:
        raise not_found("Split rule")
    return rule


def _to_dto(ctx: AppContext, user: dict[str, Any], rule: dict[str, Any]) -> dict[str, Any]:
    return to_rule_dto(rule, destination_of(ctx, rule), user["kyc_status"] == "approved")


def assert_no_over_allocation(ctx: AppContext, user: dict[str, Any], candidate: dict[str, Any]) -> None:
    """Rejects configurations that would over-allocate: active percentages may not exceed 100%, and when
    the user has told us their expected salary, fixed + percentage amounts may not exceed it.
    (At run time, insufficient funds are still handled by skipping, never by overdrawing.)"""
    others = ctx.db.all(
        "select * from split_rules where user_id=%s and status='active' and deleted_at is null and id <> %s", (user["id"], candidate["id"])
    )
    everything = [*others, candidate]
    total_bps = sum((r["percentage_bps"] or 0) for r in everything if r["method"] == "percentage")
    if total_bps > 10_000:
        raise unprocessable("over_allocation", "Active percentage rules would add up to more than 100% of your salary.", {"totalPercentageBps": total_bps})
    expected = user["expected_salary_amount"]
    if expected:
        projected = sum(requested_amount_for(r["method"], r["fixed_amount"], r["percentage_bps"], expected) for r in everything)
        if projected > expected:
            raise unprocessable(
                "over_allocation",
                "Active rules would allocate more than your expected salary.",
                {"expectedSalaryAmount": expected, "projectedAllocation": projected},
            )


@router.get("/split-rules", response_model=list[RuleDto], summary="List rules in execution order")
def list_rules(user: User, ctx: Ctx, status: Annotated[Literal["all", "active", "paused", "draft"], Query()] = "all"):
    sql = "select * from split_rules where user_id=%s and deleted_at is null"
    params: list[Any] = [user["id"]]
    if status != "all":
        sql += " and status=%s"
        params.append(status)
    rows = ctx.db.all(sql + " order by priority, created_at, id", params)
    return [_to_dto(ctx, user, r) for r in rows]


@router.post(
    "/split-rules",
    status_code=201,
    response_model=RuleDto,
    summary="Create a rule (draft by default)",
    description="One rule per wallet/beneficiary: if the destination already has one, 409 destination_has_rule returns its id so the client can open it "
    "for reconfiguration. Set activate=true (requires approved KYC) to activate immediately after review.",
)
def create_rule(body: CreateRuleBody, user: User, request: Request, ctx: Ctx):
    table = "wallets" if body.destination_type == "wallet" else "beneficiaries"
    dest = ctx.db.one(f"select * from {table} where id=%s and user_id=%s and deleted_at is null", (str(body.destination_id), user["id"]))
    if not dest:
        raise not_found("Wallet" if body.destination_type == "wallet" else "Beneficiary")
    col = "wallet_id" if body.destination_type == "wallet" else "beneficiary_id"
    existing = ctx.db.scalar(f"select id from split_rules where {col}=%s and deleted_at is null", (dest["id"],))
    if existing:
        raise conflict("destination_has_rule", "This destination already has a split rule. Reconfigure it instead.", {"ruleId": existing})

    draft = {
        "id": str(uuid.uuid4()),
        "method": body.method,
        "fixed_amount": body.fixed_amount if body.method == "fixed" else None,
        "percentage_bps": body.percentage_bps if body.method == "percentage" else None,
    }
    if body.activate:
        assert_kyc_approved(user)
        assert_no_over_allocation(ctx, user, draft)
    try:
        rule = ctx.db.one(
            """insert into split_rules (id, user_id, name, destination_type, wallet_id, beneficiary_id, method, fixed_amount, percentage_bps, priority, status)
               values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) returning *""",
            (
                draft["id"], user["id"], body.name, body.destination_type,
                dest["id"] if body.destination_type == "wallet" else None,
                dest["id"] if body.destination_type == "beneficiary" else None,
                draft["method"], draft["fixed_amount"], draft["percentage_bps"], body.priority,
                "active" if body.activate else "draft",
            ),
        )
    except Exception as err:
        if is_unique_violation(err):
            raise conflict("destination_has_rule", "This destination already has a split rule.") from err
        raise
    assert rule is not None
    audit(ctx.db, user_actor(request, user), "split_rule.created", ("split_rule", rule["id"]), {"status": rule["status"], "method": rule["method"]})
    return _to_dto(ctx, user, rule)


@router.post("/split-rules/preview", response_model=PreviewDto, summary="Preview how a salary amount would be split by your active rules (no money moves)")
def preview(body: PreviewBody, user: User, ctx: Ctx):
    plan, rules, _ = preview_plan(ctx, user, body.salary_amount)
    by_id = {r["id"]: r for r in rules}
    return {
        "salaryAmount": body.salary_amount,
        "totalToWallets": plan.total_to_wallets,
        "totalToBeneficiaries": plan.total_to_beneficiaries,
        "remainingAmount": plan.remaining_amount,
        "allocations": [
            {
                "ruleId": a.rule_id,
                "ruleName": by_id[a.rule_id]["name"],
                "destinationType": a.destination_type,
                "priority": by_id[a.rule_id]["priority"],
                "requestedAmount": a.requested_amount,
                "allocatedAmount": a.allocated_amount,
                "outcome": a.outcome,
                "skipReason": a.skip_reason,
                "skipMessage": skip_message(a.skip_reason),
            }
            for a in plan.allocations
        ],
    }


@router.get("/split-rules/{id}", response_model=RuleDetailDto, summary="Rule configuration and execution history")
def get_rule(id: UUID, user: User, ctx: Ctx):
    rule = load_rule(ctx, user, id)
    history = ctx.db.all(
        """select a.requested_amount, a.allocated_amount, a.status, a.skip_reason, e.id as execution_id, e.reference, e.created_at
             from split_allocations a join split_executions e on e.id = a.execution_id
            where a.rule_id=%s and e.user_id=%s order by e.created_at desc limit 24""",
        (rule["id"], user["id"]),
    )
    return {
        **_to_dto(ctx, user, rule),
        "history": [
            {
                "executionId": h["execution_id"],
                "executionReference": h["reference"],
                "executedAt": h["created_at"],
                "requestedAmount": h["requested_amount"],
                "allocatedAmount": h["allocated_amount"],
                "status": h["status"],
                "skipMessage": skip_message(h["skip_reason"]),
            }
            for h in history
        ],
    }


@router.patch(
    "/split-rules/{id}",
    response_model=RuleDto,
    summary="Reconfigure a rule (name, allocation, priority)",
    description="Changes apply to future executions only. Past executions keep a snapshot of the rule as it was.",
)
def patch_rule(id: UUID, body: PatchRuleBody, user: User, request: Request, ctx: Ctx):
    rule = load_rule(ctx, user, id)
    method = body.method or rule["method"]
    nxt = {
        "id": rule["id"],
        "method": method,
        "fixed_amount": (body.fixed_amount or rule["fixed_amount"]) if method == "fixed" else None,
        "percentage_bps": (body.percentage_bps or rule["percentage_bps"]) if method == "percentage" else None,
    }
    problem = _allocation_problem(method, nxt["fixed_amount"], nxt["percentage_bps"])
    if problem:
        raise unprocessable("invalid_allocation", problem)
    if rule["status"] == "active":
        assert_no_over_allocation(ctx, user, nxt)
    updated = ctx.db.one(
        """update split_rules set method=%s, fixed_amount=%s, percentage_bps=%s, name=coalesce(%s, name), priority=coalesce(%s, priority), updated_at=%s
            where id=%s returning *""",
        (nxt["method"], nxt["fixed_amount"], nxt["percentage_bps"], body.name, body.priority, ctx.now(), rule["id"]),
    )
    assert updated is not None
    pick = lambda r: {"method": r["method"], "fixedAmount": r["fixed_amount"], "percentageBps": r["percentage_bps"], "priority": r["priority"]}  # noqa: E731
    audit(ctx.db, user_actor(request, user), "split_rule.updated", ("split_rule", rule["id"]), {"before": pick(rule), "after": pick(updated)})
    return _to_dto(ctx, user, updated)


def _transition(ctx: AppContext, user: dict[str, Any], request: Request, rid: UUID, path: str, to: str, allowed_from: tuple[str, ...]) -> dict[str, Any]:
    rule = load_rule(ctx, user, rid)
    if rule["status"] not in allowed_from:
        raise conflict("invalid_transition", f"Cannot {path} a {rule['status']} rule.")
    if to == "active":
        assert_kyc_approved(user)
        dest = destination_of(ctx, rule)
        if not dest or dest["deleted_at"]:
            raise conflict("destination_removed", "The destination of this rule was removed.")
        assert_no_over_allocation(ctx, user, rule)
    updated = ctx.db.one("update split_rules set status=%s, updated_at=%s where id=%s returning *", (to, ctx.now(), rule["id"]))
    audit(ctx.db, user_actor(request, user), f"split_rule.{path}", ("split_rule", rule["id"]))
    return _to_dto(ctx, user, updated or rule)


@router.post("/split-rules/{id}/activate", response_model=RuleDto, summary="Activate a draft rule", description='Requires approved KYC and { "confirm": true }.')
def activate(id: UUID, body: ConfirmBody, user: User, request: Request, ctx: Ctx):
    return _transition(ctx, user, request, id, "activate", "active", ("draft",))


@router.post("/split-rules/{id}/pause", response_model=RuleDto, summary="Pause a rule", description="Paused rules are skipped by future executions.")
def pause(id: UUID, user: User, request: Request, ctx: Ctx, body: Annotated[dict[str, Any] | None, Body()] = None):
    return _transition(ctx, user, request, id, "pause", "paused", ("active",))


@router.post("/split-rules/{id}/resume", response_model=RuleDto, summary="Resume a paused rule", description='Requires approved KYC and { "confirm": true }.')
def resume(id: UUID, body: ConfirmBody, user: User, request: Request, ctx: Ctx):
    return _transition(ctx, user, request, id, "resume", "active", ("paused",))


@router.delete("/split-rules/{id}", response_model=Ok, summary="Delete a rule (history is kept)")
def delete_rule(id: UUID, user: User, request: Request, ctx: Ctx):
    rule = load_rule(ctx, user, id)
    ctx.db.execute("update split_rules set deleted_at=%s, updated_at=%s where id=%s", (ctx.now(), ctx.now(), rule["id"]))
    audit(ctx.db, user_actor(request, user), "split_rule.deleted", ("split_rule", rule["id"]))
    return {"ok": True}
