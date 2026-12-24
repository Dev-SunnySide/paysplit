"""Two-step identity verification: BVN/NIN check, then liveness + face match. Approval unlocks money features."""

from __future__ import annotations

from typing import Any

from app.context import AppContext
from app.db import jsonb
from app.errors import conflict, forbidden, too_many, unprocessable
from app.providers.kyc.types import VerificationProvider
from app.security import keyed_hash
from app.services.audit import Actor, audit
from app.services.collection_accounts import provision_collection_account
from app.services.notifications import notify

MAX_IDENTITY_ATTEMPTS = 5
MAX_LIVENESS_ATTEMPTS = 5


def kyc_view(ctx: AppContext, user: dict[str, Any], kyc: dict[str, Any] | None) -> dict[str, Any]:
    adapter = ctx.verification.for_country(user["country"]) if user["country"] else None
    kyc = kyc or {}
    status = kyc.get("status") or "not_started"
    next_step: dict[str, str] | None = None
    if not user["country"] or not user["phone"]:
        next_step = {"action": "complete_profile", "description": "Add your country and phone number: PATCH /v1/me"}
    elif not adapter:
        next_step = {"action": "region_unsupported", "description": f"Identity verification is not yet available for {user['country']}."}
    elif status == "approved":
        next_step = None
    elif status == "rejected":
        next_step = {"action": "contact_support", "description": "Verification was rejected. Contact support."}
    elif kyc.get("identity_status") != "passed":
        next_step = {"action": "submit_identity", "description": f"Submit your {' or '.join(adapter.supported_id_types)}: POST /v1/kyc/identity"}
    elif adapter.requires_liveness and kyc.get("liveness_status") != "passed":
        next_step = {"action": "submit_liveness", "description": "Take a selfie for the liveness check: POST /v1/kyc/liveness"}

    return {
        "status": status,
        "country": user["country"],
        "provider": adapter.name if adapter else None,
        "supportedIdTypes": list(adapter.supported_id_types) if adapter else [],
        "livenessRequired": adapter.requires_liveness if adapter else False,
        "idType": kyc.get("id_type"),
        "idNumberMasked": f"*******{kyc['id_number_last4']}" if kyc.get("id_number_last4") else None,
        "identityStatus": kyc.get("identity_status") or "not_started",
        "livenessStatus": kyc.get("liveness_status") or "not_started",
        "identityAttemptsRemaining": max(0, MAX_IDENTITY_ATTEMPTS - (kyc.get("identity_attempts") or 0)),
        "livenessAttemptsRemaining": max(0, MAX_LIVENESS_ATTEMPTS - (kyc.get("liveness_attempts") or 0)),
        "failureReason": kyc.get("failure_reason"),
        "approvedAt": kyc.get("approved_at"),
        "nextStep": next_step,
    }


def get_kyc(ctx: AppContext, user_id: str) -> dict[str, Any] | None:
    return ctx.db.one("select * from kyc_verifications where user_id=%s", (user_id,))


def _require_adapter(ctx: AppContext, user: dict[str, Any]) -> VerificationProvider:
    if not user["country"] or not user["phone"]:
        raise forbidden("profile_incomplete", "Add your country and phone number before verification.", {"nextStep": "PATCH /v1/me"})
    adapter = ctx.verification.for_country(user["country"])
    if not adapter:
        raise unprocessable("kyc_region_unsupported", f"Identity verification is not yet available for {user['country']}.")
    return adapter


_KYC_COLUMNS = {
    "status", "provider", "country", "id_type", "id_number_enc", "id_number_hash", "id_number_last4", "identity_attempts",
    "liveness_attempts", "identity_status", "liveness_status", "failure_reason", "provider_data", "approved_at",
}


def _set_status(ctx: AppContext, user_id: str, **patch: Any) -> dict[str, Any]:
    cols = [c for c in patch if c in _KYC_COLUMNS]
    assert len(cols) == len(patch), f"unknown kyc columns: {set(patch) - _KYC_COLUMNS}"
    values = [jsonb(patch[c]) if c == "provider_data" else patch[c] for c in cols]
    sets = ", ".join(f"{c}=%s" for c in cols)
    with ctx.db.tx() as tx:
        row = tx.one(f"update kyc_verifications set {sets}, updated_at=%s where user_id=%s returning *", (*values, ctx.now(), user_id))
        if "status" in patch:
            tx.execute("update users set kyc_status=%s, updated_at=%s where id=%s", (patch["status"], ctx.now(), user_id))
    assert row is not None
    return row


