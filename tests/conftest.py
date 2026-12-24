"""
Test harness. Tests run the real HTTP stack (FastAPI TestClient) against a real Postgres database
(TEST_DATABASE_URL, default the local dev cluster). Network providers are replaced with in-memory
fakes, but the HePaid webhook signature check and payload parsing are the REAL adapter code.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import uuid
from collections.abc import Iterator
from dataclasses import replace
from datetime import datetime, timedelta
from typing import Any

import psycopg
import pytest
from fastapi.testclient import TestClient

from app.api.routes.kyc import bank_cache
from app.config import load_settings
from app.context import AppContext
from app.dates import utcnow
from app.db import Database, run_migrations
from app.main import create_app
from app.providers.email import MemoryEmailSender
from app.providers.errors import ProviderError
from app.providers.kyc.router import VerificationRouter
from app.providers.kyc.types import IdentityResult, LivenessResult
from app.providers.payments.hepaid import HePaidProvider
from app.providers.payments.types import BankAccount, CollectionAccountResult, ProviderPayment, ProviderTransfer
from app.security import FieldCipher

TEST_DATABASE_URL = os.environ.get("TEST_DATABASE_URL", "postgresql://postgres@127.0.0.1:54329/paysplit_test")
WEBHOOK_SECRET = "whsec_test_0123456789abcdef"
TEST_BVN = "22222222222"
PASSWORD = "Str0ngPassw0rd"
N = 100  # kobo per naira


class Clock:
    """Real time plus an offset tests can move forward. The database stamps rows with its own now(),
    so the app clock keeps ticking with it rather than being frozen."""

    def __init__(self) -> None:
        self.offset = timedelta(0)

    def now(self) -> datetime:
        return utcnow() + self.offset

    def advance(self, delta: timedelta) -> None:
        self.offset += delta


class FakeHePaid(HePaidProvider):
    def __init__(self, now):
        super().__init__(base_url="http://hepaid.invalid", secret_key="hp_test_sk_fake", webhook_secret=WEBHOOK_SECRET, now=now)
        self.virtual_accounts: dict[str, CollectionAccountResult] = {}
        self.credits: dict[str, list[ProviderPayment]] = {}
        self.payments: dict[str, ProviderPayment] = {}
        self.transfers: dict[str, ProviderTransfer] = {}
        self.transfer_calls: list[dict[str, Any]] = []
        self.transfer_mode = "accept"  # accept | transient | reject
        self.lose_next_transfer_response = False  # "the request reached HePaid but the response was lost"

    def create_collection_account(self, *, reference, customer, account_name, currency, identity):
        if reference in self.virtual_accounts:
            return self.virtual_accounts[reference]
        acct = CollectionAccountResult(
            reference, "active", [BankAccount("035", "Wema Bank", str(8_000_000_000 + len(self.virtual_accounts)), account_name)], None
        )
        self.virtual_accounts[reference] = acct
        return acct

    def get_collection_account(self, reference):
        if reference not in self.virtual_accounts:
            raise ProviderError("hepaid", "not_found", "not_found", "not found", 404)
        return self.virtual_accounts[reference]

    def list_collection_credits(self, reference, page, page_size):
        items = self.credits.get(reference, [])
        return items[(page - 1) * page_size : page * page_size], len(items)

    def create_checkout_payment(self, *, reference, amount, currency, customer, description, callback_url, metadata):
        p = ProviderPayment(reference, "pending", "Pending", amount, 0, 0, currency, None, dict(metadata))
        self.payments[reference] = p
        return f"https://checkout.test/{reference}", p

    def verify_payment(self, reference):
        if reference not in self.payments:
            raise ProviderError("hepaid", "not_found", "not_found", "not found", 404)
        return self.payments[reference]

    def list_banks(self, currency):
        return [{"code": "058", "name": "Guaranty Trust Bank"}, {"code": "044", "name": "Access Bank"}]

    def resolve_account(self, *, currency, bank_code, account_number):
        if account_number == "0000000000":
            raise ProviderError("hepaid", "definitive", "account_not_found", "Account not found", 400)
        return BankAccount(bank_code, "Guaranty Trust Bank", account_number, f"ACCOUNT {account_number[-4:]}")

    def transfer(self, *, reference, amount, currency, narration, recipient, metadata):
        if self.transfer_mode == "transient":
            raise ProviderError("hepaid", "transient", "http_503", "unavailable", 503)
        if self.transfer_mode == "reject":
            raise ProviderError("hepaid", "definitive", "insufficient_balance", "Insufficient balance", 400)
        if reference in self.transfers:  # idempotent on reference, like the real Idempotency-Key
            return self.transfers[reference]
        self.transfer_calls.append({"reference": reference, "amount": amount, "recipient": recipient})
        t = ProviderTransfer(reference, "pending", "Pending", amount, 0, currency, None)
        self.transfers[reference] = t
        if self.lose_next_transfer_response:
            self.lose_next_transfer_response = False
            raise ProviderError("hepaid", "transient", "network", "socket hang up", 0)
        return t

    def get_transfer(self, reference):
        if reference not in self.transfers:
            raise ProviderError("hepaid", "not_found", "not_found", "Transfer not found", 404)
        return self.transfers[reference]

    def get_balances(self):
        return [{"currency": "NGN", "available": 10_000_000_000, "inTransit": 0}]

    def settle(self, reference: str, status: str, fee: int = 0) -> ProviderTransfer:
        """Sets a transfer's final state at the "provider"."""
        mapped = {"Succeeded": "success", "Failed": "failed", "Reversed": "reversed"}[status]
        t = replace(self.transfers[reference], status=mapped, provider_status=status, fee=fee, failure_reason=None if status == "Succeeded" else "Declined by bank")
        self.transfers[reference] = t
        return t


