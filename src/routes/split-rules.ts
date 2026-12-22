import { and, desc, eq, isNull, ne } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { beneficiaries, splitAllocations, splitExecutions, splitRules, wallets } from '../db/schema.js';
import { requestedAmountFor, sortRulesForExecution } from '../domain/split-engine.js';
import { RuleDto, toRuleDto } from '../http/dto.js';
import { assertKycApproved, requireUser, userOf } from '../http/guards.js';
import { commonErrors, IdParams, Money, Ok, PositiveMoney } from '../http/schemas.js';
import { conflict, isUniqueViolation, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../services/audit.js';
import { previewPlan, skipMessage } from '../services/splits.js';

type UserRow = ReturnType<typeof userOf>;
type RuleRow = typeof splitRules.$inferSelect;

async function destinationOf(ctx: AppContext, r: RuleRow) {
  if (r.walletId) return (await ctx.db.select().from(wallets).where(eq(wallets.id, r.walletId)))[0] ?? null;
  return (await ctx.db.select().from(beneficiaries).where(eq(beneficiaries.id, r.beneficiaryId!)))[0] ?? null;
}

async function loadRule(ctx: AppContext, user: UserRow, id: string): Promise<RuleRow> {
  const [rule] = await ctx.db.select().from(splitRules).where(and(eq(splitRules.id, id), eq(splitRules.userId, user.id), isNull(splitRules.deletedAt)));
  if (!rule) throw notFound('Split rule');
  return rule;
}

/**
 * Rejects configurations that would over-allocate (Scope §5): active percentages may not exceed
 * 100%, and when the user has told us their expected salary, fixed + percentage amounts may not
 * exceed it. (At run time, insufficient funds are still handled by skipping, never by overdrawing.)
 */
async function assertNoOverAllocation(ctx: AppContext, user: UserRow, candidate: Pick<RuleRow, 'id' | 'method' | 'fixedAmount' | 'percentageBps'>) {
  const others = await ctx.db
    .select()
    .from(splitRules)
    .where(and(eq(splitRules.userId, user.id), eq(splitRules.status, 'active'), isNull(splitRules.deletedAt), ne(splitRules.id, candidate.id)));
  const all = [...others, candidate];
  const totalBps = all.reduce((s, r) => s + (r.method === 'percentage' ? (r.percentageBps ?? 0) : 0), 0);
  if (totalBps > 10_000) {
    throw unprocessable('over_allocation', 'Active percentage rules would add up to more than 100% of your salary.', { totalPercentageBps: totalBps });
  }
  if (user.expectedSalaryAmount) {
    const projected = all.reduce((s, r) => s + requestedAmountFor(r as never, user.expectedSalaryAmount!), 0);
    if (projected > user.expectedSalaryAmount) {
      throw unprocessable('over_allocation', 'Active rules would allocate more than your expected salary.', {
        expectedSalaryAmount: user.expectedSalaryAmount,
        projectedAllocation: projected,
      });
    }
  }
}

const Allocation = z
  .object({
    method: z.enum(['fixed', 'percentage']),
    fixedAmount: PositiveMoney.nullable().optional(),
    percentageBps: z.number().int().min(1).max(10_000).nullable().optional().describe('Basis points: 1000 = 10%'),
  })
  .superRefine((v, c) => {
    if (v.method === 'fixed' && !v.fixedAmount) c.addIssue({ code: 'custom', path: ['fixedAmount'], message: 'fixedAmount is required for fixed rules' });
    if (v.method === 'percentage' && !v.percentageBps) c.addIssue({ code: 'custom', path: ['percentageBps'], message: 'percentageBps is required for percentage rules' });
  });

const RuleHistoryItem = z.object({
  executionId: z.uuid(),
  executionReference: z.string(),
  executedAt: z.date(),
  requestedAmount: Money,
  allocatedAmount: Money,
  status: z.enum(['success', 'pending', 'failed', 'skipped']),
  skipMessage: z.string().nullable(),
});

export async function splitRuleRoutes(app: FastifyInstance, ctx: AppContext) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const auth = requireUser(ctx);
  const sec = [{ bearerAuth: [] }];

  const toDto = async (user: UserRow, rule: RuleRow) => toRuleDto(rule, await destinationOf(ctx, rule), user.kycStatus === 'approved');

  r.get(
    '/split-rules',
    {
      preHandler: auth,
      schema: {
        tags: ['Split rules'],
        summary: 'List rules in execution order',
        security: sec,
        querystring: z.object({ status: z.enum(['all', 'active', 'paused', 'draft']).default('all') }),
        response: { 200: z.array(RuleDto), ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const rows = await ctx.db
        .select()
        .from(splitRules)
        .where(and(eq(splitRules.userId, user.id), isNull(splitRules.deletedAt), req.query.status === 'all' ? undefined : eq(splitRules.status, req.query.status)));
      return Promise.all(sortRulesForExecution(rows).map((rule) => toDto(user, rule)));
    },
  );

  r.post(
    '/split-rules',
    {
      preHandler: auth,
      schema: {
        tags: ['Split rules'],
        summary: 'Create a rule (draft by default)',
        description:
          'One rule per wallet/beneficiary: if the destination already has one, 409 destination_has_rule returns its id so the client can open it for reconfiguration. Set activate=true (requires approved KYC) to activate immediately after review.',
        security: sec,
        body: z
          .object({
            name: z.string().trim().min(1).max(60),
            destinationType: z.enum(['wallet', 'beneficiary']),
            destinationId: z.uuid(),
            priority: z.number().int().min(1).max(10),
            activate: z.boolean().default(false),
          })
          .and(Allocation),
        response: { 201: RuleDto, ...commonErrors },
      },
    },
    async (req, reply) => {
      const user = userOf(req);
      const b = req.body;
      const dest =
        b.destinationType === 'wallet'
          ? (await ctx.db.select().from(wallets).where(and(eq(wallets.id, b.destinationId), eq(wallets.userId, user.id), isNull(wallets.deletedAt))))[0]
          : (await ctx.db.select().from(beneficiaries).where(and(eq(beneficiaries.id, b.destinationId), eq(beneficiaries.userId, user.id), isNull(beneficiaries.deletedAt))))[0];
      if (!dest) throw notFound(b.destinationType === 'wallet' ? 'Wallet' : 'Beneficiary');

      const destCol = b.destinationType === 'wallet' ? splitRules.walletId : splitRules.beneficiaryId;
      const [existing] = await ctx.db.select({ id: splitRules.id }).from(splitRules).where(and(eq(destCol, dest.id), isNull(splitRules.deletedAt)));
      if (existing) throw conflict('destination_has_rule', 'This destination already has a split rule. Reconfigure it instead.', { ruleId: existing.id });

      const draft = {
        id: crypto.randomUUID(),
        method: b.method,
        fixedAmount: b.method === 'fixed' ? b.fixedAmount! : null,
        percentageBps: b.method === 'percentage' ? b.percentageBps! : null,
      };
      if (b.activate) {
        assertKycApproved(user);
        await assertNoOverAllocation(ctx, user, draft);
      }
      try {
        const [rule] = await ctx.db
          .insert(splitRules)
          .values({
            ...draft,
            userId: user.id,
            name: b.name,
            destinationType: b.destinationType,
            walletId: b.destinationType === 'wallet' ? dest.id : null,
            beneficiaryId: b.destinationType === 'beneficiary' ? dest.id : null,
            priority: b.priority,
            status: b.activate ? 'active' : 'draft',
          })
          .returning();
        await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'split_rule.created', { type: 'split_rule', id: rule!.id }, { status: rule!.status, method: rule!.method });
        return reply.status(201).send(await toDto(user, rule!));
      } catch (err) {
        if (isUniqueViolation(err)) throw conflict('destination_has_rule', 'This destination already has a split rule.');
        throw err;
      }
    },
  );

  r.post(
    '/split-rules/preview',
    {
      preHandler: auth,
      schema: {
        tags: ['Split rules'],
        summary: 'Preview how a salary amount would be split by your active rules (no money moves)',
        security: sec,
        body: z.object({ salaryAmount: PositiveMoney }),
        response: {
          200: z.object({
            salaryAmount: Money,
            totalToWallets: Money,
            totalToBeneficiaries: Money,
            remainingAmount: Money,
            allocations: z.array(
              z.object({
                ruleId: z.uuid(),
                ruleName: z.string(),
                destinationType: z.enum(['wallet', 'beneficiary']),
                priority: z.number().int(),
                requestedAmount: Money,
                allocatedAmount: Money,
                outcome: z.enum(['allocate', 'skip']),
                skipReason: z.string().nullable(),
                skipMessage: z.string().nullable(),
              }),
            ),
          }),
          ...commonErrors,
        },
      },
    },
    async (req) => {
      const { plan, rules } = await previewPlan(ctx, userOf(req), req.body.salaryAmount);
      const byId = new Map(rules.map((x) => [x.id, x]));
      return {
        salaryAmount: req.body.salaryAmount,
        totalToWallets: plan.totalToWallets,
        totalToBeneficiaries: plan.totalToBeneficiaries,
        remainingAmount: plan.remainingAmount,
        allocations: plan.allocations.map((a) => ({
          ruleId: a.ruleId,
          ruleName: byId.get(a.ruleId)!.name,
          destinationType: a.destinationType,
          priority: byId.get(a.ruleId)!.priority,
          requestedAmount: a.requestedAmount,
          allocatedAmount: a.allocatedAmount,
          outcome: a.outcome,
          skipReason: a.skipReason,
          skipMessage: skipMessage(a.skipReason),
        })),
      };
    },
  );

  r.get(
    '/split-rules/:id',
    {
      preHandler: auth,
      schema: {
        tags: ['Split rules'],
        summary: 'Rule configuration and execution history',
        security: sec,
        params: IdParams,
        response: { 200: RuleDto.extend({ history: z.array(RuleHistoryItem) }), ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const rule = await loadRule(ctx, user, req.params.id);
      const history = await ctx.db
        .select({ a: splitAllocations, e: splitExecutions })
        .from(splitAllocations)
        .innerJoin(splitExecutions, eq(splitExecutions.id, splitAllocations.executionId))
        .where(and(eq(splitAllocations.ruleId, rule.id), eq(splitExecutions.userId, user.id)))
        .orderBy(desc(splitExecutions.createdAt))
        .limit(24);
      return {
        ...(await toDto(user, rule)),
        history: history.map(({ a, e }) => ({
          executionId: e.id,
          executionReference: e.reference,
          executedAt: e.createdAt,
          requestedAmount: a.requestedAmount,
          allocatedAmount: a.allocatedAmount,
          status: a.status as z.infer<typeof RuleHistoryItem>['status'],
          skipMessage: skipMessage(a.skipReason),
        })),
      };
    },
  );

  r.patch(
    '/split-rules/:id',
    {
      preHandler: auth,
      schema: {
        tags: ['Split rules'],
        summary: 'Reconfigure a rule (name, allocation, priority)',
        description: 'Changes apply to future executions only. Past executions keep a snapshot of the rule as it was.',
        security: sec,
        params: IdParams,
        body: z.object({
          name: z.string().trim().min(1).max(60).optional(),
          priority: z.number().int().min(1).max(10).optional(),
          method: z.enum(['fixed', 'percentage']).optional(),
          fixedAmount: PositiveMoney.nullable().optional(),
          percentageBps: z.number().int().min(1).max(10_000).nullable().optional(),
        }),
        response: { 200: RuleDto, ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const rule = await loadRule(ctx, user, req.params.id);
      const method = req.body.method ?? (rule.method as 'fixed' | 'percentage');
      const next = {
        id: rule.id,
        method,
        fixedAmount: method === 'fixed' ? (req.body.fixedAmount ?? rule.fixedAmount) : null,
        percentageBps: method === 'percentage' ? (req.body.percentageBps ?? rule.percentageBps) : null,
      };
      const parsed = Allocation.safeParse(next);
      if (!parsed.success) throw unprocessable('invalid_allocation', parsed.error.issues[0]?.message ?? 'Invalid allocation');
      if (rule.status === 'active') await assertNoOverAllocation(ctx, user, next);
      const [updated] = await ctx.db
        .update(splitRules)
        .set({ ...next, ...(req.body.name ? { name: req.body.name } : {}), ...(req.body.priority ? { priority: req.body.priority } : {}), updatedAt: ctx.now() })
        .where(eq(splitRules.id, rule.id))
        .returning();
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'split_rule.updated', { type: 'split_rule', id: rule.id }, {
        before: { method: rule.method, fixedAmount: rule.fixedAmount, percentageBps: rule.percentageBps, priority: rule.priority },
        after: { method: updated!.method, fixedAmount: updated!.fixedAmount, percentageBps: updated!.percentageBps, priority: updated!.priority },
      });
      return toDto(user, updated!);
    },
  );

  const transition = (path: string, summary: string, to: 'active' | 'paused', from: string[], description: string) =>
    r.post(
      `/split-rules/:id/${path}`,
      {
        preHandler: auth,
        schema: {
          tags: ['Split rules'],
          summary,
          description,
          security: sec,
          params: IdParams,
          body: to === 'active' ? z.object({ confirm: z.literal(true).describe('Explicit confirmation after reviewing the rule') }) : z.object({}).optional(),
          response: { 200: RuleDto, ...commonErrors },
        },
      },
      async (req) => {
        const user = userOf(req);
        const rule = await loadRule(ctx, user, req.params.id);
        if (!from.includes(rule.status)) throw conflict('invalid_transition', `Cannot ${path} a ${rule.status} rule.`);
        if (to === 'active') {
          assertKycApproved(user);
          const dest = await destinationOf(ctx, rule);
          if (!dest || dest.deletedAt) throw conflict('destination_removed', 'The destination of this rule was removed.');
          await assertNoOverAllocation(ctx, user, rule);
        }
        const [updated] = await ctx.db.update(splitRules).set({ status: to, updatedAt: ctx.now() }).where(eq(splitRules.id, rule.id)).returning();
        await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, `split_rule.${path}`, { type: 'split_rule', id: rule.id });
        return toDto(user, updated!);
      },
    );
  transition('activate', 'Activate a draft rule', 'active', ['draft'], 'Requires approved KYC and { "confirm": true }.');
  transition('pause', 'Pause a rule', 'paused', ['active'], 'Paused rules are skipped by future executions.');
  transition('resume', 'Resume a paused rule', 'active', ['paused'], 'Requires approved KYC and { "confirm": true }.');

  r.delete(
    '/split-rules/:id',
    {
      preHandler: auth,
      schema: { tags: ['Split rules'], summary: 'Delete a rule (history is kept)', security: sec, params: IdParams, response: { 200: Ok, ...commonErrors } },
    },
    async (req) => {
      const user = userOf(req);
      const rule = await loadRule(ctx, user, req.params.id);
      await ctx.db.update(splitRules).set({ deletedAt: ctx.now(), updatedAt: ctx.now() }).where(eq(splitRules.id, rule.id));
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'split_rule.deleted', { type: 'split_rule', id: rule.id });
      return { ok: true as const };
    },
  );
}
