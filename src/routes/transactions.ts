import { and, desc, eq, gte, ilike, isNull, lt, or, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { collectionAccounts, notifications, splitExecutions, splitRules, transactions, transfers, wallets } from '../db/schema.js';
import {
  CollectionAccountDto,
  ExecutionDto,
  NotificationDto,
  toCollectionAccountDto,
  toExecutionDto,
  toNotificationDto,
  toTransactionDto,
  toWalletDto,
  TRANSACTION_STATUSES,
  TRANSACTION_TYPES,
  TransactionDto,
  WalletDto,
} from '../http/dto.js';
import { requireUser, userOf } from '../http/guards.js';
import { commonErrors, IdParams, Money, Ok, PageQuery, paged } from '../http/schemas.js';
import { maskAccountNumber } from '../lib/crypto.js';
import { addDaysLocal, formatLocalDate, localDateIn, nextExpectedSalaryDate, payCycleOf, startOfLocalDay } from '../lib/dates.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../services/audit.js';
import { balancesOf, getUserAccount, getWalletAccount } from '../services/ledger.js';
import { unsplitReceipts } from '../services/splits.js';
import { buildStatement, receiptPdf, statementCsv, statementPdf } from '../services/statements.js';

const TransactionDetailDto = TransactionDto.extend({
  executionReference: z.string().nullable(),
  ruleName: z.string().nullable(),
  transfer: z
    .object({
      recipientName: z.string(),
      recipientBank: z.string(),
      recipientAccountMasked: z.string(),
      attempts: z.number().int(),
      providerStatus: z.string().nullable(),
      nextStep: z.string().nullable(),
    })
    .nullable(),
});

const DateRange = z.object({
  from: z.iso.date().optional().describe('YYYY-MM-DD (inclusive, user timezone)'),
  to: z.iso.date().optional().describe('YYYY-MM-DD (inclusive, user timezone)'),
});

function parseRange(tz: string, from?: string, to?: string) {
  const toLocal = (s: string) => {
    const [y, m, d] = s.split('-').map(Number);
    return { year: y!, month: m!, day: d! };
  };
  return {
    from: from ? startOfLocalDay(toLocal(from), tz) : undefined,
    to: to ? startOfLocalDay(addDaysLocal(toLocal(to), 1), tz) : undefined,
  };
}

export async function transactionRoutes(app: FastifyInstance, ctx: AppContext) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const auth = requireUser(ctx);
  const sec = [{ bearerAuth: [] }];

  r.get(
    '/transactions',
    {
      preHandler: auth,
      schema: {
        tags: ['Transactions'],
        summary: 'Search and filter transaction history',
        security: sec,
        querystring: PageQuery.extend({
          type: z.enum(TRANSACTION_TYPES).optional(),
          status: z.enum(TRANSACTION_STATUSES).optional(),
          walletId: z.uuid().optional(),
          beneficiaryId: z.uuid().optional(),
          q: z.string().trim().min(1).max(80).optional().describe('Search reference or description'),
        }).extend(DateRange.shape),
        response: { 200: paged(TransactionDto), ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const q = req.query;
      const range = parseRange(user.timezone, q.from, q.to);
      const term = q.q ? `%${q.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%` : undefined;
      const where = and(
        eq(transactions.userId, user.id),
        q.type ? eq(transactions.type, q.type) : undefined,
        q.status ? eq(transactions.status, q.status) : undefined,
        q.walletId ? eq(transactions.walletId, q.walletId) : undefined,
        q.beneficiaryId ? eq(transactions.beneficiaryId, q.beneficiaryId) : undefined,
        range.from ? gte(transactions.createdAt, range.from) : undefined,
        range.to ? lt(transactions.createdAt, range.to) : undefined,
        term ? or(ilike(transactions.reference, term), ilike(transactions.description, term)) : undefined,
      );
      const [items, [count]] = await Promise.all([
        ctx.db.select().from(transactions).where(where).orderBy(desc(transactions.createdAt)).limit(q.pageSize).offset((q.page - 1) * q.pageSize),
        ctx.db.select({ n: sql<number>`count(*)::int` }).from(transactions).where(where),
      ]);
      return { items: items.map(toTransactionDto), page: q.page, pageSize: q.pageSize, total: count?.n ?? 0 };
    },
  );

  async function loadTxn(userId: string, id: string) {
    const [t] = await ctx.db.select().from(transactions).where(and(eq(transactions.id, id), eq(transactions.userId, userId)));
    if (!t) throw notFound('Transaction');
    return t;
  }

  r.get(
    '/transactions/:id',
    {
      preHandler: auth,
      schema: { tags: ['Transactions'], summary: 'Transaction detail', security: sec, params: IdParams, response: { 200: TransactionDetailDto, ...commonErrors } },
    },
    async (req) => {
      const user = userOf(req);
      const t = await loadTxn(user.id, req.params.id);
      const [exec] = t.executionId ? await ctx.db.select({ reference: splitExecutions.reference }).from(splitExecutions).where(eq(splitExecutions.id, t.executionId)) : [];
      const [rule] = t.ruleId ? await ctx.db.select({ name: splitRules.name }).from(splitRules).where(eq(splitRules.id, t.ruleId)) : [];
      const [tr] = t.transferId ? await ctx.db.select().from(transfers).where(eq(transfers.id, t.transferId)) : [];
      const nextStep =
        t.status === 'failed'
          ? 'The money was returned to your salary account. Check the beneficiary details; your next salary split will try again.'
          : t.status === 'retrying'
            ? 'The bank has not confirmed this transfer yet. We are checking with the bank and will only retry if it was not received. No action needed.'
            : t.status === 'pending'
              ? 'Waiting for the bank to confirm.'
              : null;
      return {
        ...toTransactionDto(t),
        executionReference: exec?.reference ?? null,
        ruleName: rule?.name ?? null,
        transfer: tr
          ? {
              recipientName: tr.recipient.accountName,
              recipientBank: tr.recipient.bankName,
              recipientAccountMasked: maskAccountNumber(tr.recipient.accountNumber),
              attempts: tr.attempts,
              providerStatus: tr.providerStatus,
              nextStep,
            }
          : null,
      };
    },
  );

  r.get(
    '/transactions/:id/receipt',
    {
      preHandler: auth,
      schema: {
        tags: ['Transactions'],
        summary: 'Download a PDF receipt (successful transactions)',
        security: sec,
        params: IdParams,
        produces: ['application/pdf'],
        response: { 200: z.any().describe('application/pdf'), ...commonErrors },
      },
    },
    async (req, reply) => {
      const user = userOf(req);
      const t = await loadTxn(user.id, req.params.id);
      if (t.status !== 'success') throw badRequest('receipt_unavailable', 'Receipts are available once a transaction has succeeded.');
      const [tr] = t.transferId ? await ctx.db.select().from(transfers).where(eq(transfers.id, t.transferId)) : [];
      const [exec] = t.executionId ? await ctx.db.select({ reference: splitExecutions.reference }).from(splitExecutions).where(eq(splitExecutions.id, t.executionId)) : [];
      const pdf = await receiptPdf(t, { recipientAccount: tr?.recipient.accountNumber, executionReference: exec?.reference });
      reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `attachment; filename="receipt-${t.reference}.pdf"`);
      return reply.send(pdf);
    },
  );

  r.get(
    '/statements',
    {
      preHandler: auth,
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags: ['Transactions'],
        summary: 'Download an account statement (CSV or PDF)',
        description: 'Defaults to the current month. Totals are computed from the ledger and the response header X-Statement-Reconciled says whether opening + in - out = closing.',
        security: sec,
        querystring: DateRange.extend({ format: z.enum(['csv', 'pdf']).default('csv') }),
        produces: ['text/csv', 'application/pdf'],
        response: { 200: z.any(), ...commonErrors },
      },
    },
    async (req, reply) => {
      const user = userOf(req);
      const today = localDateIn(user.timezone, ctx.now());
      const fromStr = req.query.from ?? formatLocalDate({ ...today, day: 1 });
      const toStr = req.query.to ?? formatLocalDate(today);
      const range = parseRange(user.timezone, fromStr, toStr);
      if (range.from! >= range.to!) throw badRequest('invalid_range', '"from" must be on or before "to".');
      if (range.to!.getTime() - range.from!.getTime() > 400 * 86_400_000) throw badRequest('invalid_range', 'Statements cover at most ~13 months.');
      const s = await buildStatement(ctx, user, range.from!, range.to!);
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'statement.downloaded', { type: 'user', id: user.id }, { from: fromStr, to: toStr, format: req.query.format });
      reply.header('X-Statement-Reconciled', String(s.totals.reconciled));
      const name = `paysplit-statement-${fromStr}-to-${toStr}`;
      if (req.query.format === 'pdf') {
        reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `attachment; filename="${name}.pdf"`);
        return reply.send(await statementPdf(s));
      }
      reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${name}.csv"`);
      return reply.send(statementCsv(s));
    },
  );

  // ------------------------------------------------------------------ dashboard

  r.get(
    '/dashboard',
    {
      preHandler: auth,
      schema: {
        tags: ['Dashboard'],
        summary: 'Overview: salary account, allocations, wallets, upcoming split, prompts',
        description:
          'All balances come from the ledger. salaryReceived counts only confirmed incoming salary; internal wallet allocations are never counted as income. The expected salary date is an estimate, not a confirmation.',
        security: sec,
        response: {
          200: z.object({
            period: z.object({ label: z.string(), from: z.string(), to: z.string() }),
            salaryAccount: CollectionAccountDto,
            salaryReceived: Money.describe('Confirmed salary received in the period'),
            totalAllocated: Money.describe('Successful wallet allocations + settled beneficiary transfers in the period'),
            totalToWallets: Money,
            totalToBeneficiaries: Money,
            totalWalletBalance: Money,
            salaryRemaining: Money.describe('Current salary account balance'),
            pendingTransfersAmount: Money,
            nextExpectedSalaryDate: z.string().nullable(),
            nextExpectedSplitDate: z.string().nullable(),
            salaryStatus: z.enum(['not_configured', 'awaiting', 'received', 'overdue']).describe('For the current pay cycle'),
            runNowAvailable: z.boolean(),
            wallets: z.array(WalletDto),
            recentSplits: z.array(ExecutionDto),
            recentTransactions: z.array(TransactionDto),
            unreadNotifications: z.number().int(),
            prompts: z.array(z.object({ code: z.string(), message: z.string(), action: z.string() })),
          }),
          ...commonErrors,
        },
      },
    },
    async (req) => {
      const user = userOf(req);
      const now = ctx.now();
      const today = localDateIn(user.timezone, now);
      const monthStart = startOfLocalDay({ ...today, day: 1 }, user.timezone);
      const salaryAcct = await getUserAccount(ctx.db, user.id, 'salary', user.currency);
      const [acct] = await ctx.db.select().from(collectionAccounts).where(eq(collectionAccounts.userId, user.id));
      const ws = await ctx.db.select().from(wallets).where(and(eq(wallets.userId, user.id), isNull(wallets.deletedAt)));
      const wAccts = await Promise.all(ws.map((w) => getWalletAccount(ctx.db, user.id, w.id, w.currency)));
      const balances = await balancesOf(ctx.db, [salaryAcct, ...wAccts]);
      const rules = await ctx.db.select({ id: splitRules.id, walletId: splitRules.walletId, status: splitRules.status }).from(splitRules).where(and(eq(splitRules.userId, user.id), isNull(splitRules.deletedAt)));

      const [sums] = await ctx.db
        .select({
          received: sql<string>`coalesce(sum(case when ${transactions.type} = 'salary_credit' and ${transactions.status} = 'success' then ${transactions.amount} else 0 end), 0)`,
          toWallets: sql<string>`coalesce(sum(case when ${transactions.type} = 'wallet_allocation' and ${transactions.status} = 'success' then ${transactions.amount} else 0 end), 0)`,
          toBens: sql<string>`coalesce(sum(case when ${transactions.type} = 'beneficiary_transfer' and ${transactions.status} = 'success' then ${transactions.amount} else 0 end), 0)`,
        })
        .from(transactions)
        .where(and(eq(transactions.userId, user.id), gte(transactions.createdAt, monthStart)));
      const [pending] = await ctx.db
        .select({ amount: sql<string>`coalesce(sum(${transactions.amount}), 0)` })
        .from(transactions)
        .where(and(eq(transactions.userId, user.id), eq(transactions.type, 'beneficiary_transfer'), sql`${transactions.status} in ('pending','retrying')`));
      const recentSplits = await ctx.db.select().from(splitExecutions).where(eq(splitExecutions.userId, user.id)).orderBy(desc(splitExecutions.createdAt)).limit(5);
      const recentTx = await ctx.db.select().from(transactions).where(eq(transactions.userId, user.id)).orderBy(desc(transactions.createdAt)).limit(10);
      const [unread] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(notifications).where(and(eq(notifications.userId, user.id), isNull(notifications.readAt)));

      const received = Number(sums?.received ?? 0);
      const cycle = payCycleOf(user.timezone, now);
      const receivedThisCycle = received > 0;
      let salaryStatus: 'not_configured' | 'awaiting' | 'received' | 'overdue' = 'not_configured';
      let nextSalary: string | null = null;
      if (user.expectedSalaryDay) {
        const next = nextExpectedSalaryDate(user.expectedSalaryDay, user.timezone, now);
        nextSalary = formatLocalDate(next);
        const thisMonthExpected = Math.min(user.expectedSalaryDay, new Date(Date.UTC(today.year, today.month, 0)).getUTCDate());
        salaryStatus = receivedThisCycle ? 'received' : today.day > thisMonthExpected ? 'overdue' : 'awaiting';
      } else if (receivedThisCycle) salaryStatus = 'received';

      const unsplit = user.kycStatus === 'approved' ? await unsplitReceipts(ctx.db, user.id) : [];
      const hasActive = rules.some((x) => x.status === 'active');
      const prompts: { code: string; message: string; action: string }[] = [];
      if (!user.country || !user.phone) prompts.push({ code: 'complete_profile', message: 'Add your country and phone number.', action: 'PATCH /v1/me' });
      if (user.kycStatus !== 'approved') prompts.push({ code: 'kyc_required', message: 'Verify your identity to unlock your salary account and splits.', action: 'GET /v1/kyc' });
      if (user.kycStatus === 'approved' && acct?.status !== 'active') prompts.push({ code: 'salary_account_pending', message: 'Your salary account is being set up.', action: 'GET /v1/salary-account' });
      if (!user.expectedSalaryDay) prompts.push({ code: 'set_salary_date', message: 'Tell us when your salary usually arrives.', action: 'PATCH /v1/me' });
      if (!hasActive) prompts.push({ code: 'create_rules', message: 'Create and activate split rules to automate your salary.', action: 'POST /v1/split-rules' });
      if (salaryStatus === 'overdue') prompts.push({ code: 'salary_overdue', message: 'Your salary has not arrived yet this month. Nothing will be split until it does.', action: 'GET /v1/salary-account' });

      return {
        period: { label: `This month (${cycle})`, from: monthStart.toISOString(), to: now.toISOString() },
        salaryAccount: toCollectionAccountDto(acct, balances.get(salaryAcct) ?? 0, user.currency, user.kycStatus === 'approved'),
        salaryReceived: received,
        totalAllocated: Number(sums?.toWallets ?? 0) + Number(sums?.toBens ?? 0),
        totalToWallets: Number(sums?.toWallets ?? 0),
        totalToBeneficiaries: Number(sums?.toBens ?? 0),
        totalWalletBalance: wAccts.reduce((a, id) => a + (balances.get(id) ?? 0), 0),
        salaryRemaining: balances.get(salaryAcct) ?? 0,
        pendingTransfersAmount: Number(pending?.amount ?? 0),
        nextExpectedSalaryDate: nextSalary,
        nextExpectedSplitDate: hasActive ? nextSalary : null,
        salaryStatus,
        runNowAvailable: hasActive && unsplit.length > 0,
        wallets: ws.map((w, i) => toWalletDto(w, balances.get(wAccts[i]!) ?? 0, rules.find((x) => x.walletId === w.id)?.id ?? null)),
        recentSplits: recentSplits.map(toExecutionDto),
        recentTransactions: recentTx.map(toTransactionDto),
        unreadNotifications: unread?.n ?? 0,
        prompts,
      };
    },
  );

  // ------------------------------------------------------------------ notifications

  r.get(
    '/notifications',
    {
      preHandler: auth,
      schema: {
        tags: ['Notifications'],
        summary: 'In-app notifications',
        security: sec,
        querystring: PageQuery.extend({ unreadOnly: z.coerce.boolean().default(false) }),
        response: { 200: paged(NotificationDto), ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const { page, pageSize, unreadOnly } = req.query;
      const where = and(eq(notifications.userId, user.id), unreadOnly ? isNull(notifications.readAt) : undefined);
      const [items, [count]] = await Promise.all([
        ctx.db.select().from(notifications).where(where).orderBy(desc(notifications.createdAt)).limit(pageSize).offset((page - 1) * pageSize),
        ctx.db.select({ n: sql<number>`count(*)::int` }).from(notifications).where(where),
      ]);
      return { items: items.map(toNotificationDto), page, pageSize, total: count?.n ?? 0 };
    },
  );

  r.post(
    '/notifications/:id/read',
    { preHandler: auth, schema: { tags: ['Notifications'], summary: 'Mark one as read', security: sec, params: IdParams, response: { 200: Ok, ...commonErrors } } },
    async (req) => {
      const user = userOf(req);
      const res = await ctx.db
        .update(notifications)
        .set({ readAt: ctx.now() })
        .where(and(eq(notifications.id, req.params.id), eq(notifications.userId, user.id)))
        .returning({ id: notifications.id });
      if (!res.length) throw notFound('Notification');
      return { ok: true as const };
    },
  );

  r.post(
    '/notifications/read-all',
    { preHandler: auth, schema: { tags: ['Notifications'], summary: 'Mark all as read', security: sec, response: { 200: Ok, ...commonErrors } } },
    async (req) => {
      await ctx.db.update(notifications).set({ readAt: ctx.now() }).where(and(eq(notifications.userId, userOf(req).id), isNull(notifications.readAt)));
      return { ok: true as const };
    },
  );
}
