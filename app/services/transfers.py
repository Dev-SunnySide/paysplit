"""
Beneficiary transfer lifecycle.

  queued --claim--> submitting --provider ok--> pending --webhook/poll--> success --> (reversed)
                        |                                    `---------> failed
                        `-- timeout / 5xx --> unknown --reconcile: provider has it? --> adopt its status
                                                      `-- provider never saw it --> queued (same reference)

The transfer reference is also the provider Idempotency-Key, and every ledger movement uses a unique
journal reference, so retries, duplicate webhooks and concurrent workers can never pay a beneficiary
twice or post the same money twice. Final states never regress.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from app.context import AppContext
from app.db import Conn, jsonb
from app.money import format_money
from app.providers.errors import ProviderError
from app.providers.payments.types import BankAccount, ProviderTransfer
from app.references import new_reference
from app.services.audit import SYSTEM, Actor, audit
from app.services.ledger import Posting, get_system_account, get_user_account, lock_user, post_entry
from app.services.notifications import notify
from app.services.splits import refresh_execution_status

MAX_ATTEMPTS = 6
STUCK = timedelta(minutes=5)
OPEN = ("queued", "submitting", "pending", "unknown")


def backoff(attempt: int) -> timedelta:
    return timedelta(milliseconds=min(60 * 60_000, 30_000 * 2 ** max(0, attempt - 1)))


def _recipient(t: dict[str, Any]) -> dict[str, str]:
    return t["recipient"] or {}


def dispatch_transfer(ctx: AppContext, transfer_id: str) -> None:
    payments = ctx.payments
    if not payments:
        return
    now = ctx.now()
    claimed = ctx.db.one(
        """update transfers set status='submitting', attempts=attempts+1, last_attempt_at=%s, updated_at=%s
            where id=%s and status='queued' and (next_attempt_at is null or next_attempt_at <= %s) returning *""",
        (now, now, transfer_id, now),
    )
    if not claimed:
        return  # someone else has it, or it is not due
    r = _recipient(claimed)
    try:
        result = payments.transfer(
            reference=claimed["reference"],
            amount=claimed["amount"],
            currency=claimed["currency"],
            narration=claimed["narration"],
            recipient=BankAccount(r.get("bankCode", ""), r.get("bankName", ""), r.get("accountNumber", ""), r.get("accountName", "")),
            metadata={"transferId": claimed["id"], "userId": claimed["user_id"]},
        )
    except ProviderError as err:
        if err.kind == "definitive" and err.code != "duplicate_reference":
            fail_transfer(ctx, claimed["id"], f"{err.code}: {err.message}")
            return
        # Transient, or the provider already knows this reference: the outcome is UNKNOWN.
        # Never resend blindly; reconcile against the provider first.
        ctx.log.warning("transfer outcome unknown; will reconcile transfer=%s reason=%s", claimed["id"], err.message)
        _mark_unknown(ctx, claimed, err.message)
        return
    except Exception as err:  # unexpected: treat as unknown, never as failed
        ctx.log.exception("transfer dispatch error transfer=%s", claimed["id"])
        _mark_unknown(ctx, claimed, str(err))
        return
    apply_provider_transfer(ctx, result, "dispatch")


def _mark_unknown(ctx: AppContext, t: dict[str, Any], reason: str) -> None:
    with ctx.db.tx() as tx:
        tx.execute(
            "update transfers set status='unknown', failure_reason=%s, next_attempt_at=%s, updated_at=%s where id=%s and status='submitting'",
            (reason[:500], ctx.now() + backoff(t["attempts"]), ctx.now(), t["id"]),
        )
        if t["transaction_id"]:
            tx.execute("update transactions set status='retrying', updated_at=%s where id=%s", (ctx.now(), t["transaction_id"]))
        notify(
            tx,
            user_id=t["user_id"],
            type="transfer_retrying",
            title="Transfer delayed",
            body=f"A transfer of {format_money(t['amount'], t['currency'])} to {_recipient(t).get('accountName')} is delayed. "
            "We are confirming it with the bank and will retry safely if needed.",
            data={"transferId": t["id"]},
            dedupe_key=f"transfer_retrying:{t['id']}",
        )


def apply_provider_transfer(ctx: AppContext, pt: ProviderTransfer, source: str) -> None:
    """Applies an authoritative provider status (dispatch, webhook or polling). Idempotent and monotonic."""
    t = ctx.db.one("select * from transfers where reference=%s", (pt.reference,))
    if not t:
        ctx.log.warning("provider transfer update for unknown reference=%s source=%s", pt.reference, source)
        return
    if pt.amount != t["amount"]:
        record_issue(ctx, "transfer_amount_mismatch", t["id"], {"ours": t["amount"], "provider": pt.amount})
    if pt.status == "success":
        _settle(ctx, t["id"], pt)
    elif pt.status == "failed":
        if t["status"] == "success":
            record_issue(ctx, "failed_after_success", t["id"], {"providerStatus": pt.provider_status})
        else:
            fail_transfer(ctx, t["id"], pt.failure_reason or f"Provider status {pt.provider_status}")
    elif pt.status == "reversed":
        if t["status"] == "success":
            _reverse(ctx, t["id"], pt)
        else:
            fail_transfer(ctx, t["id"], pt.failure_reason or "Transfer was reversed by the bank")
    elif pt.status == "pending" and t["status"] in OPEN:
        with ctx.db.tx() as tx:
            n = tx.execute(
                "update transfers set status='pending', provider_status=%s, fee=%s, updated_at=%s where id=%s and status = any(%s)",
                (pt.provider_status, pt.fee or t["fee"], ctx.now(), t["id"], list(OPEN)),
            )
            if n and t["transaction_id"]:
                tx.execute("update transactions set status='pending', updated_at=%s where id=%s", (ctx.now(), t["transaction_id"]))


def _lock_transfer(tx: Conn, transfer_id: str) -> dict[str, Any] | None:
    uid = tx.scalar("select user_id from transfers where id=%s", (transfer_id,))
    if not uid:
        return None
    lock_user(tx, uid)
    return tx.one("select * from transfers where id=%s for update", (transfer_id,))


def _finish_allocation(tx: Conn, t: dict[str, Any], status: str, now: datetime) -> None:
    if not t["allocation_id"]:
        return
    extra = ", allocated_amount=0" if status == "failed" else ""
    execution_id = tx.scalar(f"update split_allocations set status=%s, updated_at=%s{extra} where id=%s returning execution_id", (status, now, t["allocation_id"]))
    if execution_id:
        refresh_execution_status(tx, execution_id, now)


def _settle(ctx: AppContext, transfer_id: str, pt: ProviderTransfer) -> None:
    with ctx.db.tx() as tx:
        t = _lock_transfer(tx, transfer_id)
        if not t or t["status"] not in OPEN:
            return
        now = ctx.now()
        fee = max(0, pt.fee or 0)
        cash = get_system_account(tx, "provider_cash", t["currency"])
        r = _recipient(t)
        post_entry(
            tx,
            reference=f"transfer:settle:{t['id']}",
            kind="transfer_settled",
            description=f"Transfer {t['reference']} paid to {r.get('accountName')}",
            currency=t["currency"],
            postings=[Posting(get_user_account(tx, t["user_id"], "payout_clearing", t["currency"]), "debit", t["amount"]), Posting(cash, "credit", t["amount"])],
            metadata={"transferId": t["id"]},
        )
        if fee > 0:
            # Provider payout fees are a PaySplit cost, not deducted from the user's allocation.
            post_entry(
                tx,
                reference=f"transfer:fee:{t['id']}",
                kind="transfer_fee",
                description=f"Payout fee for {t['reference']}",
                currency=t["currency"],
                postings=[Posting(get_system_account(tx, "fee_expense", t["currency"]), "debit", fee), Posting(cash, "credit", fee)],
            )
        tx.execute(
            "update transfers set status='success', provider_status=%s, fee=%s, failure_reason=null, completed_at=%s, updated_at=%s where id=%s",
            (pt.provider_status, fee, now, now, t["id"]),
        )
        if t["transaction_id"]:
            tx.execute("update transactions set status='success', failure_reason=null, completed_at=%s, updated_at=%s where id=%s", (now, now, t["transaction_id"]))
        _finish_allocation(tx, t, "success", now)
        txn_ref = tx.scalar("select reference from transactions where id=%s", (t["transaction_id"],)) if t["transaction_id"] else None
        amount = format_money(t["amount"], t["currency"])
        notify(
            tx,
            user_id=t["user_id"],
            type="disbursement_receipt",
            title="Transfer successful",
            body=f"{amount} was sent to {r.get('accountName')}.",
            data={"transferId": t["id"], "transactionId": t["transaction_id"]},
            dedupe_key=f"transfer_success:{t['id']}",
            email={
                "category": "disbursement_receipt",
                "subject": f"Receipt: {amount} sent to {r.get('accountName')}",
                "text": "\n".join(
                    [
                        f"Amount: {amount}",
                        f"To: {r.get('accountName')} · {r.get('bankName')} · ****{str(r.get('accountNumber', ''))[-4:]}",
                        f"Reference: {txn_ref or t['reference']}",
                        f"Date: {now.isoformat()}",
                        "Status: Successful",
                    ]
                ),
            },
        )
        audit(tx, Actor("provider", t["provider"]), "transfer.succeeded", ("transfer", t["id"]), {"amount": t["amount"]})


def fail_transfer(ctx: AppContext, transfer_id: str, reason: str) -> None:
    """Fails an open transfer and returns the reserved funds to the salary account."""
    with ctx.db.tx() as tx:
        t = _lock_transfer(tx, transfer_id)
        if not t or t["status"] not in OPEN:
            return
        now = ctx.now()
        r = _recipient(t)
        post_entry(
            tx,
            reference=f"transfer:fail:{t['id']}",
            kind="transfer_failed",
            description=f"Transfer {t['reference']} failed; funds returned to salary account",
            currency=t["currency"],
            postings=[
                Posting(get_user_account(tx, t["user_id"], "payout_clearing", t["currency"]), "debit", t["amount"]),
                Posting(get_user_account(tx, t["user_id"], "salary", t["currency"]), "credit", t["amount"]),
            ],
            metadata={"transferId": t["id"], "reason": reason[:200]},
        )
        tx.execute("update transfers set status='failed', failure_reason=%s, completed_at=%s, updated_at=%s where id=%s", (reason[:500], now, now, t["id"]))
        if t["transaction_id"]:
            tx.execute("update transactions set status='failed', failure_reason=%s, updated_at=%s where id=%s", (reason[:500], now, t["transaction_id"]))
        _finish_allocation(tx, t, "failed", now)
        amount = format_money(t["amount"], t["currency"])
        notify(
            tx,
            user_id=t["user_id"],
            type="transfer_failed",
            title="Transfer failed",
            body=f"A transfer of {amount} to {r.get('accountName')} failed. The money is back in your salary account.",
            data={"transferId": t["id"], "transactionId": t["transaction_id"]},
            dedupe_key=f"transfer_failed:{t['id']}",
            email={
                "subject": f"Transfer failed: {amount} to {r.get('accountName')}",
                "text": f"We could not complete a transfer of {amount} to {r.get('accountName')} ({r.get('bankName')}).\n\nReason: {reason}\n\n"
                "The full amount has been returned to your PaySplit salary account. Check the beneficiary's details, "
                "then use Run Now on your next salary or contact support.",
            },
        )
        audit(tx, SYSTEM, "transfer.failed", ("transfer", t["id"]), {"reason": reason[:200]})


def _reverse(ctx: AppContext, transfer_id: str, pt: ProviderTransfer) -> None:
    with ctx.db.tx() as tx:
        t = _lock_transfer(tx, transfer_id)
        if not t or t["status"] != "success":
            return
        now = ctx.now()
        r = _recipient(t)
        post_entry(
            tx,
            reference=f"transfer:reverse:{t['id']}",
            kind="transfer_reversed",
            description=f"Transfer {t['reference']} reversed by the bank",
            currency=t["currency"],
            postings=[
                Posting(get_system_account(tx, "provider_cash", t["currency"]), "debit", t["amount"]),
                Posting(get_user_account(tx, t["user_id"], "salary", t["currency"]), "credit", t["amount"]),
            ],
            metadata={"transferId": t["id"]},
        )
        tx.execute("update transfers set status='reversed', provider_status=%s, updated_at=%s where id=%s", (pt.provider_status, now, t["id"]))
        if t["transaction_id"]:
            tx.execute("update transactions set status='reversed', updated_at=%s where id=%s", (now, t["transaction_id"]))
        # The original record is kept; the reversal is a new, linked transaction.
        tx.execute(
            """insert into transactions (user_id, reference, type, status, amount, currency, description, source_label, destination_label,
                   beneficiary_id, transfer_id, related_transaction_id, provider_reference, completed_at)
               values (%s,%s,'reversal','success',%s,%s,%s,%s,'Salary account',%s,%s,%s,%s,%s)""",
            (t["user_id"], new_reference("REV", now), t["amount"], t["currency"], f"Reversal of transfer to {r.get('accountName')}",
             f"{r.get('accountName')} · {r.get('bankName')}", t["beneficiary_id"], t["id"], t["transaction_id"], t["reference"], now),
        )
        amount = format_money(t["amount"], t["currency"])
        notify(
            tx,
            user_id=t["user_id"],
            type="transfer_failed",
            title="Transfer reversed",
            body=f"{amount} sent to {r.get('accountName')} was reversed and returned to your salary account.",
            data={"transferId": t["id"]},
            dedupe_key=f"transfer_reversed:{t['id']}",
            email={
                "subject": f"Transfer reversed: {amount}",
                "text": f"The bank reversed a transfer of {amount} to {r.get('accountName')}. The amount is back in your salary account.",
            },
        )


def record_issue(ctx: AppContext, kind: str, transfer_id: str, details: dict[str, Any]) -> None:
    ctx.log.error("reconciliation issue kind=%s transfer=%s details=%s", kind, transfer_id, details)
    ctx.db.execute(
        "insert into reconciliation_issues (kind, subject_type, subject_id, details) values (%s,'transfer',%s,%s) on conflict do nothing",
        (kind, transfer_id, jsonb(details)),
    )


def dispatch_due_transfers(ctx: AppContext, limit: int = 50) -> int:
    """Sends every queued transfer that is due. Safe to run concurrently (claims are atomic)."""
    due = ctx.db.all(
        "select id from transfers where status='queued' and (next_attempt_at is null or next_attempt_at <= %s) limit %s", (ctx.now(), limit)
    )
    for d in due:
        dispatch_transfer(ctx, d["id"])
    return len(due)


def reconcile_open_transfers(ctx: AppContext, limit: int = 50) -> int:
    """Checks transfers with an unknown outcome, stuck mid-submission, or pending too long against the
    provider's record. Only a transfer the provider has NEVER seen is resent, with the same reference."""
    payments = ctx.payments
    if not payments:
        return 0
    now = ctx.now()
    stuck_before = now - STUCK
    rows = ctx.db.all(
        """select * from transfers
            where (status='unknown' and next_attempt_at <= %s)
               or (status='submitting' and updated_at < %s)
               or (status='pending' and updated_at < %s)
            limit %s""",
        (now, stuck_before, stuck_before, limit),
    )
    for t in rows:
        try:
            pt = payments.get_transfer(t["reference"])
        except ProviderError as err:
            if err.kind == "not_found":
                if t["status"] == "pending":
                    record_issue(ctx, "pending_transfer_missing_at_provider", t["id"], {})
                elif t["attempts"] >= MAX_ATTEMPTS:
                    fail_transfer(ctx, t["id"], "Could not be submitted to the bank after several attempts")
                else:
                    ctx.db.execute(
                        "update transfers set status='queued', next_attempt_at=%s, updated_at=%s where id=%s and status in ('unknown','submitting')",
                        (now + backoff(t["attempts"]), now, t["id"]),
                    )
            else:
                ctx.log.warning("reconcile: provider unavailable transfer=%s err=%s", t["id"], err.message)
                ctx.db.execute("update transfers set next_attempt_at=%s, updated_at=%s where id=%s", (now + backoff(t["attempts"]), now, t["id"]))
            continue
        apply_provider_transfer(ctx, pt, "reconcile")
        if pt.status == "pending":
            ctx.db.execute("update transfers set updated_at=%s where id=%s", (now, t["id"]))
    return len(rows)
