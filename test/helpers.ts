import crypto from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { loadConfig } from '../src/config.js';
import type { AppContext } from '../src/context.js';
import { openDatabase, runMigrations, type DbHandle } from '../src/db/client.js';
import { MemoryEmailSender } from '../src/providers/email.js';
import { VerificationRouter } from '../src/providers/kyc/router.js';
import type { IdentityCheckResult, IdType, LivenessCheckResult, VerificationProvider } from '../src/providers/kyc/types.js';
import { HePaidProvider } from '../src/providers/payments/hepaid.js';
import type { BankAccount, CollectionAccountResult, PaymentProvider, ProviderPayment, ProviderTransfer } from '../src/providers/payments/types.js';
import { ProviderError } from '../src/providers/provider-error.js';
import { buildApp } from '../src/server.js';

export const WEBHOOK_SECRET = 'whsec_test_0123456789abcdef';
export const TEST_BVN = '22222222222';

/**
 * Test double for the HePaid sandbox. Network calls are replaced with in-memory state, but the
 * webhook signature check and payload parsing are the REAL HePaid adapter code, so every webhook
 * in the tests is signed and parsed exactly as in production.
 */
export class FakeHePaid extends HePaidProvider implements PaymentProvider {
  virtualAccounts = new Map<string, CollectionAccountResult>();
  credits = new Map<string, ProviderPayment[]>();
  payments = new Map<string, ProviderPayment>();
  transfers = new Map<string, ProviderTransfer>();
  transferCalls: { reference: string; amount: number; recipient: BankAccount }[] = [];
  /** What the next transfer() call does. */
  transferMode: 'accept' | 'transient' | 'reject' = 'accept';
  /** Simulate "the request reached HePaid but the response was lost". */
  loseNextTransferResponse = false;

  constructor(now: () => Date) {
    super({ baseUrl: 'http://hepaid.invalid', secretKey: 'hp_test_sk_fake', webhookSecret: WEBHOOK_SECRET }, now);
  }

  override async createCollectionAccount(input: Parameters<PaymentProvider['createCollectionAccount']>[0]) {
    const existing = this.virtualAccounts.get(input.reference);
    if (existing) return existing;
    const acct: CollectionAccountResult = {
      providerReference: input.reference,
      status: 'active',
      accounts: [{ bankCode: '035', bankName: 'Wema Bank', accountNumber: String(8_000_000_000 + this.virtualAccounts.size), accountName: input.accountName }],
      failureReason: null,
    };
    this.virtualAccounts.set(input.reference, acct);
    return acct;
  }
  override async getCollectionAccount(reference: string) {
    const a = this.virtualAccounts.get(reference);
    if (!a) throw new ProviderError('hepaid', 'not_found', 'not_found', 'not found', 404);
    return a;
  }
  override async listCollectionCredits(reference: string, page: number, pageSize: number) {
    const all = this.credits.get(reference) ?? [];
    return { items: all.slice((page - 1) * pageSize, page * pageSize), total: all.length };
  }
  override async createCheckoutPayment(input: Parameters<PaymentProvider['createCheckoutPayment']>[0]) {
    const p: ProviderPayment = {
      reference: input.reference,
      status: 'pending',
      providerStatus: 'Pending',
      amount: input.amount,
      amountPaid: 0,
      fee: 0,
      currency: input.currency,
      paidAt: null,
      metadata: input.metadata,
      sender: null,
      collectionAccountReference: null,
      failureReason: null,
    };
    this.payments.set(input.reference, p);
    return { checkoutUrl: `https://checkout.test/${input.reference}`, payment: p };
  }
  override async verifyPayment(reference: string) {
    const p = this.payments.get(reference);
    if (!p) throw new ProviderError('hepaid', 'not_found', 'not_found', 'not found', 404);
    return p;
  }
  override async listBanks() {
    return [
      { code: '058', name: 'Guaranty Trust Bank' },
      { code: '044', name: 'Access Bank' },
    ];
  }
  override async resolveAccount(input: { currency: string; bankCode: string; accountNumber: string }) {
    if (input.accountNumber === '0000000000') throw new ProviderError('hepaid', 'definitive', 'account_not_found', 'Account not found', 400);
    return { bankCode: input.bankCode, accountNumber: input.accountNumber, accountName: `ACCOUNT ${input.accountNumber.slice(-4)}`, bankName: 'Guaranty Trust Bank' };
  }
  override async transfer(input: Parameters<PaymentProvider['transfer']>[0]) {
    if (this.transferMode === 'transient') throw new ProviderError('hepaid', 'transient', 'http_503', 'unavailable', 503);
    if (this.transferMode === 'reject') throw new ProviderError('hepaid', 'definitive', 'insufficient_balance', 'Insufficient balance', 400);
    // Idempotent on reference, like the real API's Idempotency-Key.
    const prior = this.transfers.get(input.reference);
    if (prior) return prior;
    this.transferCalls.push({ reference: input.reference, amount: input.amount, recipient: input.recipient });
    const t: ProviderTransfer = { reference: input.reference, status: 'pending', providerStatus: 'Pending', amount: input.amount, fee: 0, currency: input.currency, failureReason: null };
    this.transfers.set(input.reference, t);
    if (this.loseNextTransferResponse) {
      this.loseNextTransferResponse = false;
      throw new ProviderError('hepaid', 'transient', 'network', 'socket hang up', 0);
    }
    return t;
  }
  override async getTransfer(reference: string) {
    const t = this.transfers.get(reference);
    if (!t) throw new ProviderError('hepaid', 'not_found', 'not_found', 'Transfer not found', 404);
    return t;
  }
  override async getBalances() {
    return [{ currency: 'NGN', available: 10_000_000_000, inTransit: 0 }];
  }

