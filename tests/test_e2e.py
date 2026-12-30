"""End-to-end flows over HTTP. Tests in a class share one environment and run in order."""

from __future__ import annotations

import re
from dataclasses import replace
from datetime import timedelta

from app.services.ledger import trial_balance
from app.services.scheduler import run_scheduler_tick
from app.providers.payments.types import ProviderPayment
from tests.conftest import N, Env, credit_event, sign_webhook, transfer_event

STATE: dict = {}


class TestSalarySplitEndToEnd:
    def test_rejects_unauthenticated_and_unverified_money_actions(self, env: Env):
        user = env.register()
        STATE.clear()
        STATE["user"] = user
        api = user["api"]
        assert env.api().get("/v1/wallets").status_code == 401
        assert api.get("/v1/salary-account").json()["status"] == "not_provisioned"
        w = api.post("/v1/wallets", {"name": "Draft wallet", "category": "savings"})
        assert w.status_code == 201, w.text
        r = api.post("/v1/split-rules", {"name": "Draft", "destinationType": "wallet", "destinationId": w.json()["id"], "priority": 9, "method": "fixed", "fixedAmount": 1000})
        assert r.status_code == 201, r.text
        act = api.post(f"/v1/split-rules/{r.json()['id']}/activate", {"confirm": True})
        assert act.status_code == 403
        assert act.json()["error"]["code"] == "kyc_required"
        assert api.delete(f"/v1/split-rules/{r.json()['id']}").status_code < 300
        assert api.delete(f"/v1/wallets/{w.json()['id']}").status_code < 300

    def test_verifies_identity_and_provisions_salary_account(self, env: Env):
        user = STATE["user"]
        env.verify_kyc(user["api"])
        kyc = user["api"].get("/v1/kyc").json()
        assert kyc["status"] == "approved"
        assert "22222222222" not in (kyc["idNumberMasked"] or "")
        acct = user["api"].get("/v1/salary-account").json()
        assert acct["status"] == "active"
        assert re.fullmatch(r"\d{10}", acct["accountNumber"])
        STATE["va"] = env.va_reference()
        assert any(m.to == user["email"] and re.search("verif", m.subject, re.I) for m in env.email.sent)

    def test_sets_up_brief_example(self, env: Env):
        api = STATE["user"]["api"]

        def ben(name: str, acct: str) -> str:
            res = api.post("/v1/beneficiaries", {"name": name, "category": "family", "bankCode": "058", "accountNumber": acct})
            assert res.status_code == 201, res.text
            assert res.json()["accountNumberMasked"] == f"******{acct[-4:]}"
            return res.json()["id"]

        ids = STATE["ids"] = {"church": ben("Church", "0123450001"), "mum": ben("Mum", "0123450002"), "brother": ben("Brother", "0123450003")}
        w = api.post("/v1/wallets", {"name": "Savings", "category": "savings", "targetAmount": 1_000_000 * N})
        assert w.status_code == 201, w.text
        ids["savings"] = w.json()["id"]

        def rule(name, dtype, did, priority, **amount):
            body = {"name": name, "destinationType": dtype, "destinationId": did, "priority": priority, "method": "percentage" if "percentageBps" in amount else "fixed", **amount}
            res = api.post("/v1/split-rules", body)
            assert res.status_code == 201, res.text
            act = api.post(f"/v1/split-rules/{res.json()['id']}/activate", {"confirm": True})
            assert act.status_code == 200, act.text

        rule("Tithe", "beneficiary", ids["church"], 1, percentageBps=1000)
        rule("Mum", "beneficiary", ids["mum"], 2, fixedAmount=100_000 * N)
        rule("Brother", "beneficiary", ids["brother"], 3, fixedAmount=50_000 * N)
        rule("Save", "wallet", ids["savings"], 4, fixedAmount=200_000 * N)

        dup = api.post("/v1/split-rules", {"name": "Dup", "destinationType": "wallet", "destinationId": ids["savings"], "priority": 5, "method": "fixed", "fixedAmount": 100})
        assert dup.status_code == 409
        preview = api.post("/v1/split-rules/preview", {"salaryAmount": 600_000 * N}).json()
        assert [a["requestedAmount"] for a in preview["allocations"]] == [n * N for n in (60_000, 100_000, 50_000, 200_000)]

    def test_rejects_badly_signed_webhooks(self, env: Env):
        evt = credit_event(STATE["va"], 600_000 * N, env.clock.now())
        assert env.post_webhook(evt, secret="whsec_wrong").status_code == 401
        assert env.post_webhook(evt, at=env.clock.now() - timedelta(minutes=10)).status_code == 401
        body, _ = sign_webhook(evt, env.clock.now())
        assert env.client.post("/v1/webhooks/hepaid", content=body, headers={"content-type": "application/json"}).status_code == 401
        assert STATE["user"]["api"].get("/v1/splits").json()["total"] == 0

    def test_salary_pay_in_triggers_split_exactly_once(self, env: Env):
        api, ids = STATE["user"]["api"], STATE["ids"]
        evt = credit_event(STATE["va"], 600_000 * N, env.clock.now(), reference="SAL-DEC-1", fee=50 * N)
        res = env.post_webhook(evt)
        assert res.status_code == 200, res.text
        assert res.json()["status"] == "processed"
        # Same event redelivered, and the same credit under a new event id: both no-ops.
        assert env.post_webhook(evt).json()["status"] == "duplicate"
        env.post_webhook({**evt, "id": "evt_other"})

        splits = api.get("/v1/splits").json()
        assert splits["total"] == 1
        ex = api.get(f"/v1/splits/{splits['items'][0]['id']}").json()
        assert ex["trigger"] == "automatic"
        assert ex["status"] == "pending"
        assert [a["status"] for a in ex["allocations"]] == ["pending", "pending", "pending", "success"]
        # Three payouts went to the provider, once each.
        assert sorted(t["amount"] for t in env.hepaid.transfer_calls) == [50_000 * N, 60_000 * N, 100_000 * N]

        wallet = api.get(f"/v1/wallets/{ids['savings']}").json()
        assert wallet["balance"] == 200_000 * N
        assert wallet["targetProgressBps"] == 2000
        assert api.get("/v1/salary-account").json()["balance"] == 190_000 * N
        assert trial_balance(env.ctx.db)["balanced"]

    def test_transfer_callbacks(self, env: Env):
        """Success, failure refunds the salary account, out-of-order is harmless."""
        api = STATE["user"]["api"]

        def ref(amount: int) -> str:
            return next(t["reference"] for t in env.hepaid.transfer_calls if t["amount"] == amount)

        tithe = env.hepaid.settle(ref(60_000 * N), "Succeeded", 10 * N)
        mum = env.hepaid.settle(ref(100_000 * N), "Succeeded", 10 * N)
        brother = env.hepaid.settle(ref(50_000 * N), "Failed")
        assert env.post_webhook(transfer_event(tithe, "transfer.succeeded")).status_code == 200
        assert env.post_webhook(transfer_event(mum, "transfer.succeeded")).status_code == 200
        assert env.post_webhook(transfer_event(brother, "transfer.failed")).status_code == 200
        # A late "succeeded" for the failed one must not flip it (states never regress or cross).
        env.post_webhook(transfer_event(replace(brother, status="success", provider_status="Succeeded"), "transfer.succeeded"))

        assert api.get("/v1/splits").json()["items"][0]["status"] == "partially_completed"
        # 190k + 50k refunded from the failed transfer.
        assert api.get("/v1/salary-account").json()["balance"] == 240_000 * N
        notes = api.get("/v1/notifications").json()
        assert any(n["type"] == "transfer_failed" for n in notes["items"])
        assert trial_balance(env.ctx.db)["balanced"]

    def test_reversal_returns_money(self, env: Env):
        api = STATE["user"]["api"]
        reference = next(t["reference"] for t in env.hepaid.transfer_calls if t["amount"] == 100_000 * N)
        reversed_ = env.hepaid.settle(reference, "Reversed")
        assert env.post_webhook(transfer_event(reversed_, "transfer.reversed")).status_code == 200
        assert api.get("/v1/salary-account").json()["balance"] == 340_000 * N
        assert api.get("/v1/transactions?type=reversal").json()["total"] == 1
        assert trial_balance(env.ctx.db)["balanced"]

    def test_run_now_has_nothing_to_split(self, env: Env):
        res = STATE["user"]["api"].post("/v1/splits/run-now", {}, {"Idempotency-Key": "run-now-0001"})
        assert res.status_code == 409
        assert res.json()["error"]["code"] == "nothing_to_split"

    def test_move_to_salary_is_idempotent(self, env: Env):
        api, sid = STATE["user"]["api"], STATE["ids"]["savings"]
        h = {"Idempotency-Key": "move-key-0001"}
        a = api.post(f"/v1/wallets/{sid}/move-to-salary", {"amount": 20_000 * N}, h)
        assert a.status_code == 201, a.text
        b = api.post(f"/v1/wallets/{sid}/move-to-salary", {"amount": 20_000 * N}, h)
        assert b.status_code == 201
        assert b.json()["id"] == a.json()["id"]
        assert b.headers["idempotent-replayed"] == "true"
        assert api.get(f"/v1/wallets/{sid}").json()["balance"] == 180_000 * N
        # Same key, different request: refused.
        assert api.post(f"/v1/wallets/{sid}/move-to-salary", {"amount": 1_000 * N}, h).status_code == 422
        over = api.post(f"/v1/wallets/{sid}/move-to-salary", {"amount": 999_999 * N}, {"Idempotency-Key": "move-key-0002"})
        assert over.status_code == 422
        assert api.post(f"/v1/wallets/{sid}/move-to-salary", {"amount": 100}).status_code == 400  # header required

    def test_history_receipts_statements_dashboard(self, env: Env):
        api = STATE["user"]["api"]
        txns = api.get("/v1/transactions?pageSize=50").json()
        assert len(txns["items"]) >= 5
        success = next(t for t in txns["items"] if t["type"] == "beneficiary_transfer" and t["status"] == "success")
        receipt = api.get(f"/v1/transactions/{success['id']}/receipt")
        assert receipt.status_code == 200
        assert "application/pdf" in receipt.headers["content-type"]
        assert receipt.content.startswith(b"%PDF")
        detail = api.get(f"/v1/transactions/{success['id']}").json()
        assert detail["transfer"]["recipientAccountMasked"].startswith("******")

        today = env.clock.now().astimezone().date()
        start = today.replace(day=1)
        csv = api.get(f"/v1/statements?format=csv&from={start}&to={today}")
        assert csv.status_code == 200, csv.text
        assert csv.headers["x-statement-reconciled"] == "true"
        assert csv.text.startswith("date,reference,type")
        pdf = api.get(f"/v1/statements?format=pdf&from={start}&to={today}")
        assert pdf.status_code == 200
        assert pdf.content.startswith(b"%PDF")
        dash = api.get("/v1/dashboard")
        assert dash.status_code == 200, dash.text
        assert dash.json()["salaryReceived"] == 600_000 * N

    def test_isolates_users(self, env: Env):
        ids, api = STATE["ids"], STATE["user"]["api"]
        other = env.register(email="other@example.com")["api"]
        assert other.get(f"/v1/wallets/{ids['savings']}").status_code == 404
        assert other.get(f"/v1/beneficiaries/{ids['mum']}").status_code == 404
        split_id = api.get("/v1/splits").json()["items"][0]["id"]
        assert other.get(f"/v1/splits/{split_id}").status_code == 404
        assert other.post(f"/v1/wallets/{ids['savings']}/move-to-salary", {"amount": 100}, {"Idempotency-Key": "idor-key-0001"}).status_code >= 403
        assert other.get("/v1/transactions").json()["total"] == 0

    def test_missed_webhook_recovered_and_one_automatic_split_per_cycle(self, env: Env):
        user = STATE["user"]
        # HePaid received a credit but its webhook never reached us. It was paid now, so it falls in the
        # same pay cycle (calendar month) as the salary whatever today's date is; a fixed jump of days
        # would cross into the next month near month end and rightly get its own automatic split.
        paid_at = env.clock.now()
        env.hepaid.credits[STATE["va"]] = [
            ProviderPayment("SAL-BONUS-1", "success", "Succeeded", 100_000 * N, 100_000 * N, 0, "NGN", paid_at, {}, None, STATE["va"])
        ]
        # The scheduler re-checks an account only once its last reconciliation is over an hour old.
        env.clock.advance(timedelta(hours=2))
        api = user["api"] = env.login(user["email"])
        jobs = run_scheduler_tick(env.ctx)
        env.ctx.background.drain()
        assert jobs["creditsImported"] >= 1
        # At most one automatic split per pay cycle: the bonus waits for the user.
        assert api.get("/v1/splits").json()["total"] == 1
        preview = api.get("/v1/splits/run-now/preview").json()
        assert preview["eligible"] is True
        assert preview["unsplitSalaryCount"] == 1

        h = {"Idempotency-Key": "run-now-bonus-1"}
        run = api.post("/v1/splits/run-now", {}, h)
        assert run.status_code == 200, run.text
        assert run.json()["executions"][0]["trigger"] == "manual"
        # Replaying the same request returns the same result and moves no money.
        assert api.post("/v1/splits/run-now", {}, h).json()["executions"][0]["id"] == run.json()["executions"][0]["id"]
        assert api.post("/v1/splits/run-now", {}, {"Idempotency-Key": "run-now-bonus-2"}).status_code == 409

        # Scheduler ticks are idempotent.
        run_scheduler_tick(env.ctx)
        env.ctx.background.drain()
        assert api.get("/v1/splits").json()["total"] == 2
        assert trial_balance(env.ctx.db)["balanced"]


