"""
Pulls credits from the provider's record of truth for each active collection account and imports any
we never heard about (a lost webhook, say). Import is idempotent (unique provider reference), so
overlapping with webhooks is safe. Missed credits are also recorded as reconciliation issues so
operators can see the webhook gap.
"""

from __future__ import annotations

from datetime import timedelta

from app.context import AppContext
from app.db import jsonb
from app.services.payment_events import split_and_dispatch
from app.services.salary import SalaryCredit, ingest_salary_credit


def reconcile_collection_credits(ctx: AppContext, force: bool = False) -> int:
    payments = ctx.payments
    if not payments:
        return 0
    if force:
        accounts = ctx.db.all("select * from collection_accounts where status='active' limit 500")
    else:
        stale = ctx.now() - timedelta(hours=1)
        accounts = ctx.db.all(
            "select * from collection_accounts where status='active' and (last_reconciled_at is null or last_reconciled_at < %s) limit 25", (stale,)
        )

    imported = 0
    for acct in accounts:
        try:
            for page in range(1, 5):
                items, total = payments.list_collection_credits(acct["provider_reference"], page, 50)
                for p in items:
                    if p.status != "success":
                        continue
                    res = ingest_salary_credit(
                        ctx,
                        SalaryCredit(
                            provider=payments.name,
                            provider_reference=p.reference,
                            amount=p.amount_paid or p.amount,
                            fee=p.fee,
                            currency=p.currency,
                            sender=p.sender,
                            received_at=p.paid_at or ctx.now(),
                            source="virtual_account",
                            is_test=False,
                            collection_account_reference=acct["provider_reference"],
                        ),
                    )
                    if res.created and res.receipt_id:
                        imported += 1
                        ctx.db.execute(
                            """insert into reconciliation_issues (kind, subject_type, subject_id, details)
                               values ('missed_webhook_credit','salary_receipt',%s,%s) on conflict do nothing""",
                            (res.receipt_id, jsonb({"providerReference": p.reference})),
                        )
                        split_and_dispatch(ctx, res.receipt_id, "automatic")
                if page * 50 >= total:
                    break
            ctx.db.execute("update collection_accounts set last_reconciled_at=%s where id=%s", (ctx.now(), acct["id"]))
        except Exception as err:
            ctx.log.warning("collection reconciliation failed account=%s err=%s", acct["id"], err)
    return imported
