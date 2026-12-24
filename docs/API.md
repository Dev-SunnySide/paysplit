# PaySplit API: curl walkthrough

The full reference is the OpenAPI spec: Swagger UI at `/docs`, or [`openapi.json`](../openapi.json), which you can import into Postman. This page walks through the key flows in order with copy-paste curl commands.

## Conventions

- Base path `/v1`. JSON in and out.
- **Money is an integer in minor units (kobo)**: `60000000` = ₦600,000.00. Percentages are **basis points**: `1000` = 10%.
- Auth: `Authorization: Bearer <accessToken>`. Access tokens last 15 minutes; renew them with `POST /v1/auth/refresh`.
- Money-moving POSTs require an `Idempotency-Key` header (8–200 characters; a UUID is ideal). Retrying with the same key returns the original result and moves no money.
- Every error has the same shape:

  ```json
  { "error": { "code": "kyc_required", "message": "Verify your identity to do this.", "details": {} } }
  ```

  Branch on `code`, not on `message`. Common codes are `validation_failed` (400), `invalid_token` (401), `email_not_verified` and `kyc_required` (403), `not_found` (404), `nothing_to_split` and `destination_has_rule` (409), `provider_rejected` (422), `rate_limited` (429) and `provider_unavailable` (503).
- Lists are paged with `?page=1&pageSize=20` and return `{ items, page, pageSize, total }`.

```bash
BASE=http://localhost:3000        # or the deployed URL
```

## 1. Register and verify email

```bash
curl -s -X POST $BASE/v1/auth/register -H 'content-type: application/json' -d '{
  "firstName": "John", "lastName": "Musa",
  "email": "john@example.com",
  "password": "Str0ngPassw0rd", "confirmPassword": "Str0ngPassw0rd"
}'
# 202 {"message":"If this email can be registered, a verification code has been sent to it."}

curl -s -X POST $BASE/v1/auth/verify-email -H 'content-type: application/json' \
  -d '{"email":"john@example.com","code":"123456"}'
# 200 { "user": {...}, "tokens": { "accessToken": "...", "refreshToken": "...", "expiresIn": 900 } }

TOKEN=<accessToken>
AUTH="Authorization: Bearer $TOKEN"
```

Sign in later with `POST /v1/auth/login {email, password}`. Rotate tokens with `POST /v1/auth/refresh {refreshToken}`; each refresh token works once, and reusing an old one revokes the session. For password reset, call `POST /v1/auth/forgot-password {email}`, then `POST /v1/auth/reset-password {token, newPassword, confirmPassword}`.

## 2. Profile

```bash
curl -s -X PATCH $BASE/v1/me -H "$AUTH" -H 'content-type: application/json' -d '{
  "country": "NG", "phone": "08031234567",
  "expectedSalaryDay": 25, "expectedSalaryAmount": 60000000, "timezone": "Africa/Lagos"
}'
```

`expectedSalaryDay` is an estimate used for reminders and display only. Splits run when the salary actually arrives.

## 3. KYC: identity, then liveness

```bash
curl -s $BASE/v1/kyc -H "$AUTH"                     # status, nextStep, attempts left

curl -s -X POST $BASE/v1/kyc/identity -H "$AUTH" -H 'content-type: application/json' \
  -d '{"idType":"BVN","idNumber":"22222222222"}'      # Dojah sandbox test BVN

curl -s -X POST $BASE/v1/kyc/liveness -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"selfieImage\":\"$(base64 -w0 selfie.jpg)\"}"   # base64 JPEG/PNG
```

Approval provisions the salary account automatically:

```bash
curl -s $BASE/v1/salary-account -H "$AUTH"
# { "status":"active", "accountNumber":"...", "bankName":"...", "accountName":"...", "balance":0, ... }
# Retry manually if it shows "failed": POST /v1/salary-account/provision
```

Before approval, setup works but money actions return `403 kyc_required`. `GET /v1/me/limits` shows the user's tier and limits.

## 4. Wallets and beneficiaries

```bash
curl -s -X POST $BASE/v1/wallets -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"Savings","category":"savings","targetAmount":100000000}'

curl -s "$BASE/v1/banks" -H "$AUTH"                                   # bank codes
curl -s "$BASE/v1/banks/resolve?bankCode=058&accountNumber=0123456789" -H "$AUTH"

curl -s -X POST $BASE/v1/beneficiaries -H "$AUTH" -H 'content-type: application/json' \
  -d '{"name":"Mum","category":"family","bankCode":"058","accountNumber":"0123456789"}'
# The account name is resolved with the bank server-side; the response masks the number.
```

