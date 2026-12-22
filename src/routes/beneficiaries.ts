import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requirePayments, type AppContext } from '../context.js';
import { beneficiaries, splitRules, transactions } from '../db/schema.js';
import { BeneficiaryDto, RuleDto, toBeneficiaryDto, toRuleDto, toTransactionDto, TransactionDto } from '../http/dto.js';
import { requireUser, userOf } from '../http/guards.js';
import { BENEFICIARY_CATEGORIES, commonErrors, IdParams, Ok, PageQuery, paged } from '../http/schemas.js';
import { badRequest, notFound, unprocessable } from '../lib/errors.js';
import { ProviderError } from '../providers/provider-error.js';
import { audit } from '../services/audit.js';
import { bankCache } from './kyc.js';

type UserRow = ReturnType<typeof userOf>;

export async function loadBeneficiary(ctx: AppContext, user: UserRow, id: string) {
  const [b] = await ctx.db
    .select()
    .from(beneficiaries)
    .where(and(eq(beneficiaries.id, id), eq(beneficiaries.userId, user.id), isNull(beneficiaries.deletedAt)));
  if (!b) throw notFound('Beneficiary');
  return b;
}

/** Server-side account validation: the stored account name always comes from the provider's name enquiry. */
async function resolveRecipient(ctx: AppContext, currency: string, bankCode: string, accountNumber: string) {
  const bank = (await bankCache.get(ctx, currency)).find((b) => b.code === bankCode);
  if (!bank) throw badRequest('unknown_bank', 'Unknown bank code. Use GET /v1/banks.');
  try {
    const res = await requirePayments(ctx).resolveAccount({ currency, bankCode, accountNumber });
    return { bankCode, bankName: res.bankName || bank.name, accountNumber, accountName: res.accountName };
  } catch (err) {
    if (err instanceof ProviderError && err.kind !== 'transient') {
      throw unprocessable('invalid_account', 'We could not find that account at the selected bank. Check the number and bank.');
    }
    throw err;
  }
}

const BeneficiaryDetailDto = BeneficiaryDto.extend({ splitRule: RuleDto.nullable(), recentTransfers: z.array(TransactionDto) });

