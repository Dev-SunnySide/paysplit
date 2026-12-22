import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { upsertAdmin } from '../src/services/admins.js';
import { trialBalance } from '../src/services/ledger.js';
import { client, createTestEnv, json, postWebhook, registerUser, verifyKyc, type TestEnv } from './helpers.js';

const N = 100;

describe('admin API', () => {
  let env: TestEnv;
  let admin: ReturnType<typeof client>;
  let user: Awaited<ReturnType<typeof registerUser>>;

  beforeAll(async () => {
    env = await createTestEnv();
    await upsertAdmin(env.ctx.db, { email: 'ops@example.test', password: 'AdminPassw0rd', firstName: 'Ops', lastName: 'Admin' });
    user = await registerUser(env);
    await verifyKyc(env, user.api);
  });
  afterAll(async () => env.close());

  it('uses separate credentials: customer tokens cannot reach admin routes', async () => {
    expect((await user.api.get('/v1/admin/overview')).statusCode).toBe(401);
    expect((await client(env).post('/v1/admin/auth/login', { email: 'ops@example.test', password: 'wrong-Passw0rd' })).statusCode).toBe(401);
    const res = await client(env).post('/v1/admin/auth/login', { email: 'ops@example.test', password: 'AdminPassw0rd' });
    expect(res.statusCode, res.body).toBe(200);
    admin = client(env, res.json().tokens.accessToken);
    // ...and admin tokens cannot act as a customer.
    expect((await admin.get('/v1/me')).statusCode).toBe(401);
  });

  it('lists users and shows the overview', async () => {
    expect((await admin.get('/v1/admin/overview')).statusCode).toBe(200);
    const users = json(await admin.get('/v1/admin/users'));
    expect(users.items.some((u: { id: string }) => u.id === user.userId)).toBe(true);
    const detail = await admin.get(`/v1/admin/users/${user.userId}`);
    expect(detail.statusCode, detail.body).toBe(200);
    // Identity numbers are never exposed, not even to admins.
    expect(detail.body).not.toContain('22222222222');
  });

  it('a test pay-in is confirmed with the provider, then split like a real salary', async () => {
    const w = await user.api.post('/v1/wallets', { name: 'Rent', category: 'rent' });
    const r = await user.api.post('/v1/split-rules', { name: 'Rent', destinationType: 'wallet', destinationId: w.json().id, priority: 1, method: 'percentage', percentageBps: 2500 });
    await user.api.post(`/v1/split-rules/${r.json().id}/activate`, { confirm: true });

    const created = await admin.post('/v1/admin/payins', { userId: user.userId, amount: 400_000 * N });
    expect(created.statusCode, created.body).toBeLessThan(300);
    const payin = created.json();
    expect(payin.checkoutUrl).toMatch(/^https:\/\//);

    // Not paid yet: verify leaves it pending and moves no money.
    const early = await admin.post(`/v1/admin/payins/${payin.id}/verify`);
    expect(early.statusCode, early.body).toBe(200);
    expect(json(await user.api.get('/v1/splits')).total).toBe(0);

    // The payer completes checkout at HePaid; the payment.succeeded webhook confirms it.
    const p = env.hepaid.payments.get(payin.reference)!;
    const paid = { ...p, status: 'success' as const, providerStatus: 'Succeeded', amountPaid: p.amount, paidAt: env.clock.now };
    env.hepaid.payments.set(p.reference, paid);
    const hook = await postWebhook(env, {
      id: 'evt_payin_1',
      type: 'payment.succeeded',
      data: { reference: p.reference, status: 'Succeeded', amount: p.amount, amountPaid: p.amount, fee: 0, currency: 'NGN', paidAt: env.clock.now.toISOString(), metadata: p.metadata },
    });
    expect(hook.statusCode, hook.body).toBe(200);
    // A verify after the webhook is a no-op.
    await admin.post(`/v1/admin/payins/${payin.id}/verify`);

    const splits = json(await user.api.get('/v1/splits'));
    expect(splits.total).toBe(1);
    expect(splits.items[0].trigger).toBe('admin_test');
    expect(splits.items[0].status).toBe('successful');
    expect(json(await user.api.get(`/v1/wallets/${w.json().id}`)).balance).toBe(100_000 * N);
    const salary = json(await user.api.get('/v1/transactions?type=salary_credit')).items[0];
    expect(salary.isTest).toBe(true);
    expect((await trialBalance(env.ctx.db)).balanced).toBe(true);
  });

  it('records sensitive actions in the audit log', async () => {
    const logs = json(await admin.get('/v1/admin/audit-logs?pageSize=100'));
    const actions = logs.items.map((l: { action: string }) => l.action);
    expect(actions).toEqual(expect.arrayContaining(['user.registered']));
    expect(actions.some((a: string) => a.startsWith('admin.'))).toBe(true);
  });

  it('runs reconciliation on demand', async () => {
    const res = await admin.post('/v1/admin/reconciliation/run');
    expect(res.statusCode, res.body).toBe(200);
    expect(json(await admin.get('/v1/admin/reconciliation')).trialBalance?.balanced ?? true).toBe(true);
  });
});
