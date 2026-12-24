from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any

from app.context import AppContext
from app.dates import pay_cycle_of
from app.db import jsonb
from app.money import format_money
from app.references import new_reference
from app.services.audit import Actor, audit
from app.services.ledger import Posting, get_system_account, get_user_account, lock_user, post_entry
from app.services.notifications import notify


@dataclass
class SalaryCredit:
    provider: str
    provider_reference: str
    amount: int
    fee: int
    currency: str
    sender: dict[str, Any] | None
    received_at: datetime
    source: str  # virtual_account | admin_test_payin
    is_test: bool
    collection_account_reference: str | None = None  # virtual-account credits
    user_id: str | None = None  # admin test pay-ins


@dataclass
class IngestResult:
    receipt_id: str | None
    user_id: str | None
    created: bool
    unmatched: bool = False


def ingest_salary_credit(ctx: AppContext, credit: SalaryCredit) -> IngestResult:
    """Records a CONFIRMED incoming salary exactly once (unique on provider + reference), posts it to
    the ledger and creates the user-facing transaction. Duplicate provider events are no-ops."""
    if not isinstance(credit.amount, int) or credit.amount <= 0:
        raise ValueError("invalid salary amount")

    with ctx.db.tx() as tx:
        user_id = credit.user_id
        collection_account_id = None
        if credit.collection_account_reference:
            acct = tx.one(
                "select id, user_id from collection_accounts where provider=%s and provider_reference=%s",
                (credit.provider, credit.collection_account_reference),
            )
            if not acct:
                return IngestResult(None, None, False, unmatched=True)
            user_id, collection_account_id = acct["user_id"], acct["id"]
        if not user_id:
            return IngestResult(None, None, False, unmatched=True)

        lock_user(tx, user_id)
        existing = tx.scalar("select id from salary_receipts where provider=%s and provider_reference=%s", (credit.provider, credit.provider_reference))
        if existing:
            return IngestResult(existing, user_id, False)
        user = tx.one("select * from users where id=%s", (user_id,))
        if not user:
            return IngestResult(None, None, False, unmatched=True)

        fee = min(max(credit.fee, 0), credit.amount)
        tx_ref = new_reference("SAL", ctx.now())
        receipt_id = tx.scalar(
            """insert into salary_receipts (user_id, collection_account_id, provider, provider_reference, amount, fee, currency,
                   sender, is_test, source, pay_cycle, received_at)
               values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) returning id""",
            (
                user_id, collection_account_id, credit.provider, credit.provider_reference, credit.amount, fee, credit.currency,
                jsonb(credit.sender) if credit.sender is not None else None, credit.is_test, credit.source,
                pay_cycle_of(user["timezone"], credit.received_at), credit.received_at,
            ),
        )
        # The user is credited the full salary. A collection fee is absorbed by PaySplit as an expense,
        # so the user's numbers always match what their employer sent.
        post_entry(
            tx,
            reference=f"salary:{receipt_id}",
            kind="salary_receipt",
            description=f"Salary received ({credit.provider} {credit.provider_reference})",
            currency=credit.currency,
            postings=[
                Posting(get_system_account(tx, "provider_cash", credit.currency), "debit", credit.amount - fee),
                Posting(get_system_account(tx, "fee_expense", credit.currency), "debit", fee),
                Posting(get_user_account(tx, user_id, "salary", credit.currency), "credit", credit.amount),
            ],
            metadata={"receiptId": receipt_id, "isTest": credit.is_test},
        )
        sender_name = (credit.sender or {}).get("accountName")
        txn_id = tx.scalar(
            """insert into transactions (user_id, reference, type, status, amount, currency, description, source_label,
                   destination_label, category, salary_receipt_id, provider_reference, is_test, completed_at)
               values (%s,%s,'salary_credit','success',%s,%s,%s,%s,'Salary account','salary',%s,%s,%s,%s) returning id""",
            (
                user_id, tx_ref, credit.amount, credit.currency,
                "Test salary pay-in" if credit.is_test else "Salary received",
                sender_name if isinstance(sender_name, str) and sender_name else ("Admin test pay-in" if credit.is_test else "Employer"),
                receipt_id, credit.provider_reference, credit.is_test, credit.received_at,
            ),
        )
        tx.execute("update salary_receipts set transaction_id=%s where id=%s", (txn_id, receipt_id))
        amount = format_money(credit.amount, credit.currency)
        notify(
            tx,
            user_id=user_id,
            type="salary_received",
            title="Salary received",
            body=f"{amount} arrived in your salary account.",
            data={"receiptId": receipt_id, "transactionId": txn_id},
            dedupe_key=f"salary_received:{receipt_id}",
            email={
                "category": "salary_received",
                "subject": f"Salary received: {amount}",
                "text": f"We received {amount} in your PaySplit salary account (reference {tx_ref}).\n\nYour active split rules will now run.",
            },
        )
        audit(tx, Actor("provider", credit.provider), "salary.received", ("salary_receipt", receipt_id), {"amount": credit.amount, "isTest": credit.is_test})
        return IngestResult(receipt_id, user_id, True)