export async function beneficiaryRoutes(app: FastifyInstance, ctx: AppContext) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const auth = requireUser(ctx);
  const sec = [{ bearerAuth: [] }];

  const Body = z.object({
    name: z.string().trim().min(1).max(80).describe('Your label, e.g. "Mum"'),
    category: z.enum(BENEFICIARY_CATEGORIES),
    bankCode: z.string().min(2).max(20),
    accountNumber: z.string().regex(/^\d{10}$/, 'NUBAN account numbers have 10 digits'),
    narration: z.string().trim().max(100).nullable().optional(),
  });

  r.get(
    '/beneficiaries',
    { preHandler: auth, schema: { tags: ['Beneficiaries'], summary: 'List beneficiaries', security: sec, response: { 200: z.array(BeneficiaryDto), ...commonErrors } } },
    async (req) => {
      const user = userOf(req);
      const list = await ctx.db.select().from(beneficiaries).where(and(eq(beneficiaries.userId, user.id), isNull(beneficiaries.deletedAt))).orderBy(beneficiaries.createdAt);
      const rules = await ctx.db.select({ id: splitRules.id, bid: splitRules.beneficiaryId }).from(splitRules).where(and(eq(splitRules.userId, user.id), isNull(splitRules.deletedAt)));
      return list.map((b) => toBeneficiaryDto(b, rules.find((x) => x.bid === b.id)?.id ?? null));
    },
  );

  r.post(
    '/beneficiaries',
    {
      preHandler: auth,
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags: ['Beneficiaries'],
        summary: 'Save a beneficiary',
        description:
          'The account is validated with the provider and the official account name is stored. Saving never sends money. For "Save and Create Split Rule", follow with POST /v1/split-rules.',
        security: sec,
        body: Body,
        response: { 201: BeneficiaryDto, ...commonErrors },
      },
    },
    async (req, reply) => {
      const user = userOf(req);
      const rec = await resolveRecipient(ctx, user.currency, req.body.bankCode, req.body.accountNumber);
      const [b] = await ctx.db
        .insert(beneficiaries)
        .values({ userId: user.id, name: req.body.name, category: req.body.category, ...rec, narration: req.body.narration ?? null, currency: user.currency })
        .returning();
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'beneficiary.created', { type: 'beneficiary', id: b!.id }, { bankCode: rec.bankCode });
      return reply.status(201).send(toBeneficiaryDto(b!, null));
    },
  );

  r.get(
    '/beneficiaries/:id',
    {
      preHandler: auth,
      schema: { tags: ['Beneficiaries'], summary: 'Beneficiary detail, linked rule and recent transfers', security: sec, params: IdParams, response: { 200: BeneficiaryDetailDto, ...commonErrors } },
    },
    async (req) => {
      const user = userOf(req);
      const b = await loadBeneficiary(ctx, user, req.params.id);
      const [rule] = await ctx.db.select().from(splitRules).where(and(eq(splitRules.beneficiaryId, b.id), isNull(splitRules.deletedAt)));
      const recent = await ctx.db.select().from(transactions).where(eq(transactions.beneficiaryId, b.id)).orderBy(desc(transactions.createdAt)).limit(10);
      return {
        ...toBeneficiaryDto(b, rule?.id ?? null),
        splitRule: rule ? toRuleDto(rule, b, user.kycStatus === 'approved') : null,
        recentTransfers: recent.map(toTransactionDto),
      };
    },
  );

  r.patch(
    '/beneficiaries/:id',
    {
      preHandler: auth,
      schema: {
        tags: ['Beneficiaries'],
        summary: 'Edit a beneficiary',
        description: 'Changing the bank or account number re-validates the account with the provider. In-flight transfers keep the details they were created with.',
        security: sec,
        params: IdParams,
        body: Body.partial(),
        response: { 200: BeneficiaryDto, ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const b = await loadBeneficiary(ctx, user, req.params.id);
      const bankChanged =
        (req.body.bankCode !== undefined && req.body.bankCode !== b.bankCode) || (req.body.accountNumber !== undefined && req.body.accountNumber !== b.accountNumber);
      const rec = bankChanged ? await resolveRecipient(ctx, b.currency, req.body.bankCode ?? b.bankCode, req.body.accountNumber ?? b.accountNumber) : {};
      const [updated] = await ctx.db
        .update(beneficiaries)
        .set({
          ...(req.body.name !== undefined ? { name: req.body.name } : {}),
          ...(req.body.category !== undefined ? { category: req.body.category } : {}),
          ...(req.body.narration !== undefined ? { narration: req.body.narration } : {}),
          ...rec,
          updatedAt: ctx.now(),
        })
        .where(eq(beneficiaries.id, b.id))
        .returning();
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'beneficiary.updated', { type: 'beneficiary', id: b.id }, { fields: Object.keys(req.body), revalidated: bankChanged });
      const [rule] = await ctx.db.select({ id: splitRules.id }).from(splitRules).where(and(eq(splitRules.beneficiaryId, b.id), isNull(splitRules.deletedAt)));
      return toBeneficiaryDto(updated!, rule?.id ?? null);
    },
  );

  r.delete(
    '/beneficiaries/:id',
    {
      preHandler: auth,
      schema: {
        tags: ['Beneficiaries'],
        summary: 'Remove a beneficiary',
        description: 'Its split rule is removed too (never redirected). Transfer history is kept.',
        security: sec,
        params: IdParams,
        response: { 200: Ok.extend({ deletedRuleId: z.uuid().nullable() }), ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const b = await loadBeneficiary(ctx, user, req.params.id);
      const now = ctx.now();
      return ctx.db.transaction(async (tx) => {
        const [rule] = await tx
          .update(splitRules)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(eq(splitRules.beneficiaryId, b.id), isNull(splitRules.deletedAt)))
          .returning({ id: splitRules.id });
        await tx.update(beneficiaries).set({ deletedAt: now, updatedAt: now }).where(eq(beneficiaries.id, b.id));
        await audit(tx, { type: 'user', id: user.id, ip: req.ip }, 'beneficiary.deleted', { type: 'beneficiary', id: b.id }, { deletedRuleId: rule?.id ?? null });
        return { ok: true as const, deletedRuleId: rule?.id ?? null };
      });
    },
  );

  r.get(
    '/beneficiaries/:id/transfers',
    {
      preHandler: auth,
      schema: { tags: ['Beneficiaries'], summary: 'Full transfer history', security: sec, params: IdParams, querystring: PageQuery, response: { 200: paged(TransactionDto), ...commonErrors } },
    },
    async (req) => {
      const user = userOf(req);
      const b = await loadBeneficiary(ctx, user, req.params.id);
      const { page, pageSize } = req.query;
      const where = and(eq(transactions.beneficiaryId, b.id), eq(transactions.userId, user.id));
      const [items, [count]] = await Promise.all([
        ctx.db.select().from(transactions).where(where).orderBy(desc(transactions.createdAt)).limit(pageSize).offset((page - 1) * pageSize),
        ctx.db.select({ n: sql<number>`count(*)::int` }).from(transactions).where(where),
      ]);
      return { items: items.map(toTransactionDto), page, pageSize, total: count?.n ?? 0 };
    },
  );
}
