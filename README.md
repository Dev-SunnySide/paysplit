# PaySplit API

PaySplit receives a user's salary into a dedicated collection account. It then splits that salary automatically, by rules the user defines, into savings wallets and bank transfers to people. This repository is the backend: the REST API used by the web and mobile apps, and the engine behind it. That covers verification, the split engine, the double-entry money record, scheduling and payouts.

- **Interactive API docs:** `/docs` (Swagger UI) on any running instance; raw spec at `/docs/json`
- **OpenAPI spec:** [`openapi.json`](openapi.json) (also imports straight into Postman: *Import → File*)
- **curl walkthrough of every key flow:** [`docs/API.md`](docs/API.md)
- **Tool-choice writeup:** [`docs/TOOL_CHOICES.md`](docs/TOOL_CHOICES.md)

Real sandboxes, no mocks in the running app: **HePaid** for collection accounts, pay-ins and payouts; **Dojah** for BVN/NIN and liveness KYC in Nigeria; **ZeptoMail SMTP** for transactional email.

---

## Quick start

Requires Node.js 22 or newer. No Docker and no local Postgres are needed: without `DATABASE_URL` the API uses an embedded Postgres (PGlite) stored in `.data/`.

```bash
npm ci
cp .env.example .env        # then fill in the secrets, see below
npm run dev                 # http://localhost:3000/docs
```

Generate the three local secrets:

```bash
node -e "const c=require('crypto');for(const k of ['JWT_SECRET','DATA_ENCRYPTION_KEY','HASH_PEPPER'])console.log(k+'='+c.randomBytes(32).toString('base64'))"
```

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres URL (Neon/Supabase). Empty = embedded PGlite for local use |
| `JWT_SECRET`, `DATA_ENCRYPTION_KEY`, `HASH_PEPPER` | Token signing; AES-256-GCM key for BVN/NIN at rest; pepper for hashed codes and identity numbers |
| `HEPAID_SECRET_KEY` | HePaid test key (`hp_test_sk_…`) |
| `HEPAID_WEBHOOK_SECRET` | From HePaid console → Webhooks (`whsec_…`). Without it every webhook is rejected |
| `DOJAH_APP_ID`, `DOJAH_SECRET_KEY` | Dojah sandbox keys (free sign-up at dojah.io) |
| `SMTP_*`, `EMAIL_FROM` | Transactional email. Empty `SMTP_HOST` = emails are logged (masked), not sent |
| `CRON_SECRET` | Enables `POST /internal/cron/tick` for an external scheduler |
| `SCHEDULER_ENABLED` | Run the scheduler inside the API process |

Secrets live only in `.env` (git-ignored) locally and in the host's secret store when deployed. `.env.example` holds placeholders only.

Other commands:

```bash
npm test                    # 42 tests: engine units + full API flows on in-memory Postgres
npm run typecheck
npm run build && npm start  # production build
npm run openapi             # regenerate openapi.json
npm run smoke:hepaid        # read-only check that the HePaid key works (banks, balances)
ADMIN_PASSWORD='…' npm run admin:create -- --email ops@example.com   # admins cannot self-register
```

## Deploying (free tier)

1. Create a free **Neon** Postgres database and copy its connection string.
2. On **Render**, create a Blueprint from this repo ([`render.yaml`](render.yaml)) and fill in the `sync: false` values in the dashboard: `DATABASE_URL`, `PUBLIC_BASE_URL`, the HePaid, Dojah and SMTP secrets, and a `DATA_ENCRYPTION_KEY` (32 random bytes, base64). Migrations run automatically on start.
3. In the HePaid console, set the webhook URL to `https://<your-app>/v1/webhooks/hepaid` and put the signing secret in `HEPAID_WEBHOOK_SECRET`.
4. Free Render services sleep when idle, which pauses the in-process scheduler. Add repository secrets `API_URL` and `CRON_SECRET`; [`.github/workflows/scheduler-tick.yml`](.github/workflows/scheduler-tick.yml) then wakes the API and runs one tick every 10 minutes. Every job in a tick is idempotent.
5. Create an admin: run `npm run admin:create` locally with `DATABASE_URL` pointed at Neon.

A [`Dockerfile`](Dockerfile) is included for any container host.

---

## How it works

### The flow

```
register → verify email (6-digit code) → profile (country, phone, salary day)
  → KYC: BVN or NIN match (Dojah) → liveness + face match against the ID photo (Dojah)
  → approved: salary account provisioned (HePaid virtual account in the user's name)
  → user creates wallets, beneficiaries (bank name resolved via HePaid) and split rules
  → employer pays into the salary account
  → HePaid webhook virtual_account.credited (signature verified)
  → salary receipt recorded in the ledger → split executes once
      → wallet allocations: ledger postings, settled immediately
      → beneficiary allocations: HePaid transfers, settled by webhook or reconciliation
  → notifications + emails; history, receipts (PDF), statements (CSV/PDF)
```

