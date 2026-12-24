from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Literal

from app.context import AppContext
from app.dates import local_date_in, start_of_local_day
from app.db import Conn, DbOrConn, jsonb
from app.domain.split_engine import Limits, Plan, PlanRule, execution_status_of, plan_split
from app.money import format_money
from app.references import new_reference
from app.services.audit import Actor, audit
from app.services.ledger import Posting, balance_of, get_user_account, get_wallet_account, lock_user, post_entry
from app.services.notifications import notify

Trigger = Literal["automatic", "manual", "admin_test"]

SKIP_MESSAGES = {
    "insufficient_funds": "Skipped — Insufficient Funds",
    "destination_unavailable": "Skipped — Destination no longer available",
    "zero_amount": "Skipped — Calculated amount is zero",
    "below_minimum_transfer": "Skipped — Below the minimum transfer amount",
    "exceeds_transfer_limit": "Skipped — Exceeds your per-transfer limit",
    "exceeds_daily_limit": "Skipped — Exceeds your daily transfer limit",
}


def skip_message(reason: str | None) -> str | None:
    return SKIP_MESSAGES.get(reason, reason) if reason else None


@dataclass
class ExecuteResult:
    outcome: Literal["executed", "already_split", "blocked"]
    execution_id: str | None = None
    transfer_ids: list[str] = field(default_factory=list)
    reason: str | None = None


_RULES_SQL = """
select r.*,
       w.id as w_id, w.name as w_name, w.category as w_category, w.deleted_at as w_deleted_at,
       b.id as b_id, b.name as b_name, b.category as b_category, b.deleted_at as b_deleted_at,
       b.bank_code as b_bank_code, b.bank_name as b_bank_name, b.account_number as b_account_number,
       b.account_name as b_account_name, b.narration as b_narration
  from split_rules r
  left join wallets w on w.id = r.wallet_id
  left join beneficiaries b on b.id = r.beneficiary_id
 where r.user_id = %s and r.status = 'active' and r.deleted_at is null
"""


def load_active_rules(db: DbOrConn, user_id: str) -> list[dict[str, Any]]:
    return db.all(_RULES_SQL, (user_id,))


def _dest(r: dict[str, Any]) -> dict[str, Any] | None:
    p = "w_" if r["destination_type"] == "wallet" else "b_"
    if not r[f"{p}id"]:
        return None
    return {"id": r[f"{p}id"], "name": r[f"{p}name"], "category": r[f"{p}category"], "deleted_at": r[f"{p}deleted_at"]}


def to_plan_rule(r: dict[str, Any]) -> PlanRule:
    d = _dest(r)
    return PlanRule(
        id=r["id"],
        priority=r["priority"],
        created_at=r["created_at"],
        method=r["method"],
        fixed_amount=r["fixed_amount"],
        percentage_bps=r["percentage_bps"],
        destination_type=r["destination_type"],
        destination_available=bool(d and not d["deleted_at"]),
    )


def snapshot_of(r: dict[str, Any]) -> dict[str, Any]:
    d = _dest(r)
    return {
        "name": r["name"],
        "destinationType": r["destination_type"],
        "destinationName": d["name"] if d else "(removed)",
        "destinationCategory": d["category"] if d else "other",
        "method": r["method"],
        "fixedAmount": r["fixed_amount"],
        "percentageBps": r["percentage_bps"],
        "priority": r["priority"],
    }


def limits_for(ctx: AppContext, db: DbOrConn, user: dict[str, Any]) -> dict[str, Any]:
    """Tiered limits. Unverified users cannot disburse at all."""
    day_start = start_of_local_day(local_date_in(user["timezone"], ctx.now()), user["timezone"])
    used = int(db.scalar("select coalesce(sum(amount),0) from transfers where user_id=%s and status<>'failed' and created_at >= %s", (user["id"], day_start)))
    verified = user["kyc_status"] == "approved"
    per = ctx.settings.LIMIT_VERIFIED_PER_TRANSFER if verified else 0
    daily = ctx.settings.LIMIT_VERIFIED_DAILY_OUTBOUND if verified else 0
    return {
        "tier": "verified" if verified else "unverified",
        "perTransferLimit": per,
        "dailyOutboundLimit": daily,
        "dailyOutboundUsed": used,
        "remainingDailyOutbound": max(0, daily - used),
        "minTransferAmount": ctx.payments.min_transfer_amount if ctx.payments else 100,
    }


