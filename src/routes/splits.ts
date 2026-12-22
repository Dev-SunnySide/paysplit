import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { splitAllocations, splitExecutions } from '../db/schema.js';
import { ExecutionDetailDto, ExecutionDto, toAllocationDto, toExecutionDto } from '../http/dto.js';
import { assertKycApproved, requireUser, userOf } from '../http/guards.js';
import { commonErrors, IdempotencyHeader, IdParams, Money, PageQuery, paged } from '../http/schemas.js';
import { conflict, notFound } from '../lib/errors.js';
import { withIdempotency } from '../services/idempotency.js';
import { balanceOf, getUserAccount } from '../services/ledger.js';
import { previewPlan, runNow, skipMessage, unsplitReceipts } from '../services/splits.js';
import { dispatchTransfer } from '../services/transfers.js';

export async function loadExecutionDetail(ctx: AppContext, executionId: string, userId?: string) {
  const [e] = await ctx.db
    .select()
    .from(splitExecutions)
    .where(and(eq(splitExecutions.id, executionId), userId ? eq(splitExecutions.userId, userId) : undefined));
  if (!e) throw notFound('Split execution');
  const allocs = await ctx.db.select().from(splitAllocations).where(eq(splitAllocations.executionId, e.id)).orderBy(asc(splitAllocations.position));
  return { ...toExecutionDto(e), allocations: allocs.map(toAllocationDto) };
}

const RunNowPreview = z.object({
  eligible: z.boolean(),
  reason: z.string().nullable().describe('Why Run Now is unavailable, when it is'),
  unsplitSalaryCount: z.number().int(),
  unsplitSalaryTotal: Money,
  salaryAccountBalance: Money,
  preview: z
    .object({
      salaryReceiptId: z.uuid(),
      salaryAmount: Money,
      availableAmount: Money,
      totalToWallets: Money,
      totalToBeneficiaries: Money,
      remainingAmount: Money,
      allocations: z.array(
        z.object({
          ruleId: z.uuid(),
          ruleName: z.string(),
          destinationType: z.enum(['wallet', 'beneficiary']),
          requestedAmount: Money,
          allocatedAmount: Money,
          outcome: z.enum(['allocate', 'skip']),
          skipMessage: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
});

export async function splitRoutes(app: FastifyInstance, ctx: AppContext) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const auth = requireUser(ctx);
  const sec = [{ bearerAuth: [] }];

  r.get(
    '/splits',
    {
      preHandler: auth,
      schema: {
        tags: ['Splits'],
        summary: 'Split history (one entry per execution)',
        security: sec,
        querystring: PageQuery.extend({ status: z.enum(['pending', 'successful', 'partially_completed', 'failed']).optional() }),
        response: { 200: paged(ExecutionDto), ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const { page, pageSize, status } = req.query;
      const where = and(eq(splitExecutions.userId, user.id), status ? eq(splitExecutions.status, status) : undefined);
      const [items, [count]] = await Promise.all([
        ctx.db.select().from(splitExecutions).where(where).orderBy(desc(splitExecutions.createdAt)).limit(pageSize).offset((page - 1) * pageSize),
        ctx.db.select({ n: sql<number>`count(*)::int` }).from(splitExecutions).where(where),
      ]);
      return { items: items.map(toExecutionDto), page, pageSize, total: count?.n ?? 0 };
    },
  );

  r.get(
    '/splits/run-now/preview',
    {
      preHandler: auth,
      schema: {
        tags: ['Splits'],
        summary: 'Review what Run Now would do before confirming',
        description: 'Run Now only splits confirmed salary payments that have never been split. Funds already allocated or committed to pending transfers are never allocated again.',
        security: sec,
        response: { 200: RunNowPreview, ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const receipts = await unsplitReceipts(ctx.db, user.id);
      const balance = await balanceOf(ctx.db, await getUserAccount(ctx.db, user.id, 'salary', user.currency));
      const base = {
        unsplitSalaryCount: receipts.length,
        unsplitSalaryTotal: receipts.reduce((a, x) => a + x.amount, 0),
        salaryAccountBalance: balance,
      };
      if (user.kycStatus !== 'approved') return { ...base, eligible: false, reason: 'Identity verification is required.', preview: null };
      const first = receipts[0];
      if (!first) return { ...base, eligible: false, reason: 'There is no confirmed salary that has not already been split.', preview: null };
      const available = Math.min(first.amount, balance);
      const { plan, rules } = await previewPlan(ctx, user, first.amount, available);
      if (rules.length === 0) return { ...base, eligible: false, reason: 'You have no active split rules.', preview: null };
      const names = new Map(rules.map((x) => [x.id, x.name]));
      return {
        ...base,
        eligible: true,
        reason: null,
        preview: {
          salaryReceiptId: first.id,
          salaryAmount: first.amount,
          availableAmount: available,
          totalToWallets: plan.totalToWallets,
          totalToBeneficiaries: plan.totalToBeneficiaries,
          remainingAmount: plan.remainingAmount,
          allocations: plan.allocations.map((a) => ({
            ruleId: a.ruleId,
            ruleName: names.get(a.ruleId)!,
            destinationType: a.destinationType,
            requestedAmount: a.requestedAmount,
            allocatedAmount: a.allocatedAmount,
            outcome: a.outcome,
            skipMessage: skipMessage(a.skipReason),
          })),
        },
      };
    },
  );

  r.post(
    '/splits/run-now',
    {
      preHandler: auth,
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        tags: ['Splits'],
        summary: 'Run Now: split eligible, unallocated salary immediately',
        description:
          'Requires approved KYC and an Idempotency-Key. Each salary payment can be split only once, whether automatically or manually, so repeating Run Now never allocates the same funds twice. Returns each execution with successful, pending, failed and skipped allocations.',
        security: sec,
        headers: IdempotencyHeader,
        response: { 200: z.object({ executions: z.array(ExecutionDetailDto) }), ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      assertKycApproved(user);
      const result = await withIdempotency(ctx, `user:${user.id}:run-now`, req.headers['idempotency-key'], {}, async () => {
        const results = await runNow(ctx, user);
        const executed = results.flatMap((x) => (x.result.outcome === 'executed' ? [x.result] : []));
        if (executed.length === 0) {
          const reason = results[0]?.result.outcome === 'blocked' ? results[0].result.reason : 'nothing_to_split';
          throw conflict(
            'nothing_to_split',
            reason === 'no_active_rules' ? 'You have no active split rules.' : 'There is no eligible salary that has not already been split.',
            { reason },
          );
        }
        // Submit transfers now so the response shows the latest status (pending if the bank is slow).
        for (const e of executed) for (const id of e.transferIds) await dispatchTransfer(ctx, id);
        return { status: 200, body: { executionIds: executed.map((e) => e.executionId) } };
      });
      const executions = await Promise.all(result.body.executionIds.map((id) => loadExecutionDetail(ctx, id, user.id)));
      return { executions };
    },
  );

  r.get(
    '/splits/:id',
    {
      preHandler: auth,
      schema: {
        tags: ['Splits'],
        summary: 'Execution breakdown per rule',
        description: 'Each allocation keeps a snapshot of the rule and destination as they were at execution time.',
        security: sec,
        params: IdParams,
        response: { 200: ExecutionDetailDto, ...commonErrors },
      },
    },
    async (req) => loadExecutionDetail(ctx, req.params.id, userOf(req).id),
  );
}
