# Tool choices

Everything here is free to use: open-source libraries, free tiers, and sandbox accounts. The guiding constraint was the brief's own: *a smaller, correct, well-built API over a large, broken one*, where the hard parts are money correctness and safe retries.

## Language and runtime: TypeScript on Node.js 22

- **Shared language with the web and mobile teams.** Request and response types are written once, as zod schemas, and the OpenAPI spec is generated from them. The clients can generate typed SDKs from the same spec.
- **Strict TypeScript** (`strict`, `noUncheckedIndexedAccess`) catches a class of bugs that matter in payments code, such as an unchecked `undefined` row or a missing case.
- **Money is never a float.** All amounts are integers in kobo. The one place where multiplication happens (percentages) uses `BigInt` and rounds down.
- Node's I/O model suits this service: it mostly waits on Postgres, HePaid and Dojah.

## HTTP framework: Fastify 5 + zod (fastify-type-provider-zod)

- Validation, serialisation and documentation come from one source. Each route declares zod schemas for body, query, headers and responses. Fastify validates input, strips unknown output fields (so internal columns cannot leak), and `@fastify/swagger` turns the same schemas into the OpenAPI 3.1 spec served at `/docs`. The docs cannot drift from the code.
- Fastify's plugin encapsulation lets the webhook route parse JSON as a **raw Buffer**, which HMAC verification needs, while every other route keeps the normal parser.
- The ecosystem covers the security basics: `@fastify/helmet`, `@fastify/cors` and `@fastify/rate-limit`.
- Considered **Express** (no built-in schema validation or serialisation, slower) and **NestJS** (more structure than a 3-day, single-service scope needs).

## Database: PostgreSQL (Neon free tier in production, PGlite locally and in tests)

- A ledger needs **transactions, constraints and locks**, and Postgres provides all of them:
  - unique and partial unique indexes enforce "one split per salary" and "one automatic split per cycle"
  - advisory locks serialise splits per user
  - a deferred constraint trigger rejects unbalanced journal entries at commit
  - triggers make the ledger and the audit log append-only

  These guarantees hold even if application code has a bug.
- **Neon** is a free, serverless Postgres with no expiry on the free plan, and it works with any host.
- **PGlite** is real Postgres compiled to WebAssembly and running in-process. Local development and the 42-test suite run on the same SQL, triggers and constraints as production, with no Docker and no database server. Each test file gets its own fresh in-memory database in about a second.
- Considered **MongoDB** (multi-document ACID is possible but not natural, and there are no deferred constraints) and **SQLite** (no advisory locks; SQL that differs from production).

## ORM and migrations: Drizzle ORM + drizzle-kit

- Typed, SQL-shaped queries with no hidden lazy loading, so it is clear exactly what each transaction does.
- The schema in TypeScript generates SQL migrations. Hand-written SQL migrations (the ledger guard triggers) live alongside them, and migrations run automatically on start-up.
- It works with both `pg` (production) and PGlite (local and tests) behind one type.
- Considered **Prisma** (heavier, an engine binary, weaker support for raw locking and partial indexes) and **TypeORM**.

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

## Email: SMTP via ZeptoMail + Nodemailer

- ZeptoMail is a transactional email service (credentials supplied with the brief), and plain SMTP through Nodemailer keeps the code vendor-neutral.
- Emails are written to a **transactional outbox** in the same database transaction as the event that causes them, then delivered with retries and backoff. A crash cannot lose an email or send it twice.
- With no SMTP configured (local development), emails are logged with masked addresses instead of sent.

## Auth: custom, with jose (JWT) and Node's scrypt

- The brief needs sign-up, sign-in, sessions and password reset, plus an email-verification code, an admin role and audit. A hosted auth service would add a second user store to keep in sync with the ledger and KYC records.
- `jose` signs short-lived access tokens (HS256, 15 minutes). Refresh tokens are random, opaque and stored only as SHA-256 hashes, rotate on every use, and detect reuse.
- Passwords use Node's built-in **scrypt**, with no native add-on to compile.

## PDF receipts and statements: PDFKit

Pure JavaScript, no headless browser, and small enough for a free host. Statements are also available as CSV, protected against spreadsheet formula injection.

## Testing: Vitest

- Fast, TypeScript-native, and runs files in parallel.
- **Unit tests** cover the pure split engine: the brief's 600k example, skips, ordering, rounding, limits, and the date rules.
- **End-to-end tests** drive the real HTTP API (`app.inject`) on a real Postgres (PGlite) with HePaid replaced by an in-memory fake. Webhooks in the tests are **signed and parsed by the real HePaid adapter code**. They cover:
  - duplicate and forged webhooks
  - transfer success, failure and reversal
  - a lost provider response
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

The spec is generated from the code, browsable at `/docs`, exported to [`openapi.json`](../openapi.json) (which imports directly into Postman), and complemented by a curl walkthrough of every key flow in [`API.md`](API.md).
