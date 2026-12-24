from __future__ import annotations

import itertools
from dataclasses import replace
from datetime import UTC, datetime

import pytest

from app.domain.split_engine import Limits, PlanRule, execution_status_of, plan_split
from app.money import percentage_of

NAIRA = 100  # minor units per naira
LIMITS = Limits(min_transfer_amount=100, per_transfer_limit=5_000_000 * NAIRA, remaining_daily_outbound=20_000_000 * NAIRA)
_seq = itertools.count(1)


def rule(method: str, **kw) -> PlanRule:
    n = next(_seq)
    base = PlanRule(
        id=f"r{n:03d}",
        priority=5,
        created_at=datetime(2026, 1, 1, 0, 0, n % 60, tzinfo=UTC),
        method=method,  # type: ignore[arg-type]
        fixed_amount=None,
        percentage_bps=None,
        destination_type="beneficiary",
        destination_available=True,
    )
    return replace(base, **kw)


def test_brief_example():
    """600k salary, 10% tithe, 100k mum, 50k brother, 200k savings."""
    salary = 600_000 * NAIRA
    rules = [
        rule("percentage", percentage_bps=1000, priority=1),
        rule("fixed", fixed_amount=100_000 * NAIRA, priority=2),
        rule("fixed", fixed_amount=50_000 * NAIRA, priority=3),
        rule("fixed", fixed_amount=200_000 * NAIRA, priority=4, destination_type="wallet"),
    ]
    plan = plan_split(salary, salary, rules, LIMITS)
    assert [a.allocated_amount for a in plan.allocations] == [n * NAIRA for n in (60_000, 100_000, 50_000, 200_000)]
    assert plan.total_to_beneficiaries == 210_000 * NAIRA
    assert plan.total_to_wallets == 200_000 * NAIRA
    assert plan.remaining_amount == 190_000 * NAIRA
    # Conservation: nothing created or lost.
    assert plan.total_to_wallets + plan.total_to_beneficiaries + plan.remaining_amount == salary


def test_skips_unfundable_rule_and_keeps_evaluating():
    rules = [
        rule("fixed", fixed_amount=70_000, priority=1),
        rule("fixed", fixed_amount=50_000, priority=2),  # only 30_000 left -> skip
        rule("fixed", fixed_amount=20_000, priority=3),  # still fits
    ]
    plan = plan_split(100_000, 100_000, rules, LIMITS)
    assert [(a.outcome, a.allocated_amount, a.skip_reason) for a in plan.allocations] == [
        ("allocate", 70_000, None),
        ("skip", 0, "insufficient_funds"),
        ("allocate", 20_000, None),
    ]
    assert plan.allocations[1].available_before == 30_000
    assert plan.remaining_amount == 10_000


def test_percentages_use_original_salary():
    rules = [
        rule("fixed", fixed_amount=50_000, priority=1, destination_type="wallet"),
        rule("percentage", percentage_bps=2500, priority=2, destination_type="wallet"),
    ]
    assert plan_split(100_000, 100_000, rules, LIMITS).allocations[1].allocated_amount == 25_000


def test_orders_by_priority_then_created_then_id():
    late = rule("fixed", fixed_amount=1_000, priority=1, created_at=datetime(2026, 2, 1, tzinfo=UTC))
    early = rule("fixed", fixed_amount=1_000, priority=1, created_at=datetime(2026, 1, 1, tzinfo=UTC))
    first = rule("fixed", fixed_amount=1_000, priority=1, created_at=datetime(2025, 12, 31, tzinfo=UTC))
    low = rule("fixed", fixed_amount=1_000, priority=10)
    plan = plan_split(10_000, 10_000, [low, late, early, first], LIMITS)
    assert [a.rule_id for a in plan.allocations] == [first.id, early.id, late.id, low.id]
    assert [a.position for a in plan.allocations] == [1, 2, 3, 4]


def test_rounds_percentages_down():
    rules = [rule("percentage", percentage_bps=3333, priority=p, destination_type="wallet") for p in (1, 2, 3)]
    plan = plan_split(10_001, 10_001, rules, LIMITS)
    assert [a.allocated_amount for a in plan.allocations] == [3333, 3333, 3333]
    assert plan.remaining_amount == 2
    assert percentage_of(999, 10_000) == 999
    assert percentage_of(1, 5000) == 0


def test_limits_apply_to_beneficiaries_only():
    rules = [
        rule("fixed", fixed_amount=50, priority=1),  # below provider minimum
        rule("fixed", fixed_amount=50, priority=2, destination_type="wallet"),  # wallets have no minimum
        rule("fixed", fixed_amount=6_000, priority=3),  # over per-transfer limit
        rule("fixed", fixed_amount=4_000, priority=4),
        rule("fixed", fixed_amount=2_000, priority=5),  # daily limit exhausted
    ]
    plan = plan_split(100_000, 100_000, rules, Limits(100, 5_000, 5_000))
    assert [a.skip_reason for a in plan.allocations] == ["below_minimum_transfer", None, "exceeds_transfer_limit", None, "exceeds_daily_limit"]


def test_unverified_tier_blocks_disbursement_but_allows_wallets():
    rules = [rule("fixed", fixed_amount=1_000, priority=1), rule("fixed", fixed_amount=1_000, priority=2, destination_type="wallet")]
    plan = plan_split(10_000, 10_000, rules, Limits(100, 0, 0))
    assert [a.outcome for a in plan.allocations] == ["skip", "allocate"]


def test_skips_removed_destinations_and_zero_amounts():
    rules = [
        rule("fixed", fixed_amount=1_000, priority=1, destination_available=False),
        rule("percentage", percentage_bps=1, priority=2),  # 0.01% of 50 kobo floors to 0
    ]
    plan = plan_split(50, 50, rules, LIMITS)
    assert [a.skip_reason for a in plan.allocations] == ["destination_unavailable", "zero_amount"]
    assert plan.remaining_amount == 50


def test_never_allocates_more_than_available():
    plan = plan_split(10_000, 5_000, [rule("fixed", fixed_amount=8_000, priority=1, destination_type="wallet")], LIMITS)
    assert plan.allocations[0].skip_reason == "insufficient_funds"


def test_rejects_non_integer_money():
    with pytest.raises(ValueError):
        plan_split(10.5, 10, [], LIMITS)  # type: ignore[arg-type]


def test_execution_status():
    assert execution_status_of(["success", "pending"]) == "pending"
    assert execution_status_of(["success", "success"]) == "successful"
    assert execution_status_of(["success", "skipped"]) == "partially_completed"
    assert execution_status_of(["success", "failed"]) == "partially_completed"
    assert execution_status_of(["failed", "skipped"]) == "failed"
    assert execution_status_of([]) == "failed"