class FakeDojah:
    name = "fake-dojah"
    countries = ["NG"]
    supported_id_types = ["BVN", "NIN"]
    requires_liveness = True

    def __init__(self) -> None:
        self.liveness_passes = True

    def verify_identity(self, *, id_type, id_number, first_name, last_name):
        if id_number != TEST_BVN:
            return IdentityResult("not_found", "No record found for this number")
        if first_name.lower() != "john":
            return IdentityResult("mismatch", "Name does not match the identity record")
        return IdentityResult("passed", matched_name="JOHN MUSA", photo_available=True)

    def verify_liveness(self, *, id_type, id_number, selfie_base64):
        if self.liveness_passes:
            return LivenessResult("passed", liveness_score=0.98, face_match_score=96)
        return LivenessResult("failed", "No live face detected", retryable=True, liveness_score=0.1)


class Response:
    def __init__(self, r) -> None:
        self.raw = r
        self.status_code = r.status_code
        self.headers = r.headers
        self.text = r.text
        self.content = r.content

    def json(self) -> Any:
        return self.raw.json()


class Api:
    """Small API client bound to one access token. Waits for background work after every call."""

    def __init__(self, env: Env, token: str | None = None):
        self.env, self.token = env, token

    def call(self, method: str, url: str, body: Any = None, headers: dict[str, str] | None = None) -> Response:
        h = dict(headers or {})
        if self.token:
            h["Authorization"] = f"Bearer {self.token}"
        kwargs: dict[str, Any] = {"headers": h}
        if body is not None:
            kwargs["json"] = body
        r = self.env.client.request(method, url, **kwargs)
        self.env.ctx.background.drain()
        return Response(r)

    def get(self, url, headers=None):
        return self.call("GET", url, None, headers)

    def post(self, url, body=None, headers=None):
        return self.call("POST", url, {} if body is None else body, headers)

    def patch(self, url, body):
        return self.call("PATCH", url, body)

    def put(self, url, body):
        return self.call("PUT", url, body)

    def delete(self, url):
        return self.call("DELETE", url)


class Env:
    def __init__(self, ctx: AppContext, client: TestClient, hepaid: FakeHePaid, kyc: FakeDojah, email: MemoryEmailSender, clock: Clock):
        self.ctx, self.client, self.hepaid, self.kyc, self.email, self.clock = ctx, client, hepaid, kyc, email, clock

    def api(self, token: str | None = None) -> Api:
        return Api(self, token)

    # ---------------------------------------------------------------- flows

    def register(self, email: str | None = None, first_name: str = "John", last_name: str = "Musa") -> dict[str, Any]:
        email = email or f"user{secrets.randbelow(10**9)}@example.com"
        api = self.api()
        reg = api.post("/v1/auth/register", {"firstName": first_name, "lastName": last_name, "email": email, "password": PASSWORD, "confirmPassword": PASSWORD})
        assert reg.status_code == 202, reg.text
        mail = next(m for m in reversed(self.email.sent) if m.to == email)
        code = re.search(r"\b(\d{6})\b", mail.text).group(1)  # type: ignore[union-attr]
        ver = api.post("/v1/auth/verify-email", {"email": email, "code": code})
        assert ver.status_code == 200, ver.text
        body = ver.json()
        return {"email": email, "user_id": body["user"]["id"], "refresh_token": body["tokens"]["refreshToken"], "api": self.api(body["tokens"]["accessToken"])}

    def verify_kyc(self, api: Api) -> Any:
        p = api.patch("/v1/me", {"country": "NG", "phone": "08031234567", "expectedSalaryDay": 25, "timezone": "Africa/Lagos"})
        assert p.status_code == 200, p.text
        i = api.post("/v1/kyc/identity", {"idType": "BVN", "idNumber": TEST_BVN})
        assert i.status_code == 200, i.text
        live = api.post("/v1/kyc/liveness", {"selfieImage": "A" * 2000})
        assert live.status_code == 200, live.text
        return live.json()

    def login(self, email: str, password: str = PASSWORD) -> Api:
        res = self.api().post("/v1/auth/login", {"email": email, "password": password})
        assert res.status_code == 200, res.text
        return self.api(res.json()["tokens"]["accessToken"])

    def va_reference(self) -> str:
        return list(self.hepaid.virtual_accounts)[-1]

    def post_webhook(self, event: dict[str, Any], at: datetime | None = None, secret: str = WEBHOOK_SECRET) -> Response:
        body, headers = sign_webhook(event, at or self.clock.now(), secret)
        r = self.client.post("/v1/webhooks/hepaid", content=body, headers=headers)
        self.ctx.background.drain()
        return Response(r)


