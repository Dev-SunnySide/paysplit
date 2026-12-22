import { and, asc, desc, eq, gte, ilike, isNull, lt, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requirePayments, type AppContext } from '../context.js';
import {
  adminPayins,
  admins,
  auditLogs,
  beneficiaries,
  collectionAccounts,
  kycVerifications,
  reconciliationIssues,
  salaryReceipts,
  splitExecutions,
  splitRules,
  transfers,
  users,
  wallets,
} from '../db/schema.js';
import { BeneficiaryDto, ExecutionDetailDto, ExecutionDto, RuleDto, TokenPairDto, toBeneficiaryDto, toExecutionDto, toRuleDto, toWalletDto, WalletDto } from '../http/dto.js';
import { adminOf, requireAdmin } from '../http/guards.js';
import { commonErrors, IdParams, KYC_STATUSES, Money, Ok, PageQuery, paged, PositiveMoney } from '../http/schemas.js';
import { getDummyPasswordHash, hashPassword, verifyPassword } from '../lib/crypto.js';
import { badRequest, conflict, notFound, unauthorized, unprocessable } from '../lib/errors.js';
import { audit } from '../services/audit.js';
import { consumeResetToken, createResetToken, Email, Password } from '../services/auth.js';
import { kickEmails } from '../services/email-outbox.js';
import { balancesOf, getUserAccount, getWalletAccount, trialBalance } from '../services/ledger.js';
import { queueEmail } from '../services/notifications.js';
import { applyAdminPayinUpdate } from '../services/payment-events.js';
import { newReference } from '../services/references.js';
import { issueTokens, revokeAllSessions, revokeRefreshToken, rotateRefreshToken } from '../services/tokens.js';
import { reconcileOpenTransfers } from '../services/transfers.js';
import { reconcileCollectionCredits } from '../services/reconciliation.js';
import { loadExecutionDetail } from './splits.js';

const AdminDto = z.object({ id: z.uuid(), firstName: z.string(), lastName: z.string(), email: z.string(), phone: z.string().nullable() });
const toAdminDto = (a: typeof admins.$inferSelect) => ({ id: a.id, firstName: a.firstName, lastName: a.lastName, email: a.email, phone: a.phone });

const AdminUserRow = z.object({
  id: z.uuid(),
  firstName: z.string(),
  lastName: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
  kycStatus: z.enum(KYC_STATUSES),
  salaryAccountStatus: z.enum(['not_provisioned', 'pending', 'active', 'failed']),
  payinEligible: z.boolean(),
  payinIneligibleReason: z.string().nullable(),
  createdAt: z.date(),
});

const SalaryTxDto = z.object({
  id: z.uuid(),
  userId: z.uuid(),
  userName: z.string(),
  userEmail: z.string(),
  amount: Money,
  currency: z.string(),
  source: z.enum(['virtual_account', 'admin_test_payin']),
  isTest: z.boolean(),
  provider: z.string(),
  providerReference: z.string(),
  payCycle: z.string(),
  receivedAt: z.date(),
  splitStatus: z.string().describe('Status of the split execution, or "not_split"'),
  executionId: z.uuid().nullable(),
});

const PayinDto = z.object({
  id: z.uuid(),
  reference: z.string(),
  userId: z.uuid(),
  userName: z.string(),
  adminId: z.uuid(),
  amount: Money,
  currency: z.string(),
  status: z.enum(['initiated', 'confirmed', 'failed']),
  providerStatus: z.string().nullable(),
  checkoutUrl: z.string().nullable().describe('Complete the test payment here (provider sandbox checkout)'),
  failureReason: z.string().nullable(),
  salaryReceiptId: z.uuid().nullable(),
  createdAt: z.date(),
  confirmedAt: z.date().nullable(),
});

function payinIneligibility(kycStatus: string, acctStatus: string | null | undefined): string | null {
  if (kycStatus !== 'approved') return 'User is not verified (KYC not approved).';
  if (acctStatus !== 'active') return 'User has no provisioned salary account.';
  return null;
}

