import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { splitRules, transactions, wallets } from '../db/schema.js';
import { RuleDto, toRuleDto, toTransactionDto, toWalletDto, TransactionDto, WalletDto } from '../http/dto.js';
import { assertKycApproved, requireUser, userOf } from '../http/guards.js';
import { commonErrors, IdempotencyHeader, IdParams, Money, Ok, PageQuery, paged, PositiveMoney, WALLET_CATEGORIES } from '../http/schemas.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../services/audit.js';
import { withIdempotency } from '../services/idempotency.js';
import { balanceOf, balancesOf, getUserAccount, getWalletAccount, lockUser, postEntry } from '../services/ledger.js';
import { newReference } from '../services/references.js';

type UserRow = ReturnType<typeof userOf>;

export async function loadWallet(ctx: AppContext, user: UserRow, id: string) {
  const [w] = await ctx.db.select().from(wallets).where(and(eq(wallets.id, id), eq(wallets.userId, user.id), isNull(wallets.deletedAt)));
  if (!w) throw notFound('Wallet'); // also what another user's wallet looks like: no ownership leak
  return w;
}

async function ruleFor(ctx: AppContext, walletId: string) {
  const [rule] = await ctx.db.select().from(splitRules).where(and(eq(splitRules.walletId, walletId), isNull(splitRules.deletedAt)));
  return rule ?? null;
}

const WalletDetailDto = WalletDto.extend({
  totalAllocated: Money.describe('All successful split allocations into this wallet'),
  totalMovedToSalary: Money.describe('All successful moves back to the salary account'),
  pendingAmount: Money,
  splitRule: RuleDto.nullable(),
  recentActivity: z.array(TransactionDto),
});

