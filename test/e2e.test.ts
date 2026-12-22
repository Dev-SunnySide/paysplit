import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { trialBalance } from '../src/services/ledger.js';
import { runSchedulerTick } from '../src/services/scheduler.js';
import {
  client,
  createTestEnv,
  creditEvent,
  json,
  login,
  postWebhook,
  registerUser,
  signWebhook,
  transferEvent,
  vaReferenceOf,
  verifyKyc,
  type TestEnv,
} from './helpers.js';

const N = 100; // kobo per naira

describe('salary split end to end', () => {
  let env: TestEnv;
  let user: Awaited<ReturnType<typeof registerUser>>;
  let vaRef: string;
  const ids = {} as { church: string; mum: string; brother: string; savings: string };

  beforeAll(async () => {
    env = await createTestEnv();
    user = await registerUser(env);
  });
  afterAll(async () => env.close());

  it('rejects unauthenticated and unverified-KYC money actions', async () => {
    expect((await client(env).get('/v1/wallets')).statusCode).toBe(401);
    expect((await user.api.get('/v1/salary-account')).json().status).toBe('not_provisioned');
    const w = await user.api.post('/v1/wallets', { name: 'Draft wallet', category: 'savings' });
    expect(w.statusCode).toBe(201);
    const r = await user.api.post('/v1/split-rules', { name: 'Draft', destinationType: 'wallet', destinationId: w.json().id, priority: 9, method: 'fixed', fixedAmount: 1000 });
    expect(r.statusCode).toBe(201);
    const act = await user.api.post(`/v1/split-rules/${r.json().id}/activate`, { confirm: true });
    expect(act.statusCode).toBe(403);
    expect(act.json().error.code).toBe('kyc_required');
    expect((await user.api.del(`/v1/split-rules/${r.json().id}`)).statusCode).toBeLessThan(300);
    expect((await user.api.del(`/v1/wallets/${w.json().id}`)).statusCode).toBeLessThan(300);
  });

  it('verifies identity + liveness and provisions the salary account', async () => {
    await verifyKyc(env, user.api);
    const kyc = json(await user.api.get('/v1/kyc'));
    expect(kyc.status).toBe('approved');
    expect(kyc.idNumberMasked).not.toContain('22222222222');
    const acct = json(await user.api.get('/v1/salary-account'));
    expect(acct.status).toBe('active');
    expect(acct.accountNumber).toMatch(/^\d{10}$/);
    vaRef = vaReferenceOf(env);
    // Verification result raised an email.
    expect(env.email.sent.some((m) => m.to === user.email && /verif/i.test(m.subject))).toBe(true);
  });

  it('sets up the brief example: 10% tithe, 100k mum, 50k brother, 200k savings', async () => {
    const ben = async (name: string, acct: string) => {
      const res = await user.api.post('/v1/beneficiaries', { name, category: 'family', bankCode: '058', accountNumber: acct });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json().accountNumberMasked).toBe(`******${acct.slice(-4)}`);
      return res.json().id as string;
    };
    ids.church = await ben('Church', '0123450001');
    ids.mum = await ben('Mum', '0123450002');
    ids.brother = await ben('Brother', '0123450003');
    const w = await user.api.post('/v1/wallets', { name: 'Savings', category: 'savings', targetAmount: 1_000_000 * N });
    expect(w.statusCode).toBe(201);
    ids.savings = w.json().id;

    const rule = async (name: string, destinationType: string, destinationId: string, priority: number, amount: { fixedAmount?: number; percentageBps?: number }) => {
      const res = await user.api.post('/v1/split-rules', {
        name,
        destinationType,
        destinationId,
        priority,
        method: amount.percentageBps ? 'percentage' : 'fixed',
        ...amount,
      });
      expect(res.statusCode, res.body).toBe(201);
      const act = await user.api.post(`/v1/split-rules/${res.json().id}/activate`, { confirm: true });
      expect(act.statusCode, act.body).toBe(200);
      return res.json().id as string;
    };
    await rule('Tithe', 'beneficiary', ids.church, 1, { percentageBps: 1000 });
    await rule('Mum', 'beneficiary', ids.mum, 2, { fixedAmount: 100_000 * N });
    await rule('Brother', 'beneficiary', ids.brother, 3, { fixedAmount: 50_000 * N });
    await rule('Save', 'wallet', ids.savings, 4, { fixedAmount: 200_000 * N });

    // A second rule on the same destination is refused.
    const dup = await user.api.post('/v1/split-rules', { name: 'Dup', destinationType: 'wallet', destinationId: ids.savings, priority: 5, method: 'fixed', fixedAmount: 100 });
    expect(dup.statusCode).toBe(409);

    const preview = json(await user.api.post('/v1/split-rules/preview', { salaryAmount: 600_000 * N }));
    expect(preview.allocations.map((a: { amount?: number; requestedAmount?: number }) => a.requestedAmount ?? a.amount)).toEqual([60_000, 100_000, 50_000, 200_000].map((n) => n * N));
  });

  it('rejects webhooks with a bad signature', async () => {
    const evt = creditEvent(vaRef, 600_000 * N, env.clock.now);
    const { body, headers } = signWebhook(evt, env.clock.now, 'whsec_wrong');
    const res = await env.app.inject({ method: 'POST', url: '/v1/webhooks/hepaid', payload: body, headers });
    expect(res.statusCode).toBe(401);
    const stale = signWebhook(evt, new Date(env.clock.now.getTime() - 10 * 60_000));
    expect((await env.app.inject({ method: 'POST', url: '/v1/webhooks/hepaid', payload: stale.body, headers: stale.headers })).statusCode).toBe(401);
    expect(json(await user.api.get('/v1/splits')).total).toBe(0);
  });

  it('a salary pay-in triggers the split exactly once', async () => {
    const evt = creditEvent(vaRef, 600_000 * N, env.clock.now, { reference: 'SAL-DEC-1', fee: 50 * N });
    const res = await postWebhook(env, evt);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().status).toBe('processed');

    // Same event redelivered, and the same credit under a new event id: both no-ops.
    expect((await postWebhook(env, evt)).json().status).toBe('duplicate');
    await postWebhook(env, { ...evt, id: 'evt_other' });

    const splits = json(await user.api.get('/v1/splits'));
    expect(splits.total).toBe(1);
    const exec = json(await user.api.get(`/v1/splits/${splits.items[0].id}`));
    expect(exec.trigger).toBe('automatic');
    expect(exec.status).toBe('pending');
    expect(exec.allocations.map((a: { status: string }) => a.status)).toEqual(['pending', 'pending', 'pending', 'success']);

    // Three payouts went to the provider, once each.
    expect(env.hepaid.transferCalls.map((t) => t.amount).sort((a, b) => a - b)).toEqual([50_000 * N, 60_000 * N, 100_000 * N]);

    const wallet = json(await user.api.get(`/v1/wallets/${ids.savings}`));
    expect(wallet.balance).toBe(200_000 * N);
    expect(wallet.targetProgressBps).toBe(2000);
    expect(json(await user.api.get('/v1/salary-account')).balance).toBe(190_000 * N);
    expect((await trialBalance(env.ctx.db)).balanced).toBe(true);
  });

  it('applies transfer callbacks: success, failure refunds the salary account, out-of-order is harmless', async () => {
    const byAmount = (a: number) => env.hepaid.transferCalls.find((t) => t.amount === a)!.reference;
    const tithe = env.hepaid.settle(byAmount(60_000 * N), 'Succeeded', 10 * N);
    const mum = env.hepaid.settle(byAmount(100_000 * N), 'Succeeded', 10 * N);
    const brother = env.hepaid.settle(byAmount(50_000 * N), 'Failed');

    expect((await postWebhook(env, transferEvent(tithe, 'transfer.succeeded'))).statusCode).toBe(200);
    expect((await postWebhook(env, transferEvent(mum, 'transfer.succeeded'))).statusCode).toBe(200);
    expect((await postWebhook(env, transferEvent(brother, 'transfer.failed'))).statusCode).toBe(200);
    // A late "succeeded" for the failed one must not flip it (states never regress or cross).
    await postWebhook(env, transferEvent({ ...brother, status: 'success', providerStatus: 'Succeeded' }, 'transfer.succeeded'));

    const splits = json(await user.api.get('/v1/splits'));
    expect(splits.items[0].status).toBe('partially_completed');
    // 190k + 50k refunded from the failed transfer.
    expect(json(await user.api.get('/v1/salary-account')).balance).toBe(240_000 * N);

    const notes = json(await user.api.get('/v1/notifications'));
    expect(notes.items.some((n: { type: string }) => /transfer_failed/.test(n.type))).toBe(true);
    expect((await trialBalance(env.ctx.db)).balanced).toBe(true);
  });

  it('a reversal returns the money to the salary account', async () => {
    const ref = env.hepaid.transferCalls.find((t) => t.amount === 100_000 * N)!.reference;
    const reversed = env.hepaid.settle(ref, 'Reversed');
    expect((await postWebhook(env, transferEvent(reversed, 'transfer.reversed'))).statusCode).toBe(200);
    expect(json(await user.api.get('/v1/salary-account')).balance).toBe(340_000 * N);
    const txns = json(await user.api.get('/v1/transactions?type=reversal'));
    expect(txns.total).toBe(1);
    expect((await trialBalance(env.ctx.db)).balanced).toBe(true);
  });

  it('run-now has nothing to split once the salary was split', async () => {
    const res = await user.api.post('/v1/splits/run-now', {}, { 'idempotency-key': 'run-now-0001' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('nothing_to_split');
  });

  it('moves wallet money back to the salary account idempotently', async () => {
    const h = { 'idempotency-key': 'move-key-0001' };
    const a = await user.api.post(`/v1/wallets/${ids.savings}/move-to-salary`, { amount: 20_000 * N }, h);
    expect(a.statusCode, a.body).toBe(201);
    const b = await user.api.post(`/v1/wallets/${ids.savings}/move-to-salary`, { amount: 20_000 * N }, h);
    expect(b.statusCode).toBe(201);
    expect(b.json().id).toBe(a.json().id);
    expect(json(await user.api.get(`/v1/wallets/${ids.savings}`)).balance).toBe(180_000 * N);
    const over = await user.api.post(`/v1/wallets/${ids.savings}/move-to-salary`, { amount: 999_999 * N }, { 'idempotency-key': 'move-key-0002' });
    expect(over.statusCode).toBe(422);
  });

  it('exposes history, receipts, statements and a dashboard', async () => {
    const txns = json(await user.api.get('/v1/transactions?pageSize=50'));
    expect(txns.items.length).toBeGreaterThanOrEqual(5);
    const success = txns.items.find((t: { type: string; status: string }) => t.type === 'beneficiary_transfer' && t.status === 'success');
    const receipt = await user.api.get(`/v1/transactions/${success.id}/receipt`);
    expect(receipt.statusCode).toBe(200);
    expect(receipt.headers['content-type']).toContain('application/pdf');

    const today = env.clock.now.toISOString().slice(0, 10);
    const monthStart = `${today.slice(0, 8)}01`;
    const csv = await user.api.get(`/v1/statements?format=csv&from=${monthStart}&to=${today}`);
    expect(csv.statusCode, csv.body).toBe(200);
    expect(csv.headers['x-statement-reconciled']).toBe('true');
    const pdf = await user.api.get(`/v1/statements?format=pdf&from=${monthStart}&to=${today}`);
    expect(pdf.statusCode).toBe(200);

    const dash = await user.api.get('/v1/dashboard');
    expect(dash.statusCode, dash.body).toBe(200);
  });

  it('isolates users from each other (no IDOR)', async () => {
    const other = await registerUser(env, { email: 'other@example.test' });
    expect((await other.api.get(`/v1/wallets/${ids.savings}`)).statusCode).toBe(404);
    expect((await other.api.get(`/v1/beneficiaries/${ids.mum}`)).statusCode).toBe(404);
    const splits = json(await user.api.get('/v1/splits'));
    expect((await other.api.get(`/v1/splits/${splits.items[0].id}`)).statusCode).toBe(404);
    expect((await other.api.post(`/v1/wallets/${ids.savings}/move-to-salary`, { amount: 100 }, { 'idempotency-key': 'idor-key-0001' })).statusCode).toBeGreaterThanOrEqual(403);
    expect(json(await other.api.get('/v1/transactions')).total).toBe(0);
  });

  it('a missed webhook is recovered by reconciliation; a second credit in the same cycle never auto-runs twice but can be split with Run Now', async () => {
    env.clock.advance(5 * 86_400_000);
    // HePaid received a credit but its webhook never reached us.
    env.hepaid.credits.set(vaRef, [{
      reference: 'SAL-BONUS-1',
      status: 'success',
      providerStatus: 'Succeeded',
      amount: 100_000 * N,
      amountPaid: 100_000 * N,
      fee: 0,
      currency: 'NGN',
      paidAt: env.clock.now,
      metadata: {},
      sender: null,
      collectionAccountReference: vaRef,
      failureReason: null,
    }]);
    user.api = await login(env, user.email);
    const jobs = await runSchedulerTick(env.ctx);
    await env.ctx.background.drain();
    expect(jobs.creditsImported).toBeGreaterThanOrEqual(1);
    // At most one automatic split per pay cycle: the bonus waits for the user.
    expect(json(await user.api.get('/v1/splits')).total).toBe(1);
    const preview = json(await user.api.get('/v1/splits/run-now/preview'));
    expect(preview.eligible).toBe(true);
    expect(preview.unsplitSalaryCount).toBe(1);

    const h = { 'idempotency-key': 'run-now-bonus-1' };
    const run = await user.api.post('/v1/splits/run-now', {}, h);
    expect(run.statusCode, run.body).toBe(200);
    expect(run.json().executions[0].trigger).toBe('manual');
    // Replaying the same request returns the same result and moves no money.
    const replay = await user.api.post('/v1/splits/run-now', {}, h);
    expect(replay.json().executions[0].id).toBe(run.json().executions[0].id);
    // A new request finds nothing left to split.
    expect((await user.api.post('/v1/splits/run-now', {}, { 'idempotency-key': 'run-now-bonus-2' })).statusCode).toBe(409);

    // Scheduler ticks are idempotent.
    await runSchedulerTick(env.ctx);
    await env.ctx.background.drain();
    expect(json(await user.api.get('/v1/splits')).total).toBe(2);
    expect((await trialBalance(env.ctx.db)).balanced).toBe(true);
  });
});