export async function adminRoutes(app: FastifyInstance, ctx: AppContext) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const auth = requireAdmin(ctx);
  const sec = [{ adminBearerAuth: [] }];
  const meta = (req: { headers: Record<string, unknown>; ip: string }) => ({ userAgent: String(req.headers['user-agent'] ?? ''), ip: req.ip });
  const actor = (req: { ip: string } & Parameters<typeof adminOf>[0]) => ({ type: 'admin' as const, id: adminOf(req).id, ip: req.ip });

  // ------------------------------------------------------------- admin auth

  r.post(
    '/admin/auth/login',
    {
      config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
      schema: {
        tags: ['Admin'],
        summary: 'Admin sign-in',
        body: z.object({ email: Email, password: z.string().min(1).max(128) }),
        response: { 200: z.object({ admin: AdminDto, tokens: TokenPairDto }), ...commonErrors },
      },
    },
    async (req) => {
      const [admin] = await ctx.db.select().from(admins).where(eq(admins.email, req.body.email));
      const ok = await verifyPassword(req.body.password, admin?.passwordHash ?? (await getDummyPasswordHash()));
      if (!admin || !ok) {
        await audit(ctx.db, { type: 'admin', id: admin?.id ?? null, ip: req.ip }, 'admin.login_failed');
        throw unauthorized('Email or password is incorrect', 'invalid_credentials');
      }
      const tokens = await issueTokens(ctx, { type: 'admin', id: admin.id, tokenVersion: admin.tokenVersion }, meta(req));
      await audit(ctx.db, { type: 'admin', id: admin.id, ip: req.ip }, 'admin.login');
      return { admin: toAdminDto(admin), tokens };
    },
  );

  r.post(
    '/admin/auth/refresh',
    { schema: { tags: ['Admin'], summary: 'Rotate admin refresh token', body: z.object({ refreshToken: z.string() }), response: { 200: TokenPairDto, ...commonErrors } } },
    async (req) => {
      const res = await rotateRefreshToken(ctx, req.body.refreshToken, 'admin', meta(req), async (id) => {
        const [a] = await ctx.db.select().from(admins).where(eq(admins.id, id));
        return a ? a.tokenVersion : null;
      });
      if (res.reuseDetected) {
        await audit(ctx.db, { type: 'admin', id: res.subjectId, ip: req.ip }, 'admin.refresh_token_reuse');
        throw unauthorized('Refresh token already used; please sign in again', 'refresh_token_reused');
      }
      return res.pair;
    },
  );

  r.post(
    '/admin/auth/logout',
    { schema: { tags: ['Admin'], summary: 'Admin sign-out', body: z.object({ refreshToken: z.string() }), response: { 200: Ok, ...commonErrors } } },
    async (req) => {
      await revokeRefreshToken(ctx, req.body.refreshToken, 'admin');
      return { ok: true as const };
    },
  );

  r.post(
    '/admin/auth/forgot-password',
    {
      config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
      schema: { tags: ['Admin'], summary: 'Admin forgot password', body: z.object({ email: Email }), response: { 202: z.object({ message: z.string() }), ...commonErrors } },
    },
    async (req, reply) => {
      const [admin] = await ctx.db.select().from(admins).where(eq(admins.email, req.body.email));
      if (admin) {
        const token = await createResetToken(ctx, 'admin', admin.id);
        await queueEmail(ctx.db, {
          dedupeKey: `admin-reset:${admin.id}:${token.slice(0, 12)}`,
          to: admin.email,
          subject: 'Reset your PaySplit admin password',
          text: `Hi ${admin.firstName},\n\nYour admin password reset token (valid 30 minutes):\n\n${token}\n\nSubmit it to POST /v1/admin/auth/reset-password. If you did not request this, alert the security team.\n\n— PaySplit`,
        });
        await audit(ctx.db, { type: 'admin', id: admin.id, ip: req.ip }, 'admin.password_reset_requested');
        kickEmails(ctx);
      }
      return reply.status(202).send({ message: 'If the account exists, a reset email has been sent.' });
    },
  );

  r.post(
    '/admin/auth/reset-password',
    {
      config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
      schema: {
        tags: ['Admin'],
        summary: 'Admin reset password',
        body: z.object({ token: z.string().min(20), newPassword: Password }),
        response: { 200: Ok, ...commonErrors },
      },
    },
    async (req) => {
      const id = await consumeResetToken(ctx, 'admin', req.body.token);
      await ctx.db
        .update(admins)
        .set({ passwordHash: await hashPassword(req.body.newPassword), tokenVersion: sql`${admins.tokenVersion} + 1`, updatedAt: ctx.now() })
        .where(eq(admins.id, id));
      await revokeAllSessions(ctx, 'admin', id);
      await audit(ctx.db, { type: 'admin', id, ip: req.ip }, 'admin.password_reset');
      return { ok: true as const };
    },
  );

  r.get('/admin/me', { preHandler: auth, schema: { tags: ['Admin'], summary: 'Admin profile', security: sec, response: { 200: AdminDto, ...commonErrors } } }, async (req) =>
    toAdminDto(adminOf(req)),
  );

  r.patch(
    '/admin/me',
    {
      preHandler: auth,
      schema: {
        tags: ['Admin'],
        summary: 'Edit admin profile',
        security: sec,
        body: z.object({ firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80), phone: z.string().trim().min(7).max(20).nullable() }).partial(),
        response: { 200: AdminDto, ...commonErrors },
      },
    },
    async (req) => {
      const a = adminOf(req);
      const [updated] = await ctx.db.update(admins).set({ ...req.body, updatedAt: ctx.now() }).where(eq(admins.id, a.id)).returning();
      await audit(ctx.db, actor(req), 'admin.profile_updated', { type: 'admin', id: a.id }, { fields: Object.keys(req.body) });
      return toAdminDto(updated!);
    },
  );

  r.post(
    '/admin/me/password',
    {
      preHandler: auth,
      schema: {
        tags: ['Admin'],
        summary: 'Change admin password',
        security: sec,
        body: z.object({ currentPassword: z.string(), newPassword: Password }),
        response: { 200: Ok, ...commonErrors },
      },
    },
    async (req) => {
      const a = adminOf(req);
      if (!(await verifyPassword(req.body.currentPassword, a.passwordHash))) throw badRequest('invalid_password', 'Current password is incorrect.');
      await ctx.db
        .update(admins)
        .set({ passwordHash: await hashPassword(req.body.newPassword), tokenVersion: sql`${admins.tokenVersion} + 1`, updatedAt: ctx.now() })
        .where(eq(admins.id, a.id));
      await revokeAllSessions(ctx, 'admin', a.id);
      await audit(ctx.db, actor(req), 'admin.password_changed', { type: 'admin', id: a.id });
      return { ok: true as const };
    },
  );

  // ------------------------------------------------------------- overview & users

  r.get(
    '/admin/overview',
    {
      preHandler: auth,
      schema: {
        tags: ['Admin'],
        summary: 'Platform overview',
        security: sec,
        response: {
          200: z.object({
            totalUsers: z.number().int(),
            verifiedUsers: z.number().int(),
            unverifiedUsers: z.number().int(),
            totalSalaryConfirmed: Money.describe('Confirmed live salary receipts'),
            totalTestSalaryConfirmed: Money.describe('Confirmed admin test pay-ins (sandbox)'),
            openTransfers: z.number().int(),
            openReconciliationIssues: z.number().int(),
          }),
          ...commonErrors,
        },
      },
    },
    async () => {
      const [u] = await ctx.db
        .select({ total: sql<number>`count(*)::int`, verified: sql<number>`count(*) filter (where ${users.kycStatus} = 'approved')::int` })
        .from(users);
      const [s] = await ctx.db
        .select({
          live: sql<string>`coalesce(sum(${salaryReceipts.amount}) filter (where not ${salaryReceipts.isTest}), 0)`,
          test: sql<string>`coalesce(sum(${salaryReceipts.amount}) filter (where ${salaryReceipts.isTest}), 0)`,
        })
        .from(salaryReceipts);
      const [t] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(transfers).where(sql`${transfers.status} in ('queued','submitting','pending','unknown')`);
      const [i] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(reconciliationIssues).where(isNull(reconciliationIssues.resolvedAt));
      return {
        totalUsers: u?.total ?? 0,
        verifiedUsers: u?.verified ?? 0,
        unverifiedUsers: (u?.total ?? 0) - (u?.verified ?? 0),
        totalSalaryConfirmed: Number(s?.live ?? 0),
        totalTestSalaryConfirmed: Number(s?.test ?? 0),
        openTransfers: t?.n ?? 0,
        openReconciliationIssues: i?.n ?? 0,
      };
    },
  );

  r.get(
    '/admin/users',
    {
      preHandler: auth,
      schema: {
        tags: ['Admin'],
        summary: 'Search users (with pay-in eligibility)',
        security: sec,
        querystring: PageQuery.extend({ search: z.string().trim().max(80).optional(), kycStatus: z.enum(KYC_STATUSES).optional() }),
        response: { 200: paged(AdminUserRow), ...commonErrors },
      },
    },
    async (req) => {
      const { page, pageSize, search, kycStatus } = req.query;
      const term = search ? `%${search.replace(/[%_\\]/g, (c) => `\\${c}`)}%` : undefined;
      const where = and(
        kycStatus ? eq(users.kycStatus, kycStatus) : undefined,
        term ? or(ilike(users.email, term), ilike(users.firstName, term), ilike(users.lastName, term)) : undefined,
      );
      const rows = await ctx.db
        .select({ u: users, acctStatus: collectionAccounts.status })
        .from(users)
        .leftJoin(collectionAccounts, eq(collectionAccounts.userId, users.id))
        .where(where)
        .orderBy(desc(users.createdAt))
        .limit(pageSize)
        .offset((page - 1) * pageSize);
      const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(users).where(where);
      return {
        items: rows.map(({ u, acctStatus }) => {
          const reason = payinIneligibility(u.kycStatus, acctStatus);
          return {
            id: u.id,
            firstName: u.firstName,
            lastName: u.lastName,
            email: u.email,
            emailVerified: Boolean(u.emailVerifiedAt),
            kycStatus: u.kycStatus as z.infer<typeof AdminUserRow>['kycStatus'],
            salaryAccountStatus: (acctStatus ?? 'not_provisioned') as z.infer<typeof AdminUserRow>['salaryAccountStatus'],
            payinEligible: reason === null,
            payinIneligibleReason: reason,
            createdAt: u.createdAt,
          };
        }),
        page,
        pageSize,
        total: count?.n ?? 0,
      };
    },
  );

  r.get(
    '/admin/users/:id',
    {
      preHandler: auth,
      schema: {
        tags: ['Admin'],
        summary: 'User detail: profile, verification, salary account, destinations, rules, executions',
        security: sec,
        params: IdParams,
        response: {
          200: z.object({
            user: AdminUserRow.extend({ phone: z.string().nullable(), country: z.string().nullable(), expectedSalaryDay: z.number().int().nullable() }),
            verification: z.object({ status: z.string(), idType: z.string().nullable(), idNumberMasked: z.string().nullable(), provider: z.string(), approvedAt: z.date().nullable() }).nullable(),
            salaryAccount: z.object({ status: z.string(), accountNumber: z.string().nullable(), bankName: z.string().nullable(), accountName: z.string().nullable(), balance: Money }).nullable(),
            wallets: z.array(WalletDto),
            beneficiaries: z.array(BeneficiaryDto),
            splitRules: z.array(RuleDto),
            salaryTransactions: z.array(SalaryTxDto),
            executions: z.array(ExecutionDto),
          }),
          ...commonErrors,
        },
      },
    },
    async (req) => {
      const [u] = await ctx.db.select().from(users).where(eq(users.id, req.params.id));
      if (!u) throw notFound('User');
      const [acct] = await ctx.db.select().from(collectionAccounts).where(eq(collectionAccounts.userId, u.id));
      const [kyc] = await ctx.db.select().from(kycVerifications).where(eq(kycVerifications.userId, u.id));
      const ws = await ctx.db.select().from(wallets).where(and(eq(wallets.userId, u.id), isNull(wallets.deletedAt)));
      const bs = await ctx.db.select().from(beneficiaries).where(and(eq(beneficiaries.userId, u.id), isNull(beneficiaries.deletedAt)));
      const rules = await ctx.db.select().from(splitRules).where(and(eq(splitRules.userId, u.id), isNull(splitRules.deletedAt))).orderBy(asc(splitRules.priority), asc(splitRules.createdAt));
      const salaryAcct = await getUserAccount(ctx.db, u.id, 'salary', u.currency);
      const wAccts = await Promise.all(ws.map((w) => getWalletAccount(ctx.db, u.id, w.id, w.currency)));
      const balances = await balancesOf(ctx.db, [salaryAcct, ...wAccts]);
      const execs = await ctx.db.select().from(splitExecutions).where(eq(splitExecutions.userId, u.id)).orderBy(desc(splitExecutions.createdAt)).limit(50);
      const salary = await salaryList(ctx, { userId: u.id, limit: 50, offset: 0 });
      await audit(ctx.db, actor(req), 'admin.user_viewed', { type: 'user', id: u.id });
      const reason = payinIneligibility(u.kycStatus, acct?.status);
      return {
        user: {
          id: u.id,
          firstName: u.firstName,
          lastName: u.lastName,
          email: u.email,
          emailVerified: Boolean(u.emailVerifiedAt),
          kycStatus: u.kycStatus as z.infer<typeof AdminUserRow>['kycStatus'],
          salaryAccountStatus: (acct?.status ?? 'not_provisioned') as z.infer<typeof AdminUserRow>['salaryAccountStatus'],
          payinEligible: reason === null,
          payinIneligibleReason: reason,
          createdAt: u.createdAt,
          phone: u.phone,
          country: u.country,
          expectedSalaryDay: u.expectedSalaryDay,
        },
        verification: kyc
          ? { status: kyc.status, idType: kyc.idType, idNumberMasked: kyc.idNumberLast4 ? `*******${kyc.idNumberLast4}` : null, provider: kyc.provider, approvedAt: kyc.approvedAt }
          : null,
        salaryAccount: acct
          ? { status: acct.status, accountNumber: acct.accountNumber, bankName: acct.bankName, accountName: acct.accountName, balance: balances.get(salaryAcct) ?? 0 }
          : null,
        wallets: ws.map((w, i) => toWalletDto(w, balances.get(wAccts[i]!) ?? 0, rules.find((x) => x.walletId === w.id)?.id ?? null)),
        beneficiaries: bs.map((b) => toBeneficiaryDto(b, rules.find((x) => x.beneficiaryId === b.id)?.id ?? null)),
        splitRules: rules.map((rule) =>
          toRuleDto(rule, ws.find((w) => w.id === rule.walletId) ?? bs.find((b) => b.id === rule.beneficiaryId) ?? null, u.kycStatus === 'approved'),
        ),
        salaryTransactions: salary.items,
        executions: execs.map(toExecutionDto),
      };
    },
  );

  // ------------------------------------------------------------- salary transactions

  r.get(
    '/admin/salary-transactions',
    {
      preHandler: auth,
      schema: {
        tags: ['Admin'],
        summary: 'Platform-wide salary transactions',
        security: sec,
        querystring: PageQuery.extend({
          userId: z.uuid().optional(),
          from: z.iso.date().optional(),
          to: z.iso.date().optional(),
          splitStatus: z.enum(['not_split', 'pending', 'successful', 'partially_completed', 'failed']).optional(),
          isTest: z.enum(['true', 'false']).optional(),
        }),
        response: { 200: paged(SalaryTxDto), ...commonErrors },
      },
    },
    async (req) => {
      const q = req.query;
      const res = await salaryList(ctx, {
        userId: q.userId,
        from: q.from ? new Date(`${q.from}T00:00:00Z`) : undefined,
        to: q.to ? new Date(new Date(`${q.to}T00:00:00Z`).getTime() + 86_400_000) : undefined,
        splitStatus: q.splitStatus,
        isTest: q.isTest === undefined ? undefined : q.isTest === 'true',
        limit: q.pageSize,
        offset: (q.page - 1) * q.pageSize,
      });
      return { items: res.items, page: q.page, pageSize: q.pageSize, total: res.total };
    },
  );

  r.get(
    '/admin/salary-transactions/:id',
    {
      preHandler: auth,
      schema: {
        tags: ['Admin'],
        summary: 'Salary transaction with its split outcome',
        security: sec,
        params: IdParams,
        response: { 200: SalaryTxDto.extend({ sender: z.record(z.string(), z.unknown()).nullable(), execution: ExecutionDetailDto.nullable() }), ...commonErrors },
      },
    },
    async (req) => {
      const res = await salaryList(ctx, { id: req.params.id, limit: 1, offset: 0 });
      const item = res.items[0];
      if (!item) throw notFound('Salary transaction');
      const [receipt] = await ctx.db.select({ sender: salaryReceipts.sender }).from(salaryReceipts).where(eq(salaryReceipts.id, item.id));
      return { ...item, sender: receipt?.sender ?? null, execution: item.executionId ? await loadExecutionDetail(ctx, item.executionId) : null };
    },
  );

  r.get(
    '/admin/executions/:id',
    { preHandler: auth, schema: { tags: ['Admin'], summary: 'Split execution breakdown', security: sec, params: IdParams, response: { 200: ExecutionDetailDto, ...commonErrors } } },
    async (req) => loadExecutionDetail(ctx, req.params.id),
  );

  // ------------------------------------------------------------- test pay-ins (FR-32)

  async function payinView(id: string) {
    const [row] = await ctx.db
      .select({ p: adminPayins, first: users.firstName, last: users.lastName })
      .from(adminPayins)
      .innerJoin(users, eq(users.id, adminPayins.userId))
      .where(eq(adminPayins.id, id));
    if (!row) throw notFound('Pay-in');
    const p = row.p;
    const [exec] = p.salaryReceiptId ? await ctx.db.select({ id: splitExecutions.id }).from(splitExecutions).where(eq(splitExecutions.salaryReceiptId, p.salaryReceiptId)) : [];
    return {
      id: p.id,
      reference: p.reference,
      userId: p.userId,
      userName: `${row.first} ${row.last}`,
      adminId: p.adminId,
      amount: p.amount,
      currency: p.currency,
      status: p.status as z.infer<typeof PayinDto>['status'],
      providerStatus: p.providerStatus,
      checkoutUrl: p.checkoutUrl,
      failureReason: p.failureReason,
      salaryReceiptId: p.salaryReceiptId,
      createdAt: p.createdAt,
      confirmedAt: p.confirmedAt,
      execution: exec ? await loadExecutionDetail(ctx, exec.id) : null,
    };
  }
  const PayinDetailDto = PayinDto.extend({ execution: ExecutionDetailDto.nullable() });

  r.get(
    '/admin/payins/review/:id',
    {
      preHandler: auth,
      schema: {
        tags: ['Admin'],
        summary: "Before a pay-in: the user's salary account and active split rules",
        security: sec,
        params: IdParams,
        response: {
          200: z.object({
            eligible: z.boolean(),
            reason: z.string().nullable(),
            salaryAccount: z.object({ accountNumber: z.string().nullable(), bankName: z.string().nullable(), accountName: z.string().nullable() }).nullable(),
            activeRules: z.array(RuleDto),
          }),
          ...commonErrors,
        },
      },
    },
    async (req) => {
      const [u] = await ctx.db.select().from(users).where(eq(users.id, req.params.id));
      if (!u) throw notFound('User');
      const [acct] = await ctx.db.select().from(collectionAccounts).where(eq(collectionAccounts.userId, u.id));
      const rules = await ctx.db
        .select({ rule: splitRules, w: wallets, b: beneficiaries })
        .from(splitRules)
        .leftJoin(wallets, eq(wallets.id, splitRules.walletId))
        .leftJoin(beneficiaries, eq(beneficiaries.id, splitRules.beneficiaryId))
        .where(and(eq(splitRules.userId, u.id), eq(splitRules.status, 'active'), isNull(splitRules.deletedAt)))
        .orderBy(asc(splitRules.priority), asc(splitRules.createdAt));
      const reason = payinIneligibility(u.kycStatus, acct?.status);
      return {
        eligible: reason === null,
        reason,
        salaryAccount: acct ? { accountNumber: acct.accountNumber, bankName: acct.bankName, accountName: acct.accountName } : null,
        activeRules: rules.map(({ rule, w, b }) => toRuleDto(rule, w ?? b, u.kycStatus === 'approved')),
      };
    },
  );

  r.post(
    '/admin/payins',
    {
      preHandler: auth,
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags: ['Admin'],
        summary: 'Initiate a test salary pay-in for a verified user',
        description:
          'Creates a payment with the provider (sandbox) tagged as a salary pay-in for the user. Complete it at checkoutUrl; the provider then sends payment.succeeded, which credits the salary account and runs the split with the same logic as a real salary. Nothing is shown as successful until the provider confirms. Use POST /admin/payins/{id}/verify to pull the status if a webhook is delayed.',
        security: sec,
        body: z.object({ userId: z.uuid(), amount: PositiveMoney }),
        response: { 201: PayinDetailDto, ...commonErrors },
      },
    },
    async (req, reply) => {
      const payments = requirePayments(ctx);
      const a = adminOf(req);
      const [u] = await ctx.db.select().from(users).where(eq(users.id, req.body.userId));
      if (!u) throw notFound('User');
      const [acct] = await ctx.db.select().from(collectionAccounts).where(eq(collectionAccounts.userId, u.id));
      const reason = payinIneligibility(u.kycStatus, acct?.status);
      if (reason) throw unprocessable('user_not_eligible', reason);
      if (req.body.amount < 100) throw badRequest('amount_too_small', 'Minimum pay-in is 100 minor units.');

      const reference = newReference('PAYIN', ctx.now());
      const [payin] = await ctx.db
        .insert(adminPayins)
        .values({ reference, adminId: a.id, userId: u.id, amount: req.body.amount, currency: u.currency, status: 'initiated' })
        .returning();
      try {
        const { checkoutUrl, payment } = await payments.createCheckoutPayment({
          reference,
          amount: req.body.amount,
          currency: u.currency,
          customer: { email: u.email, name: `${u.firstName} ${u.lastName}` },
          description: `PaySplit test salary pay-in for ${u.firstName} ${u.lastName}`,
          callbackUrl: `${ctx.config.PUBLIC_BASE_URL}/v1/payins/callback`,
          metadata: { purpose: 'salary_test_payin', userId: u.id, payinId: payin!.id },
        });
        await ctx.db.update(adminPayins).set({ checkoutUrl, providerStatus: payment.providerStatus }).where(eq(adminPayins.id, payin!.id));
      } catch (err) {
        await ctx.db
          .update(adminPayins)
          .set({ status: 'failed', failureReason: (err instanceof Error ? err.message : String(err)).slice(0, 500) })
          .where(eq(adminPayins.id, payin!.id));
        throw err;
      }
      await audit(ctx.db, actor(req), 'admin.payin_initiated', { type: 'admin_payin', id: payin!.id }, { userId: u.id, amount: req.body.amount });
      return reply.status(201).send(await payinView(payin!.id));
    },
  );

  r.post(
    '/admin/payins/:id/verify',
    {
      preHandler: auth,
      schema: {
        tags: ['Admin'],
        summary: 'Ask the provider for the pay-in status and apply it',
        security: sec,
        params: IdParams,
        response: { 200: PayinDetailDto, ...commonErrors },
      },
    },
    async (req) => {
      const payments = requirePayments(ctx);
      const [p] = await ctx.db.select().from(adminPayins).where(eq(adminPayins.id, req.params.id));
      if (!p) throw notFound('Pay-in');
      if (p.status === 'confirmed') return payinView(p.id);
      const payment = await payments.verifyPayment(p.reference);
      await applyAdminPayinUpdate(ctx, { ...payment, metadata: { ...payment.metadata, purpose: 'salary_test_payin' } });
      await audit(ctx.db, actor(req), 'admin.payin_verified', { type: 'admin_payin', id: p.id }, { providerStatus: payment.providerStatus });
      return payinView(p.id);
    },
  );

  r.get(
    '/admin/payins',
    {
      preHandler: auth,
      schema: { tags: ['Admin'], summary: 'History of admin-initiated pay-ins', security: sec, querystring: PageQuery, response: { 200: paged(PayinDto), ...commonErrors } },
    },
    async (req) => {
      const { page, pageSize } = req.query;
      const rows = await ctx.db.select({ id: adminPayins.id }).from(adminPayins).orderBy(desc(adminPayins.createdAt)).limit(pageSize).offset((page - 1) * pageSize);
      const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(adminPayins);
      const items = await Promise.all(rows.map(async (x) => {
        const { execution: _e, ...v } = await payinView(x.id);
        return v;
      }));
      return { items, page, pageSize, total: count?.n ?? 0 };
    },
  );

  r.get(
    '/admin/payins/:id',
    { preHandler: auth, schema: { tags: ['Admin'], summary: 'Pay-in run detail and split outcome', security: sec, params: IdParams, response: { 200: PayinDetailDto, ...commonErrors } } },
    async (req) => payinView(req.params.id),
  );

  // ------------------------------------------------------------- audit & reconciliation

  r.get(
    '/admin/audit-logs',
    {
      preHandler: auth,
      schema: {
        tags: ['Admin'],
        summary: 'Audit trail',
        security: sec,
        querystring: PageQuery.extend({ actorType: z.enum(['user', 'admin', 'system', 'provider']).optional(), actorId: z.string().optional(), action: z.string().optional(), targetId: z.string().optional() }),
        response: {
          200: paged(
            z.object({
              id: z.uuid(),
              actorType: z.string(),
              actorId: z.string().nullable(),
              action: z.string(),
              targetType: z.string().nullable(),
              targetId: z.string().nullable(),
              ip: z.string().nullable(),
              metadata: z.record(z.string(), z.unknown()),
              createdAt: z.date(),
            }),
          ),
          ...commonErrors,
        },
      },
    },
    async (req) => {
      const q = req.query;
      const where = and(
        q.actorType ? eq(auditLogs.actorType, q.actorType) : undefined,
        q.actorId ? eq(auditLogs.actorId, q.actorId) : undefined,
        q.action ? eq(auditLogs.action, q.action) : undefined,
        q.targetId ? eq(auditLogs.targetId, q.targetId) : undefined,
      );
      const [items, [count]] = await Promise.all([
        ctx.db.select().from(auditLogs).where(where).orderBy(desc(auditLogs.createdAt)).limit(q.pageSize).offset((q.page - 1) * q.pageSize),
        ctx.db.select({ n: sql<number>`count(*)::int` }).from(auditLogs).where(where),
      ]);
      return { items, page: q.page, pageSize: q.pageSize, total: count?.n ?? 0 };
    },
  );

  const ReconReport = z.object({
    ledger: z.object({ debits: Money, credits: Money, balanced: z.boolean() }),
    transfersByStatus: z.record(z.string(), z.number().int()),
    openIssues: z.array(z.object({ id: z.uuid(), kind: z.string(), subjectType: z.string(), subjectId: z.string(), details: z.record(z.string(), z.unknown()), createdAt: z.date() })),
    provider: z.object({ reachable: z.boolean(), balances: z.array(z.object({ currency: z.string(), available: Money, inTransit: Money })) }),
  });

  async function reconReport(): Promise<z.infer<typeof ReconReport>> {
    const tb = await trialBalance(ctx.db);
    const byStatus = await ctx.db.select({ status: transfers.status, n: sql<number>`count(*)::int` }).from(transfers).groupBy(transfers.status);
    const issues = await ctx.db.select().from(reconciliationIssues).where(isNull(reconciliationIssues.resolvedAt)).orderBy(desc(reconciliationIssues.createdAt)).limit(100);
    let provider = { reachable: false, balances: [] as { currency: string; available: number; inTransit: number }[] };
    try {
      provider = { reachable: true, balances: await requirePayments(ctx).getBalances() };
    } catch {
      /* report as unreachable */
    }
    return {
      ledger: tb,
      transfersByStatus: Object.fromEntries(byStatus.map((x) => [x.status, x.n])),
      openIssues: issues,
      provider,
    };
  }

  r.get(
    '/admin/reconciliation',
    { preHandler: auth, schema: { tags: ['Admin'], summary: 'Reconciliation report', security: sec, response: { 200: ReconReport, ...commonErrors } } },
    async () => reconReport(),
  );

  r.post(
    '/admin/reconciliation/run',
    {
      preHandler: auth,
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        tags: ['Admin'],
        summary: 'Reconcile now: open transfers and collection-account credits against the provider',
        security: sec,
        response: { 200: ReconReport.extend({ transfersChecked: z.number().int(), creditsImported: z.number().int() }), ...commonErrors },
      },
    },
    async (req) => {
      requirePayments(ctx);
      const transfersChecked = await reconcileOpenTransfers(ctx, 200);
      const creditsImported = await reconcileCollectionCredits(ctx, { force: true });
      await audit(ctx.db, actor(req), 'admin.reconciliation_run', undefined, { transfersChecked, creditsImported });
      return { ...(await reconReport()), transfersChecked, creditsImported };
    },
  );

  r.post(
    '/admin/reconciliation/issues/:id/resolve',
    { preHandler: auth, schema: { tags: ['Admin'], summary: 'Mark a reconciliation issue resolved', security: sec, params: IdParams, body: z.object({ note: z.string().max(500) }), response: { 200: Ok, ...commonErrors } } },
    async (req) => {
      const res = await ctx.db
        .update(reconciliationIssues)
        .set({ resolvedAt: ctx.now() })
        .where(and(eq(reconciliationIssues.id, req.params.id), isNull(reconciliationIssues.resolvedAt)))
        .returning({ id: reconciliationIssues.id });
      if (!res.length) throw conflict('not_open', 'Issue not found or already resolved.');
      await audit(ctx.db, actor(req), 'admin.reconciliation_issue_resolved', { type: 'reconciliation_issue', id: req.params.id }, { note: req.body.note });
      return { ok: true as const };
    },
  );
}