def _one_beneficiary_rule(env: Env, amount: int) -> tuple[dict, str]:
    user = env.register()
    env.verify_kyc(user["api"])
    api = user["api"]
    ben = api.post("/v1/beneficiaries", {"name": "Mum", "category": "family", "bankCode": "058", "accountNumber": "0123450002"})
    rule = api.post("/v1/split-rules", {"name": "Mum", "destinationType": "beneficiary", "destinationId": ben.json()["id"], "priority": 1, "method": "fixed", "fixedAmount": amount})
    assert api.post(f"/v1/split-rules/{rule.json()['id']}/activate", {"confirm": True}).status_code == 200
    return user, env.va_reference()


def test_lost_provider_response_never_pays_twice(fresh_env: Env):
    env = fresh_env
    user, va = _one_beneficiary_rule(env, 10_000 * N)
    env.hepaid.lose_next_transfer_response = True
    assert env.post_webhook(credit_event(va, 50_000 * N, env.clock.now())).status_code == 200
    assert len(env.hepaid.transfer_calls) == 1
    # Reconciliation asks HePaid before retrying, adopts its state, and never re-sends.
    for _ in range(3):
        env.clock.advance(timedelta(minutes=10))
        run_scheduler_tick(env.ctx)
        env.ctx.background.drain()
    assert len(env.hepaid.transfer_calls) == 1
    api = env.login(user["email"])
    t = env.hepaid.settle(env.hepaid.transfer_calls[0]["reference"], "Succeeded")
    env.post_webhook(transfer_event(t, "transfer.succeeded"))
    assert api.get("/v1/splits").json()["items"][0]["status"] == "successful"
    assert trial_balance(env.ctx.db)["balanced"]


