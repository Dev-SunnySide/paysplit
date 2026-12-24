"""
HePaid adapter (https://hepaid-docs.tobee.dev). Amounts are integer minor units on both sides.
Every write sends an Idempotency-Key equal to our own stable reference, so a retried request can
never create a second payout.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import time
import uuid
from collections.abc import Callable
from datetime import datetime
from typing import Any
from urllib.parse import quote, urlencode

import httpx

from app.providers.errors import ProviderError, request_json
from app.providers.payments.types import (
    BankAccount,
    CollectionAccountResult,
    ProviderPayment,
    ProviderTransfer,
    WebhookEvent,
)

SIGNATURE_TOLERANCE_SECONDS = 300


def _parse_dt(value: str | None) -> datetime | None:
    if not value:
        return None
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def map_virtual_account(va: dict[str, Any]) -> CollectionAccountResult:
    raw = va.get("status")
    status = "active" if raw == "Active" else "pending" if raw == "Pending" else "failed"
    accounts = [
        BankAccount(a.get("bankCode", ""), a.get("bankName", ""), a.get("accountNumber", ""), a.get("accountName", ""))
        for a in va.get("accounts") or []
    ]
    reason = va.get("failureReason") or (f"Provider status {raw}" if status == "failed" else None)
    return CollectionAccountResult(va.get("reference", ""), status, accounts, reason)  # type: ignore[arg-type]


def map_transaction(t: dict[str, Any], collection_ref: str | None) -> ProviderPayment:
    raw = t.get("status", "")
    # Only an explicit success credits money; anything unrecognised stays pending until verified.
    status = "success" if raw == "Succeeded" else "failed" if raw in ("Failed", "Abandoned", "Expired") else "pending"
    amount = int(t.get("amount") or 0)
    return ProviderPayment(
        reference=t.get("reference", ""),
        status=status,  # type: ignore[arg-type]
        provider_status=raw,
        amount=amount,
        amount_paid=int(t.get("amountPaid") if t.get("amountPaid") is not None else amount),
        fee=int(t.get("fee") or 0),
        currency=t.get("currency", "NGN"),
        paid_at=_parse_dt(t.get("paidAt")),
        metadata={str(k): str(v) for k, v in (t.get("metadata") or {}).items()},
        sender=t.get("sender"),
        collection_account_reference=collection_ref,
        failure_reason=t.get("failureReason"),
    )


_TRANSFER_STATUS = {"Pending": "pending", "Processing": "pending", "Succeeded": "success", "Failed": "failed", "Reversed": "reversed"}


def map_transfer(t: dict[str, Any]) -> ProviderTransfer:
    raw = t.get("status", "")
    return ProviderTransfer(
        reference=t.get("reference", ""),
        status=_TRANSFER_STATUS.get(raw, "pending"),  # type: ignore[arg-type]
        provider_status=raw,
        amount=int(t.get("amount") or 0),
        fee=int(t.get("fee") or 0),
        currency=t.get("currency", "NGN"),
        failure_reason=t.get("failureReason"),
    )


class HePaidProvider:
    name = "hepaid"
    min_transfer_amount = 100

    def __init__(self, *, base_url: str, secret_key: str, webhook_secret: str | None, now: Callable[[], datetime] | None = None):
        self.base_url = base_url.rstrip("/")
        self.secret_key = secret_key
        self.webhook_secret = webhook_secret
        self._now = now
        self._client = httpx.Client(timeout=httpx.Timeout(20.0, connect=10.0))

    def _call(self, method: str, path: str, *, body: Any = None, idempotency_key: str | None = None) -> Any:
        headers = {"Authorization": f"Bearer {self.secret_key}", "Accept": "application/json"}
        if method != "GET":
            headers["Idempotency-Key"] = idempotency_key or str(uuid.uuid4())
        status, env = request_json(self._client, self.name, method, f"{self.base_url}{path}", headers=headers, json=body)
        if 200 <= status < 300 and env.get("success"):
            return env.get("data")
        error = env.get("error") or {}
        code = error.get("code") or f"http_{status}"
        message = error.get("message") or f"HePaid responded {status}"
        if status == 404:
            raise ProviderError(self.name, "not_found", code, message, status)
        # 409 idempotency_in_progress means the first attempt is still running: outcome unknown.
        transient = status >= 500 or status == 429 or code == "idempotency_in_progress"
        raise ProviderError(self.name, "transient" if transient else "definitive", code, message, status)

    # -- collection (virtual) accounts
    def create_collection_account(self, *, reference, customer, account_name, currency, identity) -> CollectionAccountResult:
        va = self._call(
            "POST",
            "/virtual-accounts",
            idempotency_key=f"va:{reference}",
            body={
                "reference": reference,
                "customer": {"email": customer["email"], "name": customer["name"], "externalId": customer["externalId"]},
                "accountName": account_name[:100],
                "currency": currency,
                "identity": {"type": "Bvn" if identity["type"] == "BVN" else "Nin", "number": identity["number"]},
                "metadata": {"userId": customer["externalId"]},
            },
        )
        return map_virtual_account(va)

    def get_collection_account(self, reference: str) -> CollectionAccountResult:
        return map_virtual_account(self._call("GET", f"/virtual-accounts/{quote(reference, safe='')}"))

    def list_collection_credits(self, reference: str, page: int, page_size: int) -> tuple[list[ProviderPayment], int]:
        data = self._call("GET", f"/virtual-accounts/{quote(reference, safe='')}/transactions?page={page}&pageSize={page_size}")
        return [map_transaction(t, reference) for t in data.get("items", [])], int(data.get("totalCount", 0))

    # -- pay-ins (checkout)
    def create_checkout_payment(self, *, reference, amount, currency, customer, description, callback_url, metadata):
        body: dict[str, Any] = {
            "reference": reference,
            "amount": amount,
            "currency": currency,
            "customer": {"email": customer["email"], "name": customer["name"][:200]},
            "description": description[:500],
            "metadata": metadata,
        }
        if callback_url:
            body["callbackUrl"] = callback_url
        tx = self._call("POST", "/transactions", idempotency_key=f"checkout:{reference}", body=body)
        return tx.get("checkoutUrl"), map_transaction(tx, None)

    def verify_payment(self, reference: str) -> ProviderPayment:
        # HePaid asks for a fresh Idempotency-Key on every verify call.
        return map_transaction(self._call("POST", f"/transactions/{quote(reference, safe='')}/verify", idempotency_key=str(uuid.uuid4())), None)

    # -- banks & transfers
    def list_banks(self, currency: str) -> list[dict[str, str]]:
        return [{"code": b["code"], "name": b["name"]} for b in self._call("GET", f"/banks?currency={quote(currency)}")]

    def resolve_account(self, *, currency: str, bank_code: str, account_number: str) -> BankAccount:
        q = urlencode({"currency": currency, "bankCode": bank_code, "accountNumber": account_number})
        r = self._call("GET", f"/banks/resolve?{q}")
        return BankAccount(r["bankCode"], r.get("bankName") or "", r["accountNumber"], r["accountName"])

    def transfer(self, *, reference, amount, currency, narration, recipient: BankAccount, metadata) -> ProviderTransfer:
        rec = {"bankCode": recipient.bank_code, "accountNumber": recipient.account_number, "accountName": recipient.account_name}
        if recipient.bank_name:
            rec["bankName"] = recipient.bank_name[:100]
        t = self._call(
            "POST",
            "/transfers",
            idempotency_key=reference,
            body={"reference": reference, "narration": narration[:100], "amount": amount, "currency": currency, "recipient": rec, "metadata": metadata},
        )
        return map_transfer(t)

    def get_transfer(self, reference: str) -> ProviderTransfer:
        return map_transfer(self._call("GET", f"/transfers/{quote(reference, safe='')}"))

    def get_balances(self) -> list[dict[str, Any]]:
        return self._call("GET", "/balances")

    # -- webhooks
    def verify_webhook(self, raw_body: bytes, headers: dict[str, str]) -> bool:
        """HePaid-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, f"{t}.{raw_body}")>."""
        secret = self.webhook_secret
        value = headers.get("hepaid-signature")
        if not secret or not value:
            return False
        parts = dict(kv.strip().split("=", 1) for kv in value.split(",") if "=" in kv)
        try:
            t = int(parts.get("t", ""))
        except ValueError:
            return False
        v1 = parts.get("v1", "")
        if not v1 or any(c not in "0123456789abcdefABCDEF" for c in v1):
            return False
        now = self._now().timestamp() if self._now else time.time()
        if abs(now - t) > SIGNATURE_TOLERANCE_SECONDS:
            return False
        expected = hmac.new(secret.encode(), f"{t}.".encode() + raw_body, hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected, v1.lower())

    def parse_webhook(self, raw_body: bytes) -> WebhookEvent:
        evt = json.loads(raw_body)
        event_id, kind = str(evt.get("id")), str(evt.get("type"))
        data = evt.get("data") or {}
        if kind == "virtual_account.credited":
            return WebhookEvent("collection_credited", event_id, kind, payment=map_transaction(data["transaction"], data["virtualAccount"]["reference"]))
        if kind in ("payment.succeeded", "payment.failed"):
            return WebhookEvent("payment_updated", event_id, kind, payment=map_transaction(data, None))
        if kind in ("transfer.succeeded", "transfer.failed", "transfer.reversed"):
            return WebhookEvent("transfer_updated", event_id, kind, transfer=map_transfer(data))
        return WebhookEvent("ignored", event_id, kind)