def sign_webhook(event: dict[str, Any], at: datetime, secret: str = WEBHOOK_SECRET) -> tuple[bytes, dict[str, str]]:
    body = json.dumps(event).encode()
    t = int(at.timestamp())
    v1 = hmac.new(secret.encode(), f"{t}.".encode() + body, hashlib.sha256).hexdigest()
    return body, {"content-type": "application/json", "hepaid-signature": f"t={t},v1={v1}"}


def credit_event(va_ref: str, amount: int, at: datetime, reference: str | None = None, fee: int = 0) -> dict[str, Any]:
    ref = reference or f"SAL-{uuid.uuid4().hex[:10]}"
    return {
        "id": f"evt_{uuid.uuid4()}",
        "type": "virtual_account.credited",
        "createdAt": at.isoformat(),
        "data": {
            "transaction": {
                "reference": ref, "status": "Succeeded", "amount": amount, "amountPaid": amount, "fee": fee, "currency": "NGN",
                "paidAt": at.isoformat(), "sender": {"accountName": "ACME LTD"},
            },
            "virtualAccount": {"id": "va_1", "reference": va_ref, "status": "Active"},
        },
    }


def transfer_event(t: ProviderTransfer, type_: str) -> dict[str, Any]:
    return {
        "id": f"evt_{uuid.uuid4()}",
        "type": type_,
        "data": {"reference": t.reference, "status": t.provider_status, "amount": t.amount, "fee": t.fee, "currency": t.currency, "failureReason": t.failure_reason},
    }


# -------------------------------------------------------------------- fixtures


@pytest.fixture(scope="session")
def migrated_db() -> str:
    try:
        run_migrations(TEST_DATABASE_URL)
    except psycopg.OperationalError as exc:  # pragma: no cover
        pytest.skip(f"test database not reachable: {exc}")
    return TEST_DATABASE_URL


def _truncate(url: str) -> None:
    with psycopg.connect(url, autocommit=True) as conn:
        tables = [r[0] for r in conn.execute("select tablename from pg_tables where schemaname='public' and tablename <> 'schema_migrations'").fetchall()]
        if tables:
            conn.execute("truncate table " + ", ".join(f'"{t}"' for t in tables) + " restart identity cascade")


def _make_env(url: str) -> Iterator[Env]:
    _truncate(url)
    bank_cache.clear()
    clock = Clock()
    settings = load_settings(
        _env_file=None,
        APP_ENV="test",
        DATABASE_URL=url,
        JWT_SECRET="test-jwt-secret-that-is-long-enough-0123456789",
        DATA_ENCRYPTION_KEY=base64.b64encode(b"\x07" * 32).decode(),
        HASH_PEPPER="test-pepper-0123456789",
        CRON_SECRET="cron-test-secret",
        HEPAID_SECRET_KEY="hp_test_sk_fake",
        HEPAID_WEBHOOK_SECRET=WEBHOOK_SECRET,
        SCHEDULER_ENABLED=False,
        RATE_LIMIT_ENABLED=False,
        SMTP_HOST=None,
    )
    hepaid, kyc, email = FakeHePaid(clock.now), FakeDojah(), MemoryEmailSender()
    db = Database(url, 5)
    ctx = AppContext(settings=settings, db=db, payments=hepaid, verification=VerificationRouter([kyc]), email=email, cipher=FieldCipher(settings.DATA_ENCRYPTION_KEY), now=clock.now)
    app = create_app(ctx)
    with TestClient(app) as client:
        yield Env(ctx, client, hepaid, kyc, email, clock)
    ctx.background.shutdown()
    db.close()


@pytest.fixture(scope="class")
def env(migrated_db: str) -> Iterator[Env]:
    yield from _make_env(migrated_db)


@pytest.fixture()
def fresh_env(migrated_db: str) -> Iterator[Env]:
    yield from _make_env(migrated_db)