describe('transfer safety', () => {
  let env: TestEnv;
  afterAll(async () => env.close());

  it('a lost provider response never causes a second payout', async () => {
    env = await createTestEnv();
    const user = await registerUser(env);
    await verifyKyc(env, user.api);
    const vaRef = vaReferenceOf(env);
    const ben = await user.api.post('/v1/beneficiaries', { name: 'Mum', category: 'family', bankCode: '058', accountNumber: '0123450002' });
    const rule = await user.api.post('/v1/split-rules', { name: 'Mum', destinationType: 'beneficiary', destinationId: ben.json().id, priority: 1, method: 'fixed', fixedAmount: 10_000 * N });
    await user.api.post(`/v1/split-rules/${rule.json().id}/activate`, { confirm: true });

    env.hepaid.loseNextTransferResponse = true;
    expect((await postWebhook(env, creditEvent(vaRef, 50_000 * N, env.clock.now))).statusCode).toBe(200);
    expect(env.hepaid.transferCalls).toHaveLength(1);

    // Reconciliation asks HePaid before retrying, adopts its state, and never re-sends.
    for (let i = 0; i < 3; i++) {
      env.clock.advance(10 * 60_000);
      await runSchedulerTick(env.ctx);
      await env.ctx.background.drain();
    }
    expect(env.hepaid.transferCalls).toHaveLength(1);
    user.api = await login(env, user.email);
    const t = env.hepaid.settle(env.hepaid.transferCalls[0]!.reference, 'Succeeded');
    await postWebhook(env, transferEvent(t, 'transfer.succeeded'));
    const splits = json(await user.api.get('/v1/splits'));
    expect(splits.items[0].status).toBe('successful');
    expect((await trialBalance(env.ctx.db)).balanced).toBe(true);
  });
});

