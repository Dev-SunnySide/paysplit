"""
Pure, deterministic allocation planner (no I/O). Rules (PRD 9.2):
 - Rules run in ascending priority (1 = highest); ties go to the earlier-created rule, then id.
 - Percentage rules use the ORIGINAL confirmed salary amount as their base; the base never shrinks.
 - Percentages round DOWN to the minor unit, so rounding can never over-allocate.
 - Each rule is checked against funds left after earlier successful allocations. A rule that
   cannot be fully funded is SKIPPED (never partially paid) and later rules are still evaluated.
 - Beneficiary transfers must also fit the per-transfer limit, the remaining daily limit and the
   provider minimum.
 - Whatever is not allocated stays in the salary account (the remainder).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Literal

from app.money import percentage_of

Method = Literal["fixed", "percentage"]
DestinationType = Literal["wallet", "beneficiary"]
SkipReason = Literal[
    "insufficient_funds",
    "destination_unavailable",
    "zero_amount",
    "below_minimum_transfer",
    "exceeds_transfer_limit",
    "exceeds_daily_limit",
]


@dataclass(frozen=True)
class PlanRule:
    id: str
    priority: int
    created_at: datetime
    method: Method
    fixed_amount: int | None
    percentage_bps: int | None
    destination_type: DestinationType
    destination_available: bool = True


@dataclass(frozen=True)
class Limits:
    min_transfer_amount: int
    per_transfer_limit: int
    remaining_daily_outbound: int


@dataclass(frozen=True)
class PlannedAllocation:
    rule_id: str
    position: int
    destination_type: DestinationType
    requested_amount: int
    available_before: int
    outcome: Literal["allocate", "skip"]
    allocated_amount: int
    skip_reason: SkipReason | None


@dataclass
class Plan:
    allocations: list[PlannedAllocation] = field(default_factory=list)
    total_to_wallets: int = 0
    total_to_beneficiaries: int = 0
    total_skipped_requested: int = 0
    remaining_amount: int = 0


def sort_rules_for_execution[T: PlanRule](rules: list[T]) -> list[T]:
    return sorted(rules, key=lambda r: (r.priority, r.created_at, r.id))


def requested_amount_for(method: str, fixed_amount: int | None, percentage_bps: int | None, salary_amount: int) -> int:
    if method == "fixed":
        return fixed_amount or 0
    return percentage_of(salary_amount, percentage_bps or 0)


def _is_minor(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def plan_split(salary_amount: int, available_amount: int, rules: list[PlanRule], limits: Limits) -> Plan:
    if not _is_minor(salary_amount):
        raise ValueError("salary_amount must be a non-negative integer")
    if not _is_minor(available_amount):
        raise ValueError("available_amount must be a non-negative integer")

    available = min(available_amount, salary_amount)
    daily_left = max(0, limits.remaining_daily_outbound)
    plan = Plan()

    for index, rule in enumerate(sort_rules_for_execution(rules)):
        requested = requested_amount_for(rule.method, rule.fixed_amount, rule.percentage_bps, salary_amount)

        def add(outcome: Literal["allocate", "skip"], reason: SkipReason | None) -> None:
            plan.allocations.append(
                PlannedAllocation(
                    rule_id=rule.id,
                    position=index + 1,
                    destination_type=rule.destination_type,
                    requested_amount=requested,
                    available_before=available,
                    outcome=outcome,
                    allocated_amount=requested if outcome == "allocate" else 0,
                    skip_reason=reason,
                )
            )

        reason: SkipReason | None = None
        if not rule.destination_available:
            reason = "destination_unavailable"
        elif requested <= 0:
            reason = "zero_amount"
        elif requested > available:
            reason = "insufficient_funds"
        elif rule.destination_type == "beneficiary":
            if requested < limits.min_transfer_amount:
                reason = "below_minimum_transfer"
            elif requested > limits.per_transfer_limit:
                reason = "exceeds_transfer_limit"
            elif requested > daily_left:
                reason = "exceeds_daily_limit"

        if reason:
            plan.total_skipped_requested += requested
            add("skip", reason)
            continue

        add("allocate", None)
        if rule.destination_type == "beneficiary":
            daily_left -= requested
            plan.total_to_beneficiaries += requested
        else:
            plan.total_to_wallets += requested
        available -= requested

    plan.remaining_amount = salary_amount - plan.total_to_wallets - plan.total_to_beneficiaries
    return plan


AllocationState = Literal["success", "pending", "failed", "skipped"]
ExecutionStatus = Literal["pending", "successful", "partially_completed", "failed"]


def execution_status_of(states: list[str]) -> ExecutionStatus:
    """Pending while anything awaits confirmation; successful when every allocation succeeded;
    partially_completed when some succeeded and others were skipped or failed; failed when none did."""
    if any(s == "pending" for s in states):
        return "pending"
    succeeded = sum(1 for s in states if s == "success")
    if succeeded == 0:
        return "failed"
    return "successful" if succeeded == len(states) else "partially_completed"