def test_provider_outage_retries_with_same_reference(fresh_env: Env):
    env = fresh_env
    user, va = _one_beneficiary_rule(env, 10_000 * N)
    env.hepaid.transfer_mode = "transient"
    env.post_webhook(credit_event(va, 50_000 * N, env.clock.now()))
    assert env.hepaid.transfer_calls == []  # never reached the provider
    api = env.login(user["email"])
    assert api.get("/v1/transactions?type=beneficiary_transfer").json()["items"][0]["status"] == "retrying"
    env.hepaid.transfer_mode = "accept"
    for _ in range(4):
        env.clock.advance(timedelta(minutes=10))
        run_scheduler_tick(env.ctx)
        env.ctx.background.drain()
    assert len(env.hepaid.transfer_calls) == 1  # resent exactly once, with the original reference
    ref = env.ctx.db.scalar("select reference from transfers")
    assert env.hepaid.transfer_calls[0]["reference"] == ref
    assert trial_balance(env.ctx.db)["balanced"]


def test_definitive_rejection_refunds(fresh_env: Env):
    env = fresh_env
    user, va = _one_beneficiary_rule(env, 10_000 * N)
    env.hepaid.transfer_mode = "reject"
    env.post_webhook(credit_event(va, 50_000 * N, env.clock.now()))
    api = user["api"]
    assert api.get("/v1/salary-account").json()["balance"] == 50_000 * N
    assert api.get("/v1/splits").json()["items"][0]["status"] == "failed"
    assert trial_balance(env.ctx.db)["balanced"]