describe('auth', () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv();
  });
  afterAll(async () => env.close());

  it('register is enumeration-safe and login requires the right password', async () => {
    const u = await registerUser(env, { email: 'ada@example.test' });
    const api = client(env);
    const again = await api.post('/v1/auth/register', { firstName: 'X', lastName: 'Y', email: 'ada@example.test', password: 'Str0ngPassw0rd', confirmPassword: 'Str0ngPassw0rd' });
    expect(again.statusCode).toBe(202);
    expect((await api.post('/v1/auth/login', { email: 'ada@example.test', password: 'wrongPassw0rd1' })).statusCode).toBe(401);
    const ok = await api.post('/v1/auth/login', { email: 'ADA@example.test', password: 'Str0ngPassw0rd' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().user.id).toBe(u.userId);
  });

  it('rotates refresh tokens and detects reuse', async () => {
    const u = await registerUser(env);
    const api = client(env);
    const r1 = await api.post('/v1/auth/refresh', { refreshToken: u.refreshToken });
    expect(r1.statusCode).toBe(200);
    // Replaying the old token revokes the whole family.
    expect((await api.post('/v1/auth/refresh', { refreshToken: u.refreshToken })).statusCode).toBe(401);
    expect((await api.post('/v1/auth/refresh', { refreshToken: r1.json().tokens?.refreshToken ?? r1.json().refreshToken })).statusCode).toBe(401);
  });

  it('password reset invalidates existing sessions', async () => {
    const u = await registerUser(env, { email: 'reset@example.test' });
    const api = client(env);
    expect((await api.post('/v1/auth/forgot-password', { email: 'reset@example.test' })).statusCode).toBe(202);
    const mail = [...env.email.sent].reverse().find((m) => m.to === 'reset@example.test')!;
    const token = mail.text.match(/token[=:\s]+([A-Za-z0-9_-]{20,})/i)?.[1] ?? mail.text.match(/([A-Za-z0-9_-]{32,})/)?.[1];
    expect(token).toBeTruthy();
    const res = await api.post('/v1/auth/reset-password', { token, newPassword: 'N3wPassw0rd!x', confirmPassword: 'N3wPassw0rd!x' });
    expect(res.statusCode, res.body).toBe(200);
    expect((await u.api.get('/v1/me')).statusCode).toBe(401);
  });

  it('validates input with a consistent error shape', async () => {
    const res = await client(env).post('/v1/auth/register', { email: 'not-an-email' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_failed');
  });

  it('publishes an OpenAPI document', async () => {
    const res = await env.app.inject({ method: 'GET', url: '/docs/json' });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json().paths).length).toBeGreaterThan(50);
  });
});