  /** Set a transfer's final state at the "provider" (as HePaid would). */
  settle(reference: string, status: 'Succeeded' | 'Failed' | 'Reversed', fee = 0) {
    const t = this.transfers.get(reference)!;
    const map = { Succeeded: 'success', Failed: 'failed', Reversed: 'reversed' } as const;
    const next = { ...t, status: map[status], providerStatus: status, fee, failureReason: status === 'Succeeded' ? null : 'Declined by bank' };
    this.transfers.set(reference, next);
    return next;
  }
}

export class FakeDojah implements VerificationProvider {
  readonly name = 'fake-dojah';
  readonly countries = ['NG'];
  readonly supportedIdTypes: IdType[] = ['BVN', 'NIN'];
  readonly requiresLiveness = true;
  livenessPasses = true;
  async verifyIdentity(input: { idType: IdType; idNumber: string; firstName: string; lastName: string }): Promise<IdentityCheckResult> {
    if (input.idNumber !== TEST_BVN) return { outcome: 'not_found', reason: 'No record found for this number' };
    if (input.firstName.toLowerCase() !== 'john') return { outcome: 'mismatch', reason: 'Name does not match the identity record', raw: {} };
    return { outcome: 'passed', matchedName: 'JOHN MUSA', photoAvailable: true, raw: {} };
  }
  async verifyLiveness(): Promise<LivenessCheckResult> {
    return this.livenessPasses
      ? { outcome: 'passed', livenessScore: 0.98, faceMatchScore: 96 }
      : { outcome: 'failed', reason: 'No live face detected', retryable: true, livenessScore: 0.1, faceMatchScore: null };
  }
}

export type TestEnv = {
  app: FastifyInstance;
  ctx: AppContext;
  handle: DbHandle;
  hepaid: FakeHePaid;
  kyc: FakeDojah;
  email: MemoryEmailSender;
  clock: { now: Date; advance(ms: number): void };
  close(): Promise<void>;
};

export async function createTestEnv(): Promise<TestEnv> {
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: '',
    JWT_SECRET: 'test-jwt-secret-that-is-long-enough-0123456789',
    DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    HASH_PEPPER: 'test-pepper-0123456789',
    CRON_SECRET: 'cron-test-secret',
    HEPAID_WEBHOOK_SECRET: WEBHOOK_SECRET,
    SCHEDULER_ENABLED: 'false',
    CORS_ORIGINS: '',
  });
  const handle = await openDatabase({ inMemory: true });
  await runMigrations(handle);
  // Real time plus an offset tests can move forward. The database stamps rows with its own now(),
  // so the app clock must keep ticking with it rather than being frozen.
  let offset = 0;
  const clock = {
    get now() {
      return new Date(Date.now() + offset);
    },
    advance(ms: number) {
      offset += ms;
    },
  };
  const now = () => clock.now;
  const hepaid = new FakeHePaid(now);
  const kyc = new FakeDojah();
  const email = new MemoryEmailSender();
  const { app, ctx } = await buildApp({ config, db: handle.db, payments: hepaid, verification: new VerificationRouter([kyc]), email, now, logger: false });
  await app.ready();
  return {
    app,
    ctx,
    handle,
    hepaid,
    kyc,
    email,
    clock,
    async close() {
      await ctx.background.drain();
      await app.close();
      await handle.close();
    },
  };
}