def _limits(lim: dict[str, Any]) -> Limits:
    return Limits(lim["minTransferAmount"], lim["perTransferLimit"], lim["remainingDailyOutbound"])


def preview_plan(ctx: AppContext, user: dict[str, Any], salary_amount: int, available_amount: int | None = None) -> tuple[Plan, list[dict], dict]:
    """Dry run with the user's current active rules. Never moves money."""
    rules = load_active_rules(ctx.db, user["id"])
    lim = limits_for(ctx, ctx.db, user)
    plan = plan_split(salary_amount, salary_amount if available_amount is None else available_amount, [to_plan_rule(r) for r in rules], _limits(lim))
    return plan, rules, lim


def execute_split_for_receipt(ctx: AppContext, receipt_id: str, trigger: Trigger, actor: Actor, admin_id: str | None = None) -> ExecuteResult:
    """
    Executes the split for one confirmed salary receipt. Guarantees:
     - a receipt is split at most once (unique index on split_executions.salary_receipt_id);
     - at most one AUTOMATIC execution per pay cycle (partial unique index);
     - money operations for a user are serialised (advisory lock);
     - wallet allocations post immediately; beneficiary transfers are reserved in a clearing account
       and sent to the provider AFTER commit (never inside a database transaction).
    """
    with ctx.db.tx() as tx:
        receipt = tx.one("select * from salary_receipts where id=%s", (receipt_id,))
        if not receipt:
            return ExecuteResult("blocked", reason="receipt_not_found")
        lock_user(tx, receipt["user_id"])
        already = tx.scalar("select id from split_executions where salary_receipt_id=%s", (receipt_id,))
        if already:
            return ExecuteResult("already_split", execution_id=already)
        user = tx.one("select * from users where id=%s", (receipt["user_id"],))
        if not user or user["kyc_status"] != "approved":
            return ExecuteResult("blocked", reason="kyc_required")
        if trigger == "automatic" and tx.scalar(
            "select id from split_executions where user_id=%s and pay_cycle=%s and trigger='automatic'", (user["id"], receipt["pay_cycle"])
        ):
            return ExecuteResult("blocked", reason="cycle_already_split")
        rules = load_active_rules(tx, user["id"])
        if not rules:
            return ExecuteResult("blocked", reason="no_active_rules")

        now = ctx.now()
        currency = receipt["currency"]
        salary_acct = get_user_account(tx, user["id"], "salary", currency)
        clearing_acct = get_user_account(tx, user["id"], "payout_clearing", currency)
        available = max(0, min(receipt["amount"], balance_of(tx, salary_acct)))
        lim = limits_for(ctx, tx, user)
        plan = plan_split(receipt["amount"], available, [to_plan_rule(r) for r in rules], _limits(lim))
        by_id = {r["id"]: r for r in rules}

        reference = new_reference("SPL", now)
        execution_id = tx.scalar(
            """insert into split_executions (user_id, reference, salary_receipt_id, trigger, pay_cycle, salary_amount, available_amount,
                   total_to_wallets, total_to_beneficiaries, total_skipped, remaining_amount, status, initiated_by_admin_id)
               values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'pending',%s) returning id""",
            (user["id"], reference, receipt["id"], trigger, receipt["pay_cycle"], receipt["amount"], available, plan.total_to_wallets,
             plan.total_to_beneficiaries, plan.total_skipped_requested, plan.remaining_amount, admin_id),
        )

        transfer_ids: list[str] = []
        states: list[str] = []
        skipped_for_funds: list[str] = []
        for a in plan.allocations:
            rule = by_id[a.rule_id]
            alloc_id = tx.scalar(
                """insert into split_allocations (execution_id, rule_id, position, rule_snapshot, destination_type, wallet_id, beneficiary_id,
                       requested_amount, available_before, allocated_amount, status, skip_reason)
                   values (%s,%s,%s,%s,%s,%s,%s,%s,%s,0,%s,%s) returning id""",
                (execution_id, rule["id"], a.position, jsonb(snapshot_of(rule)), rule["destination_type"], rule["wallet_id"], rule["beneficiary_id"],
                 a.requested_amount, a.available_before, "skipped" if a.outcome == "skip" else "pending", a.skip_reason),
            )
            if a.outcome == "skip":
                states.append("skipped")
                if a.skip_reason == "insufficient_funds":
                    skipped_for_funds.append(rule["name"])
                continue

            if rule["destination_type"] == "wallet":
                post_entry(
                    tx,
                    reference=f"alloc:{alloc_id}",
                    kind="wallet_allocation",
                    description=f"Split {reference}: {rule['name']} -> wallet {rule['w_name']}",
                    currency=currency,
                    postings=[
                        Posting(salary_acct, "debit", a.allocated_amount),
                        Posting(get_wallet_account(tx, user["id"], rule["w_id"], currency), "credit", a.allocated_amount),
                    ],
                    metadata={"executionId": execution_id, "allocationId": alloc_id},
                )
                txn_id = tx.scalar(
                    """insert into transactions (user_id, reference, type, status, amount, currency, description, source_label, destination_label,
                           category, wallet_id, salary_receipt_id, execution_id, rule_id, is_test, completed_at)
                       values (%s,%s,'wallet_allocation','success',%s,%s,%s,'Salary account',%s,%s,%s,%s,%s,%s,%s,%s) returning id""",
                    (user["id"], new_reference("ALW", now), a.allocated_amount, currency, f"{rule['name']} (split {reference})", rule["w_name"],
                     rule["w_category"], rule["w_id"], receipt["id"], execution_id, rule["id"], receipt["is_test"], now),
                )
                tx.execute(
                    "update split_allocations set status='success', allocated_amount=%s, transaction_id=%s, updated_at=%s where id=%s",
                    (a.allocated_amount, txn_id, now, alloc_id),
                )
                states.append("success")
            else:
                transfer_id = str(uuid.uuid4())
                # Our reference doubles as the provider Idempotency-Key: a retry can never pay twice.
                transfer_ref = f"PST-{transfer_id.replace('-', '').upper()}"
                txn_id = tx.scalar(
                    """insert into transactions (user_id, reference, type, status, amount, currency, description, source_label, destination_label,
                           category, beneficiary_id, salary_receipt_id, execution_id, rule_id, transfer_id, provider_reference, is_test)
                       values (%s,%s,'beneficiary_transfer','pending',%s,%s,%s,'Salary account',%s,%s,%s,%s,%s,%s,%s,%s,%s) returning id""",
                    (user["id"], new_reference("TRF", now), a.allocated_amount, currency, f"{rule['name']} (split {reference})",
                     f"{rule['b_name']} · {rule['b_bank_name']}", rule["b_category"], rule["b_id"], receipt["id"], execution_id, rule["id"],
                     transfer_id, transfer_ref, receipt["is_test"]),
                )
                recipient = {"bankCode": rule["b_bank_code"], "bankName": rule["b_bank_name"], "accountNumber": rule["b_account_number"], "accountName": rule["b_account_name"]}
                tx.execute(
                    """insert into transfers (id, user_id, beneficiary_id, allocation_id, reference, provider, amount, currency, recipient,
                           narration, status, transaction_id)
                       values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'queued',%s)""",
                    (transfer_id, user["id"], rule["b_id"], alloc_id, transfer_ref, ctx.payments.name if ctx.payments else "unconfigured",
                     a.allocated_amount, currency, jsonb(recipient), (rule["b_narration"] or f"PaySplit {rule['name']}")[:100], txn_id),
                )
                # Reserve the funds now so nothing else can allocate them while the transfer is in flight.
                post_entry(
                    tx,
                    reference=f"transfer:init:{transfer_id}",
                    kind="transfer_initiated",
                    description=f"Split {reference}: {rule['name']} -> {rule['b_name']}",
                    currency=currency,
                    postings=[Posting(salary_acct, "debit", a.allocated_amount), Posting(clearing_acct, "credit", a.allocated_amount)],
                    metadata={"executionId": execution_id, "allocationId": alloc_id, "transferId": transfer_id},
                )
                tx.execute(
                    "update split_allocations set allocated_amount=%s, transaction_id=%s, transfer_id=%s, updated_at=%s where id=%s",
                    (a.allocated_amount, txn_id, transfer_id, now, alloc_id),
                )
                transfer_ids.append(transfer_id)
                states.append("pending")

        status = execution_status_of(states)
        tx.execute("update split_executions set status=%s, completed_at=%s where id=%s", (status, None if status == "pending" else now, execution_id))
        if skipped_for_funds:
            names = ", ".join(skipped_for_funds)
            notify(
                tx,
                user_id=user["id"],
                type="insufficient_funds",
                title="Some rules were skipped",
                body=f"Not enough salary was available for: {names}.",
                data={"executionId": execution_id},
                dedupe_key=f"insufficient:{execution_id}",
                email={
                    "subject": "Some split rules were skipped (insufficient funds)",
                    "text": f"When we split your salary (reference {reference}) there was not enough left for: {names}.\n\n"
                    "Those rules were skipped, not partially paid. The remainder stays in your salary account.",
                },
            )
        if status != "pending":
            notify_execution_finished(tx, execution_id)
        audit(tx, actor, "split.executed", ("split_execution", execution_id), {"trigger": trigger, "status": status, "receiptId": receipt["id"]})
        return ExecuteResult("executed", execution_id=execution_id, transfer_ids=transfer_ids)