async function salaryList(
  ctx: AppContext,
  f: { id?: string; userId?: string; from?: Date; to?: Date; splitStatus?: string; isTest?: boolean; limit: number; offset: number },
) {
  const where = and(
    f.id ? eq(salaryReceipts.id, f.id) : undefined,
    f.userId ? eq(salaryReceipts.userId, f.userId) : undefined,
    f.from ? gte(salaryReceipts.receivedAt, f.from) : undefined,
    f.to ? lt(salaryReceipts.receivedAt, f.to) : undefined,
    f.isTest === undefined ? undefined : eq(salaryReceipts.isTest, f.isTest),
    f.splitStatus === 'not_split' ? isNull(splitExecutions.id) : f.splitStatus ? eq(splitExecutions.status, f.splitStatus) : undefined,
  );
  const rows = await ctx.db
    .select({ s: salaryReceipts, first: users.firstName, last: users.lastName, email: users.email, execId: splitExecutions.id, execStatus: splitExecutions.status })
    .from(salaryReceipts)
    .innerJoin(users, eq(users.id, salaryReceipts.userId))
    .leftJoin(splitExecutions, eq(splitExecutions.salaryReceiptId, salaryReceipts.id))
    .where(where)
    .orderBy(desc(salaryReceipts.receivedAt))
    .limit(f.limit)
    .offset(f.offset);
  const [count] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(salaryReceipts)
    .leftJoin(splitExecutions, eq(splitExecutions.salaryReceiptId, salaryReceipts.id))
    .where(where);
  return {
    total: count?.n ?? 0,
    items: rows.map((x) => ({
      id: x.s.id,
      userId: x.s.userId,
      userName: `${x.first} ${x.last}`,
      userEmail: x.email,
      amount: x.s.amount,
      currency: x.s.currency,
      source: x.s.source as 'virtual_account' | 'admin_test_payin',
      isTest: x.s.isTest,
      provider: x.s.provider,
      providerReference: x.s.providerReference,
      payCycle: x.s.payCycle,
      receivedAt: x.s.receivedAt,
      splitStatus: x.execStatus ?? 'not_split',
      executionId: x.execId,
    })),
  };
}