export async function walletRoutes(app: FastifyInstance, ctx: AppContext) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const auth = requireUser(ctx);
  const sec = [{ bearerAuth: [] }];

  const WalletBody = z.object({
    name: z.string().trim().min(1).max(60),
    category: z.enum(WALLET_CATEGORIES),
    targetAmount: PositiveMoney.nullable().optional().describe('Optional savings target. Informational: it never locks funds or changes splits.'),
    description: z.string().trim().max(280).nullable().optional(),
  });

  r.get(
    '/wallets',
    { preHandler: auth, schema: { tags: ['Wallets'], summary: 'List wallets with balances', security: sec, response: { 200: z.array(WalletDto), ...commonErrors } } },
    async (req) => {
      const user = userOf(req);
      const ws = await ctx.db.select().from(wallets).where(and(eq(wallets.userId, user.id), isNull(wallets.deletedAt))).orderBy(wallets.createdAt);
      const accountIds = await Promise.all(ws.map((w) => getWalletAccount(ctx.db, user.id, w.id, w.currency)));
      const balances = await balancesOf(ctx.db, accountIds);
      const rules = await ctx.db.select({ id: splitRules.id, walletId: splitRules.walletId }).from(splitRules).where(and(eq(splitRules.userId, user.id), isNull(splitRules.deletedAt)));
      return ws.map((w, i) => toWalletDto(w, balances.get(accountIds[i]!) ?? 0, rules.find((x) => x.walletId === w.id)?.id ?? null));
    },
  );

  r.post(
    '/wallets',
    {
      preHandler: auth,
      schema: {
        tags: ['Wallets'],
        summary: 'Create a wallet',
        description: 'Starts at a zero balance. For "Save Wallet and Create Split Rule", follow with POST /v1/split-rules using this wallet id.',
        security: sec,
        body: WalletBody,
        response: { 201: WalletDto, ...commonErrors },
      },
    },
    async (req, reply) => {
      const user = userOf(req);
      const w = await ctx.db.transaction(async (tx) => {
        const [row] = await tx
          .insert(wallets)
          .values({ userId: user.id, name: req.body.name, category: req.body.category, targetAmount: req.body.targetAmount ?? null, description: req.body.description ?? null, currency: user.currency })
          .returning();
        await getWalletAccount(tx, user.id, row!.id, row!.currency);
        await audit(tx, { type: 'user', id: user.id, ip: req.ip }, 'wallet.created', { type: 'wallet', id: row!.id });
        return row!;
      });
      return reply.status(201).send(toWalletDto(w, 0, null));
    },
  );

  r.get(
    '/wallets/:id',
    {
      preHandler: auth,
      schema: { tags: ['Wallets'], summary: 'Wallet detail, target progress, linked rule and activity', security: sec, params: IdParams, response: { 200: WalletDetailDto, ...commonErrors } },
    },
    async (req) => {
      const user = userOf(req);
      const w = await loadWallet(ctx, user, req.params.id);
      const balance = await balanceOf(ctx.db, await getWalletAccount(ctx.db, user.id, w.id, w.currency));
      const rule = await ruleFor(ctx, w.id);
      const [totals] = await ctx.db
        .select({
          allocated: sql<string>`coalesce(sum(case when ${transactions.type} = 'wallet_allocation' and ${transactions.status} = 'success' then ${transactions.amount} else 0 end), 0)`,
          moved: sql<string>`coalesce(sum(case when ${transactions.type} = 'wallet_to_salary' and ${transactions.status} = 'success' then ${transactions.amount} else 0 end), 0)`,
          pending: sql<string>`coalesce(sum(case when ${transactions.status} in ('pending','retrying') then ${transactions.amount} else 0 end), 0)`,
        })
        .from(transactions)
        .where(eq(transactions.walletId, w.id));
      const recent = await ctx.db.select().from(transactions).where(eq(transactions.walletId, w.id)).orderBy(desc(transactions.createdAt)).limit(10);
      return {
        ...toWalletDto(w, balance, rule?.id ?? null),
        totalAllocated: Number(totals?.allocated ?? 0),
        totalMovedToSalary: Number(totals?.moved ?? 0),
        pendingAmount: Number(totals?.pending ?? 0),
        splitRule: rule ? toRuleDto(rule, w, user.kycStatus === 'approved') : null,
        recentActivity: recent.map(toTransactionDto),
      };
    },
  );

  r.patch(
    '/wallets/:id',
    {
      preHandler: auth,
      schema: {
        tags: ['Wallets'],
        summary: 'Edit a wallet (set targetAmount to null to remove the target)',
        security: sec,
        params: IdParams,
        body: WalletBody.partial(),
        response: { 200: WalletDto, ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const w = await loadWallet(ctx, user, req.params.id);
      const [updated] = await ctx.db
        .update(wallets)
        .set({
          ...(req.body.name !== undefined ? { name: req.body.name } : {}),
          ...(req.body.category !== undefined ? { category: req.body.category } : {}),
          ...(req.body.targetAmount !== undefined ? { targetAmount: req.body.targetAmount } : {}),
          ...(req.body.description !== undefined ? { description: req.body.description } : {}),
          updatedAt: ctx.now(),
        })
        .where(eq(wallets.id, w.id))
        .returning();
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'wallet.updated', { type: 'wallet', id: w.id }, { fields: Object.keys(req.body) });
      const balance = await balanceOf(ctx.db, await getWalletAccount(ctx.db, user.id, w.id, w.currency));
      return toWalletDto(updated!, balance, (await ruleFor(ctx, w.id))?.id ?? null);
    },
  );

  r.delete(
    '/wallets/:id',
    {
      preHandler: auth,
      schema: {
        tags: ['Wallets'],
        summary: 'Remove a wallet',
        description: 'Only an empty wallet can be removed. Its split rule is removed too (never redirected). History is kept.',
        security: sec,
        params: IdParams,
        response: { 200: Ok.extend({ deletedRuleId: z.uuid().nullable() }), ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const w = await loadWallet(ctx, user, req.params.id);
      return ctx.db.transaction(async (tx) => {
        await lockUser(tx, user.id);
        const balance = await balanceOf(tx, await getWalletAccount(tx, user.id, w.id, w.currency));
        if (balance !== 0) throw conflict('wallet_not_empty', 'Move the balance to your salary account before removing this wallet.', { balance });
        const now = ctx.now();
        const [rule] = await tx
          .update(splitRules)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(eq(splitRules.walletId, w.id), isNull(splitRules.deletedAt)))
          .returning({ id: splitRules.id });
        await tx.update(wallets).set({ deletedAt: now, updatedAt: now }).where(eq(wallets.id, w.id));
        await audit(tx, { type: 'user', id: user.id, ip: req.ip }, 'wallet.deleted', { type: 'wallet', id: w.id }, { deletedRuleId: rule?.id ?? null });
        return { ok: true as const, deletedRuleId: rule?.id ?? null };
      });
    },
  );

  r.post(
    '/wallets/:id/move-to-salary',
    {
      preHandler: auth,
      schema: {
        tags: ['Wallets'],
        summary: 'Move to Salary Account',
        description:
          'Internal movement from this wallet back to your salary account (no fee). Requires approved KYC and an Idempotency-Key header; replaying the key returns the original result.',
        security: sec,
        params: IdParams,
        headers: IdempotencyHeader,
        body: z.object({ amount: PositiveMoney }),
        response: { 201: TransactionDto, ...commonErrors },
      },
    },
    async (req, reply) => {
      const user = userOf(req);
      assertKycApproved(user);
      const w = await loadWallet(ctx, user, req.params.id);
      const result = await withIdempotency(ctx, `user:${user.id}:move-to-salary`, req.headers['idempotency-key'], { walletId: w.id, amount: req.body.amount }, async () => {
        const txn = await ctx.db.transaction(async (tx) => {
          await lockUser(tx, user.id);
          const walletAcct = await getWalletAccount(tx, user.id, w.id, w.currency);
          const available = await balanceOf(tx, walletAcct);
          if (req.body.amount > available) {
            throw unprocessable('insufficient_funds', 'Amount exceeds the wallet balance.', { available, requested: req.body.amount });
          }
          const [row] = await tx
            .insert(transactions)
            .values({
              userId: user.id,
              reference: newReference('W2S', ctx.now()),
              type: 'wallet_to_salary',
              status: 'success',
              amount: req.body.amount,
              currency: w.currency,
              description: `Moved from ${w.name} to salary account`,
              sourceLabel: w.name,
              destinationLabel: 'Salary account',
              category: w.category,
              walletId: w.id,
              completedAt: ctx.now(),
            })
            .returning();
          await postEntry(tx, {
            reference: `w2s:${row!.id}`,
            kind: 'wallet_to_salary',
            description: `Wallet ${w.name} -> salary account`,
            currency: w.currency,
            postings: [
              { accountId: walletAcct, direction: 'debit', amount: req.body.amount },
              { accountId: await getUserAccount(tx, user.id, 'salary', w.currency), direction: 'credit', amount: req.body.amount },
            ],
          });
          await audit(tx, { type: 'user', id: user.id, ip: req.ip }, 'wallet.moved_to_salary', { type: 'wallet', id: w.id }, { amount: req.body.amount });
          return row!;
        });
        return { status: 201, body: { transactionId: txn.id } };
      });
      const [txn] = await ctx.db.select().from(transactions).where(eq(transactions.id, result.body.transactionId));
      reply.header('Idempotent-Replayed', String(result.replayed));
      return reply.status(201).send(toTransactionDto(txn!));
    },
  );

  r.get(
    '/wallets/:id/transactions',
    {
      preHandler: auth,
      schema: { tags: ['Wallets'], summary: 'Wallet transaction history', security: sec, params: IdParams, querystring: PageQuery, response: { 200: paged(TransactionDto), ...commonErrors } },
    },
    async (req) => {
      const user = userOf(req);
      const w = await loadWallet(ctx, user, req.params.id);
      const { page, pageSize } = req.query;
      const where = and(eq(transactions.walletId, w.id), eq(transactions.userId, user.id));
      const [items, [count]] = await Promise.all([
        ctx.db.select().from(transactions).where(where).orderBy(desc(transactions.createdAt)).limit(pageSize).offset((page - 1) * pageSize),
        ctx.db.select({ n: sql<number>`count(*)::int` }).from(transactions).where(where),
      ]);
      return { items: items.map(toTransactionDto), page, pageSize, total: count?.n ?? 0 };
    },
  );
}
