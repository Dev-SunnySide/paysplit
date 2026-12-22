import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { collectionAccounts } from '../db/schema.js';
import { CollectionAccountDto, toCollectionAccountDto } from '../http/dto.js';
import { assertKycApproved, requireUser, userOf } from '../http/guards.js';
import { commonErrors, KYC_STATUSES } from '../http/schemas.js';
import { requirePayments } from '../context.js';
import { badRequest } from '../lib/errors.js';
import { provisionCollectionAccount } from '../services/collection-accounts.js';
import { getKyc, kycView, submitIdentity, submitLiveness } from '../services/kyc.js';
import { balanceOf, getUserAccount } from '../services/ledger.js';

const KycDto = z.object({
  status: z.enum(KYC_STATUSES),
  country: z.string().nullable(),
  provider: z.string().nullable(),
  supportedIdTypes: z.array(z.enum(['BVN', 'NIN'])),
  livenessRequired: z.boolean(),
  idType: z.enum(['BVN', 'NIN']).nullable(),
  idNumberMasked: z.string().nullable(),
  identityStatus: z.enum(['not_started', 'passed', 'failed']),
  livenessStatus: z.enum(['not_started', 'passed', 'failed']),
  identityAttemptsRemaining: z.number().int(),
  livenessAttemptsRemaining: z.number().int(),
  failureReason: z.string().nullable(),
  approvedAt: z.date().nullable(),
  nextStep: z.object({ action: z.string(), description: z.string() }).nullable(),
});

export async function kycRoutes(app: FastifyInstance, ctx: AppContext) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const auth = requireUser(ctx);
  const sec = [{ bearerAuth: [] }];
  const view = (v: ReturnType<typeof kycView>) => v as z.infer<typeof KycDto>;

  r.get(
    '/kyc',
    { preHandler: auth, schema: { tags: ['KYC'], summary: 'Verification status and next step', security: sec, response: { 200: KycDto, ...commonErrors } } },
    async (req) => {
      const user = userOf(req);
      return view(kycView(ctx, user, await getKyc(ctx, user.id)));
    },
  );

  r.post(
    '/kyc/identity',
    {
      preHandler: auth,
      config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
      schema: {
        tags: ['KYC'],
        summary: 'Step 1: verify BVN or NIN',
        description:
          'Nigeria: choose BVN or NIN (only one is needed). The name on the record must match your profile name. Sandbox test values: BVN 22222222222, NIN 70123456789.',
        security: sec,
        body: z.object({ idType: z.enum(['BVN', 'NIN']), idNumber: z.string().regex(/^\d{11}$/, 'Must be 11 digits') }),
        response: { 200: KycDto, ...commonErrors },
      },
    },
    async (req) => view(await submitIdentity(ctx, userOf(req), req.body, { type: 'user', id: userOf(req).id, ip: req.ip })),
  );

  r.post(
    '/kyc/liveness',
    {
      preHandler: auth,
      bodyLimit: 6 * 1024 * 1024,
      config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
      schema: {
        tags: ['KYC'],
        summary: 'Step 2: liveness selfie',
        description:
          'Send a JPEG/PNG selfie as base64 (a data: URL prefix is accepted). Checks liveness and matches the face against the BVN/NIN photo. Approval unlocks financial features and creates your salary account.',
        security: sec,
        body: z.object({ selfieImage: z.string().min(1000).max(6_000_000) }),
        response: { 200: KycDto, ...commonErrors },
      },
    },
    async (req) => view(await submitLiveness(ctx, userOf(req), req.body, { type: 'user', id: userOf(req).id, ip: req.ip })),
  );

  // ------------------------------------------------------------- salary collection account

  r.get(
    '/salary-account',
    {
      preHandler: auth,
      schema: {
        tags: ['Salary account'],
        summary: 'Dedicated salary account details and balance',
        description: 'Share accountNumber/bankName/accountName with your employer. Balance is the salary remaining after splits.',
        security: sec,
        response: { 200: CollectionAccountDto, ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const [acct] = await ctx.db.select().from(collectionAccounts).where(eq(collectionAccounts.userId, user.id));
      const balance = await balanceOf(ctx.db, await getUserAccount(ctx.db, user.id, 'salary', user.currency));
      return toCollectionAccountDto(acct, balance, user.currency, user.kycStatus === 'approved');
    },
  );

  r.post(
    '/salary-account/provision',
    {
      preHandler: auth,
      config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
      schema: {
        tags: ['Salary account'],
        summary: 'Create (or retry creating) the salary account',
        description: 'Normally automatic after KYC approval. Safe to call repeatedly.',
        security: sec,
        response: { 200: CollectionAccountDto, ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      assertKycApproved(user);
      requirePayments(ctx);
      const acct = await provisionCollectionAccount(ctx, user.id);
      const balance = await balanceOf(ctx.db, await getUserAccount(ctx.db, user.id, 'salary', user.currency));
      return toCollectionAccountDto(acct ?? undefined, balance, user.currency, true);
    },
  );

  // ------------------------------------------------------------- banks

  r.get(
    '/banks',
    {
      preHandler: auth,
      schema: {
        tags: ['Banks'],
        summary: 'Supported banks',
        security: sec,
        querystring: z.object({ currency: z.string().length(3).default('NGN') }),
        response: { 200: z.array(z.object({ code: z.string(), name: z.string() })), ...commonErrors },
      },
    },
    async (req) => bankCache.get(ctx, req.query.currency),
  );

  r.get(
    '/banks/resolve',
    {
      preHandler: auth,
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags: ['Banks'],
        summary: 'Look up the account name for a bank account',
        description: 'Show the returned accountName to the user for confirmation before saving a beneficiary.',
        security: sec,
        querystring: z.object({ bankCode: z.string().min(2).max(20), accountNumber: z.string().regex(/^\d{10}$/), currency: z.string().length(3).default('NGN') }),
        response: { 200: z.object({ bankCode: z.string(), bankName: z.string(), accountNumber: z.string(), accountName: z.string() }), ...commonErrors },
      },
    },
    async (req) => {
      const banks = await bankCache.get(ctx, req.query.currency);
      const bank = banks.find((b) => b.code === req.query.bankCode);
      if (!bank) throw badRequest('unknown_bank', 'Unknown bank code.');
      const res = await requirePayments(ctx).resolveAccount(req.query);
      return { ...res, bankName: res.bankName || bank.name };
    },
  );
}

/** Banks change rarely; cache for an hour to avoid hammering the provider. */
export const bankCache = {
  data: new Map<string, { at: number; banks: { code: string; name: string }[] }>(),
  async get(ctx: AppContext, currency: string) {
    const hit = this.data.get(currency);
    if (hit && ctx.now().getTime() - hit.at < 3_600_000) return hit.banks;
    const banks = await requirePayments(ctx).listBanks(currency);
    this.data.set(currency, { at: ctx.now().getTime(), banks });
    return banks;
  },
};
