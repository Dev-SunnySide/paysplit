from __future__ import annotations

from dataclasses import replace

from app.services.admins import upsert_admin
from app.services.ledger import trial_balance
from tests.conftest import N, Env

STATE: dict = {}


class TestAdminApi:
    def test_separate_credentials(self, env: Env):
        upsert_admin(env.ctx.db, email="ops@example.com", password="AdminPassw0rd", first_name="Ops", last_name="Admin")
        user = env.register()
        env.verify_kyc(user["api"])
        STATE.clear()
        STATE["user"] = user
        # Customer tokens cannot reach admin routes.
        assert user["api"].get("/v1/admin/overview").status_code == 401
        assert env.api().post("/v1/admin/auth/login", {"email": "ops@example.com", "password": "wrong-Passw0rd"}).status_code == 401
        res = env.api().post("/v1/admin/auth/login", {"email": "ops@example.com", "password": "AdminPassw0rd"})
        assert res.status_code == 200, res.text
        STATE["admin"] = admin = env.api(res.json()["tokens"]["accessToken"])
        # ...and admin tokens cannot act as a customer.
        assert admin.get("/v1/me").status_code == 401

    def test_users_and_overview(self, env: Env):
        admin, user = STATE["admin"], STATE["user"]
        assert admin.get("/v1/admin/overview").status_code == 200
        users = admin.get("/v1/admin/users").json()
        assert any(u["id"] == user["user_id"] and u["payinEligible"] for u in users["items"])
        detail = admin.get(f"/v1/admin/users/{user['user_id']}")
        assert detail.status_code == 200, detail.text
        # Identity numbers are never exposed, not even to admins.
        assert "22222222222" not in detail.text

    def test_test_payin_confirmed_then_split_like_real_salary(self, env: Env):
        admin, api = STATE["admin"], STATE["user"]["api"]
        w = api.post("/v1/wallets", {"name": "Rent", "category": "rent"})
        r = api.post("/v1/split-rules", {"name": "Rent", "destinationType": "wallet", "destinationId": w.json()["id"], "priority": 1, "method": "percentage", "percentageBps": 2500})
        assert api.post(f"/v1/split-rules/{r.json()['id']}/activate", {"confirm": True}).status_code == 200

        review = admin.get(f"/v1/admin/payins/review/{STATE['user']['user_id']}").json()
        assert review["eligible"] is True
        assert len(review["activeRules"]) == 1

        created = admin.post("/v1/admin/payins", {"userId": STATE["user"]["user_id"], "amount": 400_000 * N})
        assert created.status_code == 201, created.text
        payin = created.json()
        assert payin["checkoutUrl"].startswith("https://")

        # Not paid yet: verify leaves it pending and moves no money.
        early = admin.post(f"/v1/admin/payins/{payin['id']}/verify")
        assert early.status_code == 200, early.text
        assert early.json()["status"] == "initiated"
        assert api.get("/v1/splits").json()["total"] == 0

        # The payer completes checkout at HePaid; the payment.succeeded webhook confirms it.
        p = env.hepaid.payments[payin["reference"]]
        env.hepaid.payments[p.reference] = replace(p, status="success", provider_status="Succeeded", amount_paid=p.amount, paid_at=env.clock.now())
        hook = env.post_webhook(
            {
                "id": "evt_payin_1",
                "type": "payment.succeeded",
                "data": {"reference": p.reference, "status": "Succeeded", "amount": p.amount, "amountPaid": p.amount, "fee": 0, "currency": "NGN",
                         "paidAt": env.clock.now().isoformat(), "metadata": p.metadata},
            }
        )
        assert hook.status_code == 200, hook.text
        # A verify after the webhook is a no-op.
        assert admin.post(f"/v1/admin/payins/{payin['id']}/verify").json()["status"] == "confirmed"

        splits = api.get("/v1/splits").json()
        assert splits["total"] == 1
        assert splits["items"][0]["trigger"] == "admin_test"
        assert splits["items"][0]["status"] == "successful"
        assert api.get(f"/v1/wallets/{w.json()['id']}").json()["balance"] == 100_000 * N
        salary = api.get("/v1/transactions?type=salary_credit").json()["items"][0]
        assert salary["isTest"] is True
        assert admin.get("/v1/admin/salary-transactions?isTest=true").json()["total"] == 1
        assert admin.get(f"/v1/admin/payins/{payin['id']}").json()["execution"]["status"] == "successful"
        assert trial_balance(env.ctx.db)["balanced"]

    def test_audit_log(self, env: Env):
        logs = STATE["admin"].get("/v1/admin/audit-logs?pageSize=100").json()
        actions = [l["action"] for l in logs["items"]]
        assert "user.registered" in actions
        assert any(a.startswith("admin.") for a in actions)

    def test_reconciliation_on_demand(self, env: Env):
        res = STATE["admin"].post("/v1/admin/reconciliation/run")
        assert res.status_code == 200, res.text
        report = STATE["admin"].get("/v1/admin/reconciliation").json()
        assert report["ledger"]["balanced"] is True
        assert report["provider"]["reachable"] is True