### Split engine ([`src/domain/split-engine.ts`](src/domain/split-engine.ts))

A pure, deterministic function with no I/O, unit-tested on the brief's own example (₦600,000: 10% tithe, ₦100k mum, ₦50k brother, ₦200k savings).

- Rules run by priority 1–10. Ties go to the earlier-created rule, then the rule id.
- Percentages are taken from the **original** salary and **rounded down** to the kobo. Rounding can never allocate more than the salary.
- A rule that cannot be **fully** funded is **skipped**, never partially paid, and later rules still run. Beneficiary transfers must also fit the provider minimum, the per-transfer limit and the remaining daily limit.
- Whatever is not allocated stays in the salary account. The allocated amounts plus that remainder always add up to exactly the salary.

### Money record ([`src/services/ledger.ts`](src/services/ledger.ts), [`drizzle/0001_ledger_guards.sql`](drizzle/0001_ledger_guards.sql))

- All amounts are **integers in minor units** (kobo). Percentages are basis points. JavaScript floats never touch money.
- **Double-entry ledger.** Every movement is a journal entry whose postings balance. Balances are derived from postings, never stored as mutable numbers.
- The database enforces this itself: a deferred constraint trigger rejects any unbalanced entry at commit. Other triggers make postings, journal entries and audit logs **append-only**.
- Accounts per user: `salary`, one per wallet, and `payout_clearing` (money sent but not yet confirmed by the bank). System accounts: `provider_cash` (the HePaid balance) and `fee_expense`.

| Event | Debit | Credit |
|---|---|---|
| Salary received (fee *f*) | provider_cash (amount − *f*), fee_expense (*f*) | salary |
| Split to wallet | salary | wallet |
| Transfer initiated | salary | payout_clearing |
| Transfer succeeded | payout_clearing | provider_cash |
| Transfer failed | payout_clearing | salary (refund) |
| Transfer reversed later | provider_cash | salary |
| Wallet → salary | wallet | salary |

### Never pay twice, never split twice

- **One split per salary:** a unique constraint on `split_executions.salary_receipt_id`.
- **One automatic split per pay cycle:** a partial unique index on `(user_id, pay_cycle) WHERE trigger = 'automatic'`. A second credit in the same month waits for the user to **Run Now**.
- **Per-user advisory lock** around every split. Concurrent webhooks, Run Now and scheduler ticks cannot interleave.
- **Duplicate webhooks:** `webhook_events (provider, event_id)` is unique, and redeliveries are acknowledged without reprocessing. Salary receipts are also unique on the provider's transaction reference.
- **Transfers:** each payout has a stable reference that is also the HePaid `Idempotency-Key`, so resending can never create a second payout. A transfer is claimed atomically (`queued → submitting`) before it is sent. If the outcome is unknown (timeout, 5xx), the transfer is marked `unknown` and is **never blindly retried**: reconciliation asks HePaid first. It adopts HePaid's answer, or re-sends with the **same** reference only if HePaid says it never received it. Final states never regress, so out-of-order webhooks are harmless.
- **Client retries:** money-moving POSTs (`/splits/run-now`, `/wallets/{id}/move-to-salary`) require an `Idempotency-Key` header and replay the original response.

Each of these has a test in [`test/e2e.test.ts`](test/e2e.test.ts), including a simulated lost HePaid response.

### Scheduling ([`src/services/scheduler.ts`](src/services/scheduler.ts))

The automatic split is **event-driven**: it runs when a confirmed salary arrives, not on a calendar date. Salaries are often early or late, and paying out before the money is there is exactly the failure to avoid. The expected salary day drives reminders and display only. A tick every 30 s is the safety net that makes the system self-healing:

- Runs splits for confirmed salaries whose split never ran (crash or outage).
- Dispatches queued transfers and reconciles pending or unknown ones with HePaid.
- Pulls virtual-account credits whose webhook never arrived (missed-webhook recovery).
- Retries salary-account provisioning after transient failures.
- Delivers the email outbox with backoff.
- Sends "salary expected tomorrow" reminders and a monthly summary, each at most once (`job_runs` keys).

With several instances, a Postgres advisory lock lets only one tick run at a time.

### KYC and tiered limits