def submit_identity(ctx: AppContext, user: dict[str, Any], *, id_type: str, id_number: str, actor: Actor) -> dict[str, Any]:
    """Step 1: BVN or NIN identity check against the regional provider."""
    adapter = _require_adapter(ctx, user)
    if id_type not in adapter.supported_id_types:
        raise unprocessable("id_type_unsupported", f"Use one of: {', '.join(adapter.supported_id_types)}")
    kyc = get_kyc(ctx, user["id"])
    if kyc and kyc["status"] == "approved":
        raise conflict("kyc_already_approved", "Your identity is already verified.")
    if kyc and kyc["status"] == "rejected":
        raise forbidden("kyc_rejected", "Verification was rejected. Contact support.")
    if kyc and kyc["identity_status"] == "passed":
        raise conflict("identity_already_verified", "Identity is verified. Continue with the liveness check.")
    if kyc and kyc["identity_attempts"] >= MAX_IDENTITY_ATTEMPTS:
        raise too_many("Too many identity attempts. Contact support.")

    id_hash = keyed_hash(ctx.settings.HASH_PEPPER, f"{id_type}:{id_number}")
    if ctx.settings.KYC_ENFORCE_UNIQUE_IDENTITY:
        taken = ctx.db.scalar(
            "select id from kyc_verifications where id_number_hash=%s and identity_status='passed' and user_id <> %s", (id_hash, user["id"])
        )
        if taken:
            raise conflict("identity_in_use", "This identity number is already linked to another PaySplit account.")

    if not kyc:
        ctx.db.execute(
            "insert into kyc_verifications (user_id, country, provider, status) values (%s,%s,%s,'in_progress') on conflict do nothing",
            (user["id"], user["country"], adapter.name),
        )
        kyc = get_kyc(ctx, user["id"])
        assert kyc is not None
    attempts = kyc["identity_attempts"] + 1
    _set_status(
        ctx,
        user["id"],
        status="in_progress",
        provider=adapter.name,
        country=user["country"],
        id_type=id_type,
        id_number_enc=ctx.cipher.encrypt(id_number),
        id_number_hash=id_hash,
        id_number_last4=id_number[-4:],
        identity_attempts=attempts,
    )

    # Provider errors (outage) propagate as 503 and leave the attempt counted but the status unchanged.
    result = adapter.verify_identity(id_type=id_type, id_number=id_number, first_name=user["first_name"], last_name=user["last_name"])  # type: ignore[arg-type]
    if result.outcome == "passed":
        patch: dict[str, Any] = {
            "identity_status": "passed",
            "failure_reason": None,
            "provider_data": {"identity": result.raw},
            "status": "in_progress" if adapter.requires_liveness else "approved",
        }
        if not adapter.requires_liveness:
            patch["approved_at"] = ctx.now()
        row = _set_status(ctx, user["id"], **patch)
        if not adapter.requires_liveness:
            _on_approved(ctx, user["id"])
    else:
        exhausted = attempts >= MAX_IDENTITY_ATTEMPTS
        row = _set_status(ctx, user["id"], identity_status="failed", failure_reason=result.reason, status="rejected" if exhausted else "action_required")
        if exhausted:
            _on_rejected(ctx, user["id"], result.reason or "Identity could not be verified")
    audit(ctx.db, actor, "kyc.identity_submitted", ("user", user["id"]), {"idType": id_type, "outcome": result.outcome, "provider": adapter.name})
    fresh = ctx.db.one("select * from users where id=%s", (user["id"],))
    return kyc_view(ctx, fresh or user, row)


def submit_liveness(ctx: AppContext, user: dict[str, Any], *, selfie_image: str, actor: Actor) -> dict[str, Any]:
    """Step 2: liveness + selfie-to-ID face match. Approval unlocks financial features and provisions the salary account."""
    adapter = _require_adapter(ctx, user)
    kyc = get_kyc(ctx, user["id"])
    if kyc and kyc["status"] == "approved":
        raise conflict("kyc_already_approved", "Your identity is already verified.")
    if kyc and kyc["status"] == "rejected":
        raise forbidden("kyc_rejected", "Verification was rejected. Contact support.")
    if not kyc or kyc["identity_status"] != "passed" or not kyc["id_number_enc"] or not kyc["id_type"]:
        raise forbidden("identity_required", "Verify your BVN or NIN first.", {"nextStep": "POST /v1/kyc/identity"})
    if kyc["liveness_attempts"] >= MAX_LIVENESS_ATTEMPTS:
        raise too_many("Too many liveness attempts. Contact support.")
    attempts = kyc["liveness_attempts"] + 1
    _set_status(ctx, user["id"], liveness_attempts=attempts)

    result = adapter.verify_liveness(id_type=kyc["id_type"], id_number=ctx.cipher.decrypt(kyc["id_number_enc"]), selfie_base64=selfie_image)
    if result.outcome == "passed":
        row = _set_status(
            ctx,
            user["id"],
            liveness_status="passed",
            status="approved",
            approved_at=ctx.now(),
            failure_reason=None,
            provider_data={**(kyc["provider_data"] or {}), "liveness": {"livenessScore": result.liveness_score, "faceMatchScore": result.face_match_score}},
        )
        _on_approved(ctx, user["id"])
    else:
        exhausted = attempts >= MAX_LIVENESS_ATTEMPTS or not result.retryable
        row = _set_status(ctx, user["id"], liveness_status="failed", failure_reason=result.reason, status="rejected" if exhausted else "action_required")
        if exhausted:
            _on_rejected(ctx, user["id"], result.reason or "Liveness check failed")
    audit(ctx.db, actor, "kyc.liveness_submitted", ("user", user["id"]), {"outcome": result.outcome, "provider": adapter.name})
    fresh = ctx.db.one("select * from users where id=%s", (user["id"],))
    return kyc_view(ctx, fresh or user, row)


def _on_approved(ctx: AppContext, user_id: str) -> None:
    notify(
        ctx.db,
        user_id=user_id,
        type="verification",
        title="Identity verified",
        body="Your identity is verified. Financial features are now unlocked and your salary account is being set up.",
        dedupe_key=f"kyc_approved:{user_id}",
        email={
            "subject": "Your identity has been verified",
            "text": "Your identity verification was approved. Your dedicated salary account is being created; "
            "we will email its details as soon as it is ready.",
        },
    )
    # Provision outside the request path; the scheduler retries if this attempt fails.
    ctx.background.run("provision-collection-account", lambda: provision_collection_account(ctx, user_id))


def _on_rejected(ctx: AppContext, user_id: str, reason: str) -> None:
    notify(
        ctx.db,
        user_id=user_id,
        type="verification",
        title="Verification unsuccessful",
        body=f"We could not verify your identity: {reason}",
        dedupe_key=f"kyc_rejected:{user_id}",
        email={
            "subject": "We could not verify your identity",
            "text": f"Your identity verification was not successful.\n\nReason: {reason}\n\nFinancial features stay locked. Please contact support for help.",
        },
    )