/** Builds a webhook body and a valid HePaid-Signature header for it. */
export function signWebhook(event: Record<string, unknown>, at: Date, secret = WEBHOOK_SECRET) {
  const body = JSON.stringify(event);
  const t = Math.floor(at.getTime() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return { body, headers: { 'content-type': 'application/json', 'hepaid-signature': `t=${t},v1=${v1}` } };
}

export async function postWebhook(env: TestEnv, event: Record<string, unknown>) {
  const { body, headers } = signWebhook(event, env.clock.now);
  const res = await env.app.inject({ method: 'POST', url: '/v1/webhooks/hepaid', payload: body, headers });
  await env.ctx.background.drain();
  return res;
}

export function json<T = any>(res: LightMyRequestResponse): T {
  return res.json() as T;
}

/** Small API client bound to one user's access token. */
export function client(env: TestEnv, token?: string) {
  const call = async (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const res = await env.app.inject({
      method,
      url,
      payload: payload as never,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    });
    await env.ctx.background.drain();
    return res;
  };
  return {
    get: (url: string, headers?: Record<string, string>) => call('GET', url, undefined, headers),
    post: (url: string, payload?: unknown, headers?: Record<string, string>) => call('POST', url, payload ?? {}, headers),
    patch: (url: string, payload: unknown) => call('PATCH', url, payload),
    put: (url: string, payload: unknown) => call('PUT', url, payload),
    del: (url: string) => call('DELETE', url),
  };
}

/** Registers, verifies email (code read from the outbox email), and returns tokens. */
export async function registerUser(env: TestEnv, opts: { email?: string; firstName?: string; lastName?: string } = {}) {
  const email = opts.email ?? `user${crypto.randomInt(1e9)}@example.test`;
  const api = client(env);
  const reg = await api.post('/v1/auth/register', {
    firstName: opts.firstName ?? 'John',
    lastName: opts.lastName ?? 'Musa',
    email,
    password: 'Str0ngPassw0rd',
    confirmPassword: 'Str0ngPassw0rd',
  });
  if (reg.statusCode !== 202) throw new Error(`register failed: ${reg.statusCode} ${reg.body}`);
  const mail = [...env.email.sent].reverse().find((m) => m.to === email);
  const code = mail?.text.match(/\b(\d{6})\b/)?.[1];
  if (!code) throw new Error('verification code email not found');
  const ver = await api.post('/v1/auth/verify-email', { email, code });
  if (ver.statusCode !== 200) throw new Error(`verify failed: ${ver.statusCode} ${ver.body}`);
  const body = ver.json() as { user: { id: string }; tokens: { accessToken: string; refreshToken: string } };
  return { email, userId: body.user.id, token: body.tokens.accessToken, refreshToken: body.tokens.refreshToken, api: client(env, body.tokens.accessToken) };
}

/** Profile + BVN + liveness, which also provisions the salary account. */
export async function verifyKyc(env: TestEnv, api: ReturnType<typeof client>) {
  const p = await api.patch('/v1/me', { country: 'NG', phone: '08031234567', expectedSalaryDay: 25, timezone: 'Africa/Lagos' });
  if (p.statusCode !== 200) throw new Error(`profile failed: ${p.statusCode} ${p.body}`);
  const id = await api.post('/v1/kyc/identity', { idType: 'BVN', idNumber: TEST_BVN });
  if (id.statusCode !== 200) throw new Error(`identity failed: ${id.statusCode} ${id.body}`);
  const live = await api.post('/v1/kyc/liveness', { selfieImage: 'A'.repeat(2000) });
  if (live.statusCode !== 200) throw new Error(`liveness failed: ${live.statusCode} ${live.body}`);
  return live.json();
}

export function vaReferenceOf(env: TestEnv): string {
  const refs = [...env.hepaid.virtualAccounts.keys()];
  return refs[refs.length - 1]!;
}

let creditSeq = 0;
export function creditEvent(vaRef: string, amount: number, at: Date, opts: { reference?: string; fee?: number } = {}) {
  const reference = opts.reference ?? `SAL-${++creditSeq}-${crypto.randomUUID().slice(0, 8)}`;
  return {
    id: `evt_${crypto.randomUUID()}`,
    type: 'virtual_account.credited',
    createdAt: at.toISOString(),
    data: {
      transaction: { reference, status: 'Succeeded', amount, amountPaid: amount, fee: opts.fee ?? 0, currency: 'NGN', paidAt: at.toISOString(), sender: { accountName: 'ACME LTD' } },
      virtualAccount: { id: 'va_1', reference: vaRef, status: 'Active' },
    },
  };
}

export function transferEvent(t: ProviderTransfer, type: 'transfer.succeeded' | 'transfer.failed' | 'transfer.reversed') {
  return {
    id: `evt_${crypto.randomUUID()}`,
    type,
    data: { reference: t.reference, status: t.providerStatus, amount: t.amount, fee: t.fee, currency: t.currency, failureReason: t.failureReason },
  };
}

/** Fresh session (access tokens last 15 minutes, so tests that move the clock sign in again). */
export async function login(env: TestEnv, email: string, password = 'Str0ngPassw0rd') {
  const res = await client(env).post('/v1/auth/login', { email, password });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  return client(env, (res.json() as { tokens: { accessToken: string } }).tokens.accessToken);
}