- Region router ([`src/providers/kyc/router.ts`](src/providers/kyc/router.ts)): Nigeria uses Dojah. Adding a country means adding one adapter; nothing else changes.
- Two steps. The BVN or NIN record must match the user's name. Then a liveness check passes and the selfie matches the ID photo. Names lock once identity passes.
- **Unverified** users can set everything up, but their transfer limits are zero and rule activation, Run Now and wallet withdrawals return `403 kyc_required`. **Verified** users have a per-transfer limit (₦5m by default) and a daily outbound limit (₦20m), both configurable.
- BVN/NIN are encrypted at rest (AES-256-GCM) and stored with a keyed hash for duplicate detection. They are masked in every response, including admin views, and redacted from logs.

### Security

- Short-lived JWT access tokens (15 min). Refresh tokens are rotating, opaque and stored hashed, and **reuse detection** revokes the whole session family. Password change, password reset and "log out everywhere" invalidate outstanding access tokens through a token version.
- Admins are a separate table with a separate token audience. Customer tokens are rejected on admin routes, and the reverse.
- Every resource query is scoped to the authenticated user: another user's id returns 404 (tested).
- Every request body, query and header is validated (zod), and errors share one shape: `{ "error": { "code", "message", "details?" } }`.
- Passwords use scrypt. Login runs a dummy hash for unknown emails (timing-safe). Registration and password reset never reveal whether an email exists.
- Rate limits apply globally and are stricter on auth, KYC and provisioning. Security headers come from helmet, and CORS uses an allow-list.
- Webhooks: HMAC-SHA256 over the raw body, timestamp tolerance of 5 minutes, constant-time compare.
- Logs redact authorization headers, passwords, tokens, identity numbers and selfies. Email addresses in logs are masked.
- An append-only **audit log** records registration, logins, KYC steps, rule changes, payouts, admin actions and more.

### Notifications and email

In-app notifications and transactional emails share one transactional outbox (with dedupe keys), so a crash cannot lose or duplicate them. Emails go out for:

- verification codes, password reset and new-login alerts
- KYC result
- salary received
- split completed (with a per-allocation summary)
- transfer failed or reversed
- reminders and the monthly summary

Optional categories can be switched off at `PUT /v1/me/notification-preferences`; security emails cannot.

### Admin API

Separate credentials. It provides an overview, users and their verification, salary receipts and executions, the audit log, and reconciliation issues. It can also create a **test pay-in**: a HePaid checkout for a chosen user, confirmed by the `payment.succeeded` webhook or `POST /v1/admin/payins/{id}/verify`, which is then split exactly like a real salary and marked `isTest`.

---

## Testing pay-ins in the sandbox

HePaid has no "simulate a credit" endpoint. There are two ways to trigger a split:

1. **Real virtual-account pay-in** (the production path): send money to the user's salary account number from the Monnify bank simulator, <https://websim.sdk.monnify.com/?#/bankingapp>. HePaid then sends `virtual_account.credited`.
2. **Admin test pay-in:** `POST /v1/admin/payins` returns a HePaid checkout URL. Pay it with a sandbox test card, and the webhook (or the verify endpoint) confirms it.

Sandbox identity data for Dojah: BVN `22222222222` or NIN `70123456789`. The identity step compares the record's name with the user's profile name, so register with the name on the sandbox record (the NIN test record is **John Musa**). `KYC_ENFORCE_UNIQUE_IDENTITY` should stay `false` in the sandbox, because every tester shares these numbers.

## Project layout

```
src/
  domain/split-engine.ts     pure allocation logic
  services/                  ledger, splits, transfers, salary, kyc, scheduler, reconciliation, statements, ...
  providers/                 HePaid (payments), Dojah (KYC), SMTP: behind small interfaces (ports)
  routes/                    HTTP layer: validation, auth guards, OpenAPI metadata
  db/schema.ts + drizzle/    schema, migrations and ledger guard triggers
test/                        vitest: engine units, end-to-end API flows, admin flows
```

## Trade-offs and known limits

- **Wallets are ledger sub-accounts.** Savings stay in the PaySplit HePaid balance and are tracked per user in the ledger; HePaid has no per-user sub-wallets. Moving money to a wallet therefore needs no network call, while payouts to people are real HePaid transfers.
- PaySplit absorbs provider fees (`fee_expense`), so the user's split always uses the full salary amount.
- A rule is skipped rather than partly paid, and skipped amounts stay in the salary account (PRD rule).
- Only NGN and Nigeria KYC are wired up. Both sit behind interfaces designed for more.
- The free host sleeps when idle. The external cron tick covers this, at the cost of up to 10 minutes' latency for scheduler-only work. Webhooks wake the service immediately.