class TestAuth:
    def test_register_is_enumeration_safe(self, env: Env):
        u = env.register(email="ada@example.com")
        api = env.api()
        again = api.post("/v1/auth/register", {"firstName": "X", "lastName": "Y", "email": "ada@example.com", "password": "Str0ngPassw0rd", "confirmPassword": "Str0ngPassw0rd"})
        assert again.status_code == 202
        assert api.post("/v1/auth/login", {"email": "ada@example.com", "password": "wrongPassw0rd1"}).status_code == 401
        ok = api.post("/v1/auth/login", {"email": "ADA@example.com", "password": "Str0ngPassw0rd"})
        assert ok.status_code == 200
        assert ok.json()["user"]["id"] == u["user_id"]

    def test_unverified_email_is_blocked(self, env: Env):
        api = env.api()
        api.post("/v1/auth/register", {"firstName": "Una", "lastName": "V", "email": "unverified@example.com", "password": "Str0ngPassw0rd", "confirmPassword": "Str0ngPassw0rd"})
        res = api.post("/v1/auth/login", {"email": "unverified@example.com", "password": "Str0ngPassw0rd"})
        assert res.status_code == 403
        assert res.json()["error"]["code"] == "email_not_verified"
        bad = api.post("/v1/auth/verify-email", {"email": "unverified@example.com", "code": "000000"})
        assert bad.status_code == 400

    def test_refresh_rotation_and_reuse_detection(self, env: Env):
        u = env.register()
        api = env.api()
        r1 = api.post("/v1/auth/refresh", {"refreshToken": u["refresh_token"]})
        assert r1.status_code == 200
        # Replaying the old token revokes the whole family.
        assert api.post("/v1/auth/refresh", {"refreshToken": u["refresh_token"]}).status_code == 401
        assert api.post("/v1/auth/refresh", {"refreshToken": r1.json()["refreshToken"]}).status_code == 401

    def test_password_reset_invalidates_sessions(self, env: Env):
        u = env.register(email="reset@example.com")
        api = env.api()
        assert api.post("/v1/auth/forgot-password", {"email": "reset@example.com"}).status_code == 202
        mail = next(m for m in reversed(env.email.sent) if m.to == "reset@example.com")
        token = re.search(r"([A-Za-z0-9_-]{32,})", mail.text).group(1)  # type: ignore[union-attr]
        res = api.post("/v1/auth/reset-password", {"token": token, "newPassword": "N3wPassw0rd!x", "confirmPassword": "N3wPassw0rd!x"})
        assert res.status_code == 200, res.text
        assert u["api"].get("/v1/me").status_code == 401
        assert api.post("/v1/auth/reset-password", {"token": token, "newPassword": "N3wPassw0rd!y", "confirmPassword": "N3wPassw0rd!y"}).status_code == 400

    def test_validation_error_shape(self, env: Env):
        res = env.api().post("/v1/auth/register", {"email": "not-an-email"})
        assert res.status_code == 400
        assert res.json()["error"]["code"] == "validation_failed"
        assert env.api().get("/v1/nope").json()["error"]["code"] == "route_not_found"

    def test_openapi_and_health(self, env: Env):
        spec = env.api().get("/openapi.json").json()
        assert len(spec["paths"]) > 50
        assert "bearerAuth" in spec["components"]["securitySchemes"]
        assert env.api().get("/health").json()["status"] == "ok"
        assert env.api().get("/ready").json()["database"] == "ok"
        assert env.api().get("/health").headers["x-content-type-options"] == "nosniff"

    def test_cron_tick_requires_secret(self, env: Env):
        api = env.api()
        assert api.post("/internal/cron/tick").status_code == 401
        assert api.post("/internal/cron/tick", headers={"X-Cron-Secret": "wrong"}).status_code == 401
        res = api.post("/internal/cron/tick", headers={"X-Cron-Secret": "cron-test-secret"})
        assert res.status_code == 200
        assert res.json()["ok"] is True