## 5. Split rules

Each destination can have one rule. Rules are created as `draft` and activated after review.

```bash
# 10% to church, priority 1
curl -s -X POST $BASE/v1/split-rules -H "$AUTH" -H 'content-type: application/json' -d '{
  "name":"Tithe","destinationType":"beneficiary","destinationId":"<churchId>",
  "priority":1,"method":"percentage","percentageBps":1000 }'

# ₦100,000 to Mum, priority 2
curl -s -X POST $BASE/v1/split-rules -H "$AUTH" -H 'content-type: application/json' -d '{
  "name":"Mum","destinationType":"beneficiary","destinationId":"<mumId>",
  "priority":2,"method":"fixed","fixedAmount":10000000 }'

curl -s -X POST $BASE/v1/split-rules/<ruleId>/activate -H "$AUTH" -H 'content-type: application/json' -d '{"confirm":true}'
# Also: /pause, /resume (with {"confirm":true}), PATCH /v1/split-rules/<id>, DELETE /v1/split-rules/<id>

# What would a ₦600,000 salary do?
curl -s -X POST $BASE/v1/split-rules/preview -H "$AUTH" -H 'content-type: application/json' -d '{"salaryAmount":60000000}'
```

## 6. Salary arrives and the split runs

Pay into the salary account from the Monnify bank simulator (<https://websim.sdk.monnify.com/?#/bankingapp>). HePaid calls `POST /v1/webhooks/hepaid`, and the split runs once.

```bash
curl -s $BASE/v1/splits -H "$AUTH"                  # executions, newest first
curl -s $BASE/v1/splits/<executionId> -H "$AUTH"    # per-rule allocations: success | pending | failed | skipped (+ reason)
curl -s $BASE/v1/dashboard -H "$AUTH"               # salary account, period totals, wallet balances, pending transfers, upcoming salary
```

**Run Now** splits a salary that has not been split yet: a second credit in the same month, or one that arrived while no rules were active.

```bash
curl -s $BASE/v1/splits/run-now/preview -H "$AUTH"
curl -s -X POST $BASE/v1/splits/run-now -H "$AUTH" -H 'Idempotency-Key: 6d0f2c1e-run-1' -H 'content-type: application/json' -d '{}'
```

## 7. History, receipts and statements

```bash
curl -s "$BASE/v1/transactions?type=beneficiary_transfer&status=success&from=2026-12-01&to=2026-12-31" -H "$AUTH"
curl -s $BASE/v1/transactions/<id> -H "$AUTH"
curl -s $BASE/v1/transactions/<id>/receipt -H "$AUTH" -o receipt.pdf
curl -s "$BASE/v1/statements?format=csv&from=2026-12-01&to=2026-12-31" -H "$AUTH" -o statement.csv   # or format=pdf
curl -s $BASE/v1/notifications -H "$AUTH"
```

Move savings back to the salary account:

```bash
curl -s -X POST $BASE/v1/wallets/<walletId>/move-to-salary -H "$AUTH" -H 'Idempotency-Key: 4b1e-move-0001' \
  -H 'content-type: application/json' -d '{"amount":500000}'
```

## 8. Admin

Admins are created from the CLI (`python -m scripts.create_admin`) and sign in separately.

```bash
curl -s -X POST $BASE/v1/admin/auth/login -H 'content-type: application/json' -d '{"email":"ops@example.com","password":"..."}'
ADMIN="Authorization: Bearer <adminAccessToken>"

curl -s $BASE/v1/admin/overview -H "$ADMIN"
curl -s "$BASE/v1/admin/users?search=musa&kycStatus=approved" -H "$ADMIN"

# Test pay-in: returns a HePaid checkout URL; once paid, it is confirmed and split like a salary
curl -s -X POST $BASE/v1/admin/payins -H "$ADMIN" -H 'content-type: application/json' -d '{"userId":"<userId>","amount":60000000}'
curl -s -X POST $BASE/v1/admin/payins/<payinId>/verify -H "$ADMIN"

curl -s $BASE/v1/admin/audit-logs -H "$ADMIN"
curl -s $BASE/v1/admin/reconciliation -H "$ADMIN"
curl -s -X POST $BASE/v1/admin/reconciliation/run -H "$ADMIN"
```

## 9. Operations

```bash
curl -s $BASE/health
curl -s $BASE/ready                                            # database + configured providers
curl -s -X POST $BASE/internal/cron/tick -H "X-Cron-Secret: $CRON_SECRET"   # one idempotent scheduler tick
```
