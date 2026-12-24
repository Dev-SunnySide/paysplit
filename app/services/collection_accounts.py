"""
Provisions the user's dedicated salary collection (virtual) account once KYC is approved.
Idempotent: the provider reference is derived from the user id and doubles as the idempotency key,
so repeated attempts return the same account.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from app.context import AppContext
from app.providers.errors import ProviderError
from app.services.audit import SYSTEM, audit
from app.services.notifications import notify


def collection_reference(user_id: str) -> str:
    return f"PSVA-{user_id.replace('-', '')}"


def provision_collection_account(ctx: AppContext, user_id: str) -> dict[str, Any] | None:
    payments = ctx.payments
    user = ctx.db.one("select * from users where id=%s", (user_id,))
    if not user or user["kyc_status"] != "approved":
        return None
    kyc = ctx.db.one("select * from kyc_verifications where user_id=%s", (user_id,))
    if not kyc or not kyc["id_number_enc"] or not kyc["id_type"]:
        return None

    reference = collection_reference(user["id"])
    ctx.db.execute(
        "insert into collection_accounts (user_id, provider, provider_reference, status, currency) values (%s,%s,%s,'pending',%s) on conflict do nothing",
        (user_id, payments.name if payments else "unconfigured", reference, user["currency"]),
    )
    existing = ctx.db.one("select * from collection_accounts where user_id=%s", (user_id,))
    if not existing or existing["status"] == "active" or not payments:
        return existing
    ctx.db.execute("update collection_accounts set attempts=attempts+1, updated_at=%s where id=%s", (ctx.now(), existing["id"]))

    full_name = f"{user['first_name']} {user['last_name']}"
    try:
        try:
            result = payments.create_collection_account(
                reference=reference,
                customer={"email": user["email"], "name": full_name, "externalId": user["id"]},
                account_name=full_name,
                currency=user["currency"],
                identity={"type": kyc["id_type"], "number": ctx.cipher.decrypt(kyc["id_number_enc"])},
            )
        except ProviderError as err:
            # Created on an earlier attempt whose response we lost: fetch it instead.
            if err.code != "duplicate_reference":
                raise
            result = payments.get_collection_account(reference)
    except Exception as err:
        definitive = isinstance(err, ProviderError) and err.kind == "definitive"
        reason = getattr(err, "message", None) or str(err)
        ctx.log.warning("collection account provisioning failed user=%s definitive=%s reason=%s", user_id, definitive, reason)
        return ctx.db.one(
            "update collection_accounts set status=%s, failure_reason=%s, updated_at=%s where id=%s returning *",
            ("failed" if definitive else "pending", reason[:500], ctx.now(), existing["id"]),
        )

    acct = result.accounts[0] if result.accounts else None
    status = "active" if result.status == "active" and acct else ("failed" if result.status == "failed" else "pending")
    with ctx.db.tx() as tx:
        updated = tx.one(
            """update collection_accounts set status=%s, account_number=%s, account_name=%s, bank_name=%s, bank_code=%s,
                   failure_reason=%s, updated_at=%s where id=%s returning *""",
            (
                status,
                acct.account_number if acct else None,
                acct.account_name if acct else None,
                acct.bank_name if acct else None,
                acct.bank_code if acct else None,
                result.failure_reason,
                ctx.now(),
                existing["id"],
            ),
        )
        if status == "active" and acct:
            notify(
                tx,
                user_id=user_id,
                type="account",
                title="Your salary account is ready",
                body=f"Share {acct.account_number} ({acct.bank_name}) with your employer to receive salary.",
                dedupe_key=f"collection_ready:{user_id}",
                email={
                    "subject": "Your PaySplit salary account is ready",
                    "text": f"Your dedicated salary account is ready.\n\nBank: {acct.bank_name}\nAccount number: {acct.account_number}\n"
                    f"Account name: {acct.account_name}\n\nShare these details with your employer or payroll team.",
                },
            )
            audit(tx, SYSTEM, "collection_account.provisioned", ("user", user_id))
    return updated


def retry_pending_provisioning(ctx: AppContext) -> int:
    """Scheduler: retry provisioning still pending (transient failures) or never started."""
    stale = ctx.now() - timedelta(seconds=60)
    rows = ctx.db.all(
        "select user_id from collection_accounts where status='pending' and updated_at < %s and attempts < 20 limit 20", (stale,)
    )
    # Approved users whose provisioning never started (e.g. the process died right after approval).
    missing = ctx.db.all(
        """select u.id as user_id from users u left join collection_accounts c on c.user_id = u.id
            where u.kyc_status='approved' and c.id is null limit 20"""
    )
    everyone = rows + missing
    for r in everyone:
        provision_collection_account(ctx, r["user_id"])
    return len(everyone)