def refresh_execution_status(tx: Conn, execution_id: str, now: datetime) -> None:
    """Recomputes an execution's status from its allocations after a transfer settles or fails."""
    allocs = tx.all("select status, allocated_amount, destination_type from split_allocations where execution_id=%s", (execution_id,))
    ex = tx.one("select * from split_executions where id=%s", (execution_id,))
    if not ex:
        return
    status = execution_status_of([a["status"] for a in allocs])
    live = [a for a in allocs if a["status"] in ("success", "pending")]
    to_w = sum(a["allocated_amount"] for a in live if a["destination_type"] == "wallet")
    to_b = sum(a["allocated_amount"] for a in live if a["destination_type"] == "beneficiary")
    tx.execute(
        "update split_executions set status=%s, total_to_wallets=%s, total_to_beneficiaries=%s, remaining_amount=%s, completed_at=%s where id=%s",
        (status, to_w, to_b, ex["salary_amount"] - to_w - to_b, None if status == "pending" else (ex["completed_at"] or now), execution_id),
    )
    if ex["status"] == "pending" and status != "pending":
        notify_execution_finished(tx, execution_id)


def notify_execution_finished(tx: Conn, execution_id: str) -> None:
    ex = tx.one("select * from split_executions where id=%s", (execution_id,))
    if not ex:
        return
    allocs = tx.all("select * from split_allocations where execution_id=%s order by position", (execution_id,))
    cur = tx.scalar("select currency from salary_receipts where id=%s", (ex["salary_receipt_id"],)) or "NGN"
    lines = []
    for a in allocs:
        s = a["rule_snapshot"]
        state = skip_message(a["skip_reason"]) if a["status"] == "skipped" else a["status"]
        amt = a["requested_amount"] if a["status"] == "skipped" else a["allocated_amount"]
        lines.append(f"• {s['name']} -> {s['destinationName']}: {format_money(amt, cur)} ({state})")
    label = {"successful": "completed", "partially_completed": "partially completed", "failed": "failed", "pending": "pending"}.get(ex["status"], ex["status"])
    allocated = ex["total_to_wallets"] + ex["total_to_beneficiaries"]
    notify(
        tx,
        user_id=ex["user_id"],
        type="split_summary",
        title=f"Salary split {label}",
        body=f"{format_money(allocated, cur)} allocated, {format_money(ex['remaining_amount'], cur)} remains in your salary account.",
        data={"executionId": execution_id},
        dedupe_key=f"split_finished:{execution_id}",
        email={
            "category": "split_summary",
            "subject": f"Your salary split {label} ({ex['reference']})",
            "text": "\n".join(
                [
                    f"Salary: {format_money(ex['salary_amount'], cur)}",
                    f"To wallets: {format_money(ex['total_to_wallets'], cur)}",
                    f"To beneficiaries: {format_money(ex['total_to_beneficiaries'], cur)}",
                    f"Remaining in salary account: {format_money(ex['remaining_amount'], cur)}",
                    "",
                    *lines,
                ]
            ),
        },
    )


def unsplit_receipts(db: DbOrConn, user_id: str) -> list[dict[str, Any]]:
    """Confirmed salary receipts of a user that have never been split, oldest first."""
    return db.all(
        """select * from salary_receipts s
            where s.user_id=%s and not exists (select 1 from split_executions e where e.salary_receipt_id = s.id)
            order by s.received_at""",
        (user_id,),
    )


def run_now(ctx: AppContext, user: dict[str, Any]) -> list[tuple[str, ExecuteResult]]:
    """Splits every confirmed salary of the user that has never been split (manual trigger)."""
    return [(r["id"], execute_split_for_receipt(ctx, r["id"], "manual", Actor("user", user["id"]))) for r in unsplit_receipts(ctx.db, user["id"])]
