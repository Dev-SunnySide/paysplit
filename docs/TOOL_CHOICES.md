# Tool choices

Everything here is free to use: open-source libraries, free tiers, and sandbox accounts. The guiding constraint was the brief's own: *a smaller, correct, well-built API over a large, broken one*, where the hard parts are money correctness and safe retries.

## Language and runtime: Python 3.14

- **Readable money code.** The split engine, ledger and transfer state machine are plain functions over plain data, and Python keeps them short enough to review line by line.
- **Money is never a float.** All amounts are Python integers in kobo, which never overflow. The one place where multiplication happens (percentages) uses integer basis points and rounds down.
- Type hints throughout, checked at the HTTP boundary by Pydantic, so a malformed request never reaches the services.
- A mature ecosystem for everything this service needs (Postgres, JWT, cryptography, PDF, HTTP clients), all free and open source.

## HTTP framework: FastAPI + Pydantic v2

- Validation, serialisation and documentation come from one source. Each route declares Pydantic models for body, query, headers and responses. FastAPI validates input (unknown body fields are rejected), filters responses through the declared model (so internal columns cannot leak), and generates the OpenAPI spec served at `/openapi.json` and browsable at `/docs`. The docs cannot drift from the code.
- The webhook route reads the **raw request bytes**, which HMAC verification needs, before any JSON parsing.
- Routes are synchronous and run in FastAPI's thread pool, each with its own pooled database connection. That keeps transaction code simple (no async/await around locks) while still serving requests concurrently.
- Security headers, CORS (allow-list) and per-IP rate limits are a small middleware and two dependencies, with no extra framework.
- Considered **Django + DRF** (an ORM and admin site this ledger-first design does not use) and **Flask** (no built-in validation or OpenAPI).

## Database: PostgreSQL (Neon free tier in production)

- A ledger needs **transactions, constraints and locks**, and Postgres provides all of them:
  - unique and partial unique indexes enforce "one split per salary" and "one automatic split per cycle"
  - advisory locks serialise splits per user
  - a deferred constraint trigger rejects unbalanced journal entries at commit
  - triggers make the ledger and the audit log append-only

  These guarantees hold even if application code has a bug.
- **Neon** is a free, serverless Postgres with no expiry on the free plan, and it works with any host.
- Tests run against a **real Postgres** (a service container in CI, any local Postgres in development), so they exercise the same SQL, triggers and constraints as production.
- Considered **MongoDB** (multi-document ACID is possible but not natural, and there are no deferred constraints) and **SQLite** (no advisory locks; SQL that differs from production).

## Data access and migrations: psycopg 3 + plain SQL

- Every query is written out in SQL, so it is clear exactly what each transaction reads, locks and writes. Row locks (`FOR UPDATE`), advisory locks, `ON CONFLICT` and partial indexes are used directly, with nothing in between.
- psycopg 3 provides the connection pool, server-side parameter binding (no string-built SQL) and dict rows.
- Migrations are numbered SQL files in [`migrations/`](../migrations). A small runner applies each one once, at start-up, under an advisory lock so that two instances starting together cannot race.
- Considered **SQLAlchemy** (powerful, but a second query language over the SQL this design depends on) and **Alembic** (useful once a team edits the schema often; plain files are enough here).

## Payments sandbox: HePaid (test mode)

- Supplied for the assessment and covers the whole money flow the brief needs:
  - **virtual accounts** in the user's name: the dedicated salary account, verified against BVN/NIN
  - **virtual-account credit webhooks**: the trigger for the split
  - **bank list and account-name resolution**: beneficiaries are verified before any money is sent
  - **transfers** with an `Idempotency-Key`: the basis for never paying twice
  - **checkout payments**: the admin test pay-in
- Webhooks are signed (HMAC-SHA256 with a timestamp), and the API verifies the signature on the raw bytes.
- The adapter is one file behind a small `PaymentProvider` interface. The split engine, ledger and scheduler do not know which provider is used, so switching to Paystack or Flutterwave means writing one adapter.
- Sandbox pay-ins come from the Monnify bank simulator (into the virtual account) or from a checkout payment.

## KYC: Dojah (sandbox)

- A Nigerian provider covering both brief requirements on a free sandbox: **BVN/NIN lookup** and **liveness + selfie-to-ID face match**.
- It sits behind a `VerificationProvider` interface and a **region router**. A user outside Nigeria gets a clear `422 kyc_region_unsupported` today, and adding a global provider (Persona, Onfido, Stripe Identity) is one more adapter.
- Considered **Smile ID** (strong, but sandbox access is slower to get) and **Prembly / IdentityPass** (similar coverage). Dojah's sandbox was the quickest to self-serve.

## Email: SMTP via ZeptoMail + Python's smtplib

- ZeptoMail is a transactional email service (credentials supplied with the brief), and plain SMTP through the standard library keeps the code vendor-neutral.
- Emails are written to a **transactional outbox** in the same database transaction as the event that causes them, then delivered with retries and backoff. A crash cannot lose an email or send it twice.
- With no SMTP configured (local development), emails are logged with masked addresses instead of sent.

## Auth: custom, with PyJWT and the standard library's scrypt

- The brief needs sign-up, sign-in, sessions and password reset, plus an email-verification code, an admin role and audit. A hosted auth service would add a second user store to keep in sync with the ledger and KYC records.
- PyJWT signs short-lived access tokens (HS256, 15 minutes) with separate audiences for customers and admins. Refresh tokens are random, opaque and stored only as SHA-256 hashes, rotate on every use, and detect reuse.
- Passwords use **scrypt** from `hashlib`, with no native add-on to compile. BVN/NIN are encrypted with AES-256-GCM from `cryptography`.

## PDF receipts and statements: fpdf2

Pure Python, no headless browser, and small enough for a free host. Statements are also available as CSV, protected against spreadsheet formula injection.

## Testing: pytest

- **Unit tests** cover the pure split engine (the brief's 600k example, skips, ordering, rounding, limits), the date rules and the rate limiter.
- **End-to-end tests** drive the real HTTP API (FastAPI's `TestClient`) on a real Postgres with HePaid replaced by an in-memory fake. Webhooks in the tests are **signed and parsed by the real HePaid adapter code**. They cover:
  - duplicate and forged webhooks
  - transfer success, failure and reversal
  - a lost provider response and a provider outage
  - missed-webhook recovery
  - Run Now idempotency
  - IDOR checks
  - token rotation and reuse detection
  - the admin test pay-in

  After each money movement they assert that the ledger's trial balance is still balanced.

## Hosting: Render (free web service) + GitHub Actions

- **Render** deploys from the repo with a blueprint ([`render.yaml`](../render.yaml)), keeps secrets in its dashboard, offers HTTPS and health checks, and has a free tier. A `Dockerfile` keeps the app portable to Fly.io, Railway or Koyeb.
- Free web services **sleep when idle**. The design handles this without paid tiers:
  - webhooks wake the service, so the event-driven split runs immediately
  - a scheduled **GitHub Actions** workflow calls the authenticated, idempotent `POST /internal/cron/tick` every 10 minutes, so background work (reconciliation, retries, reminders) continues
- Vercel (suggested in the brief) was not used. Its serverless functions do not suit a process with a scheduler, long webhook handling and a connection-pooled database. It remains a good fit for the web client.

## Documentation: OpenAPI 3.1 + Swagger UI + curl

The spec is generated from the code, served at `/openapi.json` and browsable at `/docs`, exported to [`openapi.json`](../openapi.json) (which imports directly into Postman), and complemented by a curl walkthrough of every key flow in [`API.md`](API.md).
