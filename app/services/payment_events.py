"""
Entry point for payment-provider webhooks.
 1. Verify the signature over the raw body (reject otherwise).
 2. Store the event keyed by (provider, event id): duplicates are acknowledged and skipped.
 3. Apply it. Every handler is itself idempotent, so a redelivery after a crash is harmless.
Events can arrive out of order; handlers never regress a final state.
"""

from __future__ import annotations

import json
from typing import Literal

from app.context import AppContext
from app.db import jsonb
from app.errors import unauthorized
from app.providers.payments.types import ProviderPayment, WebhookEvent
from app.services.audit import SYSTEM, Actor
from app.services.salary import SalaryCredit, ingest_salary_credit
from app.services.splits import ExecuteResult, Trigger, execute_split_for_receipt
from app.services.transfers import apply_provider_transfer, dispatch_transfer


def handle_payment_webhook(ctx: AppContext, raw_body: bytes, headers: dict[str, str]) -> dict[str, str]:
    payments = ctx.payments
    if not payments or not payments.verify_webhook(raw_body, headers):
        raise unauthorized("Invalid webhook signature", "invalid_signature")

    event = payments.parse_webhook(raw_body)
    payload = json.loads(raw_body.decode("utf-8"))
    inserted = ctx.db.scalar(
        "insert into webhook_events (provider, event_id, event_type, payload) values (%s,%s,%s,%s) on conflict do nothing returning id",
        (payments.name, event.event_id, event.type, jsonb(payload)),
    )
    if not inserted:
        processed = ctx.db.scalar("select processed_at from webhook_events where provider=%s and event_id=%s", (payments.name, event.event_id))
        if processed:
            return {"status": "duplicate", "eventId": event.event_id}

    try:
        outcome = _apply_payment_event(ctx, event)
    except Exception as err:
        ctx.db.execute(
            "update webhook_events set error=%s where provider=%s and event_id=%s", (str(err)[:1000], payments.name, event.event_id)
        )
        raise  # non-2xx makes the provider redeliver
    ctx.db.execute(
        "update webhook_events set processed_at=%s, error=null where provider=%s and event_id=%s", (ctx.now(), payments.name, event.event_id)
    )
    return {"status": outcome, "eventId": event.event_id}


def _apply_payment_event(ctx: AppContext, event: WebhookEvent) -> Literal["processed", "ignored"]:
    assert ctx.payments is not None
    if event.kind == "collection_credited" and event.payment:
        p = event.payment
        if p.status != "success":
            return "ignored"
        res = ingest_salary_credit(
            ctx,
            SalaryCredit(
                provider=ctx.payments.name,
                provider_reference=p.reference,
                amount=p.amount_paid or p.amount,
                fee=p.fee,
                currency=p.currency,
                sender=p.sender,
                received_at=p.paid_at or ctx.now(),
                source="virtual_account",
                is_test=False,
                collection_account_reference=p.collection_account_reference,
            ),
        )
        if res.unmatched:
            ctx.log.warning("credit for unknown collection account reference=%s", p.reference)
            return "ignored"
        if res.created and res.receipt_id:
            split_and_dispatch(ctx, res.receipt_id, "automatic")
        return "processed"
    if event.kind == "payment_updated" and event.payment:
        if event.payment.metadata.get("purpose") != "salary_test_payin":
            return "ignored"
        apply_admin_payin_update(ctx, event.payment)
        return "processed"
    if event.kind == "transfer_updated" and event.transfer:
        apply_provider_transfer(ctx, event.transfer, "webhook")
        return "processed"
    return "ignored"


def split_and_dispatch(ctx: AppContext, receipt_id: str, trigger: Trigger, admin_id: str | None = None) -> ExecuteResult:
    """Runs the split for a fresh receipt, then dispatches its transfers outside the request path."""
    actor = Actor("admin", admin_id) if admin_id else SYSTEM
    result = execute_split_for_receipt(ctx, receipt_id, trigger, actor, admin_id)
    if trigger == "automatic":
        # Recorded after the attempt completes (even when blocked), so the scheduler's missed-run job
        # only retries receipts whose attempt never finished (crash, outage).
        ctx.db.execute("insert into job_runs (job, run_key) values ('auto_split_attempt', %s) on conflict do nothing", (receipt_id,))
    if result.outcome == "executed" and result.transfer_ids:
        ids = list(result.transfer_ids)

        def send() -> None:
            for tid in ids:
                dispatch_transfer(ctx, tid)

        ctx.background.run("dispatch-transfers", send)
    return result


def apply_admin_payin_update(ctx: AppContext, payment: ProviderPayment) -> None:
    """Confirms an admin test pay-in. The confirmed payment becomes a salary receipt flagged is_test,
    then goes through exactly the same split logic as a real salary."""
    assert ctx.payments is not None
    payin = ctx.db.one("select * from admin_payins where reference=%s", (payment.reference,))
    if not payin:
        return
    if payment.status == "failed":
        ctx.db.execute(
            "update admin_payins set status='failed', provider_status=%s, failure_reason=%s where id=%s and status='initiated'",
            (payment.provider_status, payment.failure_reason, payin["id"]),
        )
        return
    if payment.status != "success":
        ctx.db.execute("update admin_payins set provider_status=%s where id=%s", (payment.provider_status, payin["id"]))
        return
    res = ingest_salary_credit(
        ctx,
        SalaryCredit(
            provider=ctx.payments.name,
            provider_reference=payment.reference,
            amount=payment.amount_paid or payment.amount,
            fee=payment.fee,
            currency=payment.currency,
            sender={"accountName": "PaySplit admin test pay-in"},
            received_at=payment.paid_at or ctx.now(),
            source="admin_test_payin",
            is_test=True,
            user_id=payin["user_id"],
        ),
    )
    if res.unmatched or not res.receipt_id:
        return
    ctx.db.execute(
        "update admin_payins set status='confirmed', provider_status=%s, salary_receipt_id=%s, confirmed_at=%s where id=%s and salary_receipt_id is null",
        (payment.provider_status, res.receipt_id, ctx.now(), payin["id"]),
    )
    if res.created:
        split_and_dispatch(ctx, res.receipt_id, "admin_test", payin["admin_id"])
