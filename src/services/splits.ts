import { and, asc, eq, gte, inArray, isNull, ne, notExists, sql } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import type { Tx } from '../db/client.js';
import {
  beneficiaries,
  salaryReceipts,
  splitAllocations,
  splitExecutions,
  splitRules,
  transactions,
  transfers,
  users,
  wallets,
  type RuleSnapshot,
} from '../db/schema.js';
import { executionStatusOf, planSplit, type Plan, type PlanRule, type SkipReason } from '../domain/split-engine.js';
import { localDateIn, startOfLocalDay } from '../lib/dates.js';
import { formatMoney } from '../lib/money.js';
import { audit, type Actor } from './audit.js';
import { balanceOf, getUserAccount, getWalletAccount, lockUser, postEntry } from './ledger.js';
import { notify } from './notifications.js';
import { newReference } from './references.js';

export type Trigger = 'automatic' | 'manual' | 'admin_test';

export type ExecuteResult =
  | { outcome: 'executed'; executionId: string; transferIds: string[] }
  | { outcome: 'already_split'; executionId: string }
  | { outcome: 'blocked'; reason: 'kyc_required' | 'no_active_rules' | 'cycle_already_split' | 'receipt_not_found' };

type LoadedRule = typeof splitRules.$inferSelect & {
  wallet: typeof wallets.$inferSelect | null;
  beneficiary: typeof beneficiaries.$inferSelect | null;
};

const SKIP_MESSAGES: Record<SkipReason, string> = {
  insufficient_funds: 'Skipped — Insufficient Funds',
  destination_unavailable: 'Skipped — Destination no longer available',
  zero_amount: 'Skipped — Calculated amount is zero',
  below_minimum_transfer: 'Skipped — Below the minimum transfer amount',
  exceeds_transfer_limit: 'Skipped — Exceeds your per-transfer limit',
  exceeds_daily_limit: 'Skipped — Exceeds your daily transfer limit',
};
export const skipMessage = (r: string | null) => (r ? (SKIP_MESSAGES[r as SkipReason] ?? r) : null);

export async function loadActiveRules(db: Tx | AppContext['db'], userId: string): Promise<LoadedRule[]> {
  const rows = await db
    .select({ rule: splitRules, wallet: wallets, beneficiary: beneficiaries })
    .from(splitRules)
    .leftJoin(wallets, eq(wallets.id, splitRules.walletId))
    .leftJoin(beneficiaries, eq(beneficiaries.id, splitRules.beneficiaryId))
    .where(and(eq(splitRules.userId, userId), eq(splitRules.status, 'active'), isNull(splitRules.deletedAt)));
  return rows.map((r) => ({ ...r.rule, wallet: r.wallet, beneficiary: r.beneficiary }));
}

function toPlanRule(r: LoadedRule): PlanRule {
  const dest = r.destinationType === 'wallet' ? r.wallet : r.beneficiary;
  return {
    id: r.id,
    priority: r.priority,
    createdAt: r.createdAt,
    method: r.method as PlanRule['method'],
    fixedAmount: r.fixedAmount,
    percentageBps: r.percentageBps,
    destinationType: r.destinationType as PlanRule['destinationType'],
    destinationAvailable: Boolean(dest && !dest.deletedAt),
  };
}

export function snapshotOf(r: LoadedRule): RuleSnapshot {
  const dest = r.destinationType === 'wallet' ? r.wallet : r.beneficiary;
  return {
    name: r.name,
    destinationType: r.destinationType as RuleSnapshot['destinationType'],
    destinationName: dest?.name ?? '(removed)',
    destinationCategory: dest?.category ?? 'other',
    method: r.method as RuleSnapshot['method'],
    fixedAmount: r.fixedAmount,
    percentageBps: r.percentageBps,
    priority: r.priority,
  };
}

export async function limitsFor(ctx: AppContext, db: Tx | AppContext['db'], user: typeof users.$inferSelect) {
  const dayStart = startOfLocalDay(localDateIn(user.timezone, ctx.now()), user.timezone);
  const [row] = await db
    .select({ used: sql<string>`coalesce(sum(${transfers.amount}), 0)` })
    .from(transfers)
    .where(and(eq(transfers.userId, user.id), ne(transfers.status, 'failed'), gte(transfers.createdAt, dayStart)));
  const used = Number(row?.used ?? 0);
  const verified = user.kycStatus === 'approved';
  const perTransfer = verified ? ctx.config.LIMIT_VERIFIED_PER_TRANSFER : 0;
  const daily = verified ? ctx.config.LIMIT_VERIFIED_DAILY_OUTBOUND : 0;
  return {
    tier: verified ? 'verified' : 'unverified',
    perTransferLimit: perTransfer,
    dailyOutboundLimit: daily,
    dailyOutboundUsed: used,
    remainingDailyOutbound: Math.max(0, daily - used),
    minTransferAmount: ctx.payments?.minTransferAmount ?? 100,
  } as const;
}

/** Dry run: what would happen to `salaryAmount` with the user's current active rules. Never moves money. */
export async function previewPlan(ctx: AppContext, user: typeof users.$inferSelect, salaryAmount: number, availableAmount = salaryAmount) {
  const rules = await loadActiveRules(ctx.db, user.id);
  const limits = await limitsFor(ctx, ctx.db, user);
  const plan = planSplit({ salaryAmount, availableAmount, rules: rules.map(toPlanRule), limits });
  return { plan, rules, limits };
}

/**
 * Executes the split for one confirmed salary receipt. Guarantees:
 *  - a receipt is split at most once (unique index on split_executions.salary_receipt_id);
 *  - at most one AUTOMATIC execution per pay cycle (partial unique index);
 *  - money operations for a user are serialised (advisory lock), so concurrent triggers cannot
 *    allocate the same funds twice;
 *  - wallet allocations post immediately; beneficiary transfers are reserved in a clearing
 *    account and dispatched to the provider AFTER commit (never inside a DB transaction).
 */
export async function executeSplitForReceipt(
  ctx: AppContext,
  receiptId: string,
  trigger: Trigger,
  actor: Actor,
  adminId?: string,
): Promise<ExecuteResult> {
  return ctx.db.transaction(async (tx) => {
    const [receipt] = await tx.select().from(salaryReceipts).where(eq(salaryReceipts.id, receiptId));
    if (!receipt) return { outcome: 'blocked', reason: 'receipt_not_found' } as const;
    await lockUser(tx, receipt.userId);

    const [already] = await tx.select({ id: splitExecutions.id }).from(splitExecutions).where(eq(splitExecutions.salaryReceiptId, receiptId));
    if (already) return { outcome: 'already_split', executionId: already.id } as const;

    const [user] = await tx.select().from(users).where(eq(users.id, receipt.userId));
    if (!user || user.kycStatus !== 'approved') return { outcome: 'blocked', reason: 'kyc_required' } as const;

    if (trigger === 'automatic') {
      const [cycleRun] = await tx
        .select({ id: splitExecutions.id })
        .from(splitExecutions)
        .where(and(eq(splitExecutions.userId, user.id), eq(splitExecutions.payCycle, receipt.payCycle), eq(splitExecutions.trigger, 'automatic')));
      if (cycleRun) return { outcome: 'blocked', reason: 'cycle_already_split' } as const;
    }

    const rules = await loadActiveRules(tx, user.id);
    if (rules.length === 0) return { outcome: 'blocked', reason: 'no_active_rules' } as const;

    const currency = receipt.currency;
    const salaryAcct = await getUserAccount(tx, user.id, 'salary', currency);
    const clearingAcct = await getUserAccount(tx, user.id, 'payout_clearing', currency);
    const salaryBalance = await balanceOf(tx, salaryAcct);
    const available = Math.max(0, Math.min(receipt.amount, salaryBalance));
    const limits = await limitsFor(ctx, tx, user);
    const plan: Plan = planSplit({ salaryAmount: receipt.amount, availableAmount: available, rules: rules.map(toPlanRule), limits });
    const byId = new Map(rules.map((r) => [r.id, r]));

    const reference = newReference('SPL', ctx.now());
    const [execution] = await tx
      .insert(splitExecutions)
      .values({
        userId: user.id,
        reference,
        salaryReceiptId: receipt.id,
        trigger,
        payCycle: receipt.payCycle,
        salaryAmount: receipt.amount,
        availableAmount: available,
        totalToWallets: plan.totalToWallets,
        totalToBeneficiaries: plan.totalToBeneficiaries,
        totalSkipped: plan.totalSkippedRequested,
        remainingAmount: plan.remainingAmount,
        status: 'pending',
        initiatedByAdminId: adminId ?? null,
      })
      .returning();

    const transferIds: string[] = [];
    const states: ('success' | 'pending' | 'failed' | 'skipped')[] = [];
    const skippedForFunds: string[] = [];

    for (const a of plan.allocations) {
      const rule = byId.get(a.ruleId)!;
      const snapshot = snapshotOf(rule);
      const [alloc] = await tx
        .insert(splitAllocations)
        .values({
          executionId: execution!.id,
          ruleId: rule.id,
          position: a.position,
          ruleSnapshot: snapshot,
          destinationType: rule.destinationType,
          walletId: rule.walletId,
          beneficiaryId: rule.beneficiaryId,
          requestedAmount: a.requestedAmount,
          availableBefore: a.availableBefore,
          allocatedAmount: 0,
          status: a.outcome === 'skip' ? 'skipped' : 'pending',
          skipReason: a.skipReason,
        })
        .returning({ id: splitAllocations.id });

      if (a.outcome === 'skip') {
        states.push('skipped');
        if (a.skipReason === 'insufficient_funds') skippedForFunds.push(rule.name);
        continue;
      }

      if (rule.destinationType === 'wallet') {
        const wallet = rule.wallet!;
        await postEntry(tx, {
          reference: `alloc:${alloc!.id}`,
          kind: 'wallet_allocation',
          description: `Split ${reference}: ${rule.name} -> wallet ${wallet.name}`,
          currency,
          postings: [
            { accountId: salaryAcct, direction: 'debit', amount: a.allocatedAmount },
            { accountId: await getWalletAccount(tx, user.id, wallet.id, currency), direction: 'credit', amount: a.allocatedAmount },
          ],
          metadata: { executionId: execution!.id, allocationId: alloc!.id },
        });
        const [txn] = await tx
          .insert(transactions)
          .values({
            userId: user.id,
            reference: newReference('ALW', ctx.now()),
            type: 'wallet_allocation',
            status: 'success',
            amount: a.allocatedAmount,
            currency,
            description: `${rule.name} (split ${reference})`,
            sourceLabel: 'Salary account',
            destinationLabel: wallet.name,
            category: wallet.category,
            walletId: wallet.id,
            salaryReceiptId: receipt.id,
            executionId: execution!.id,
            ruleId: rule.id,
            isTest: receipt.isTest,
            completedAt: ctx.now(),
          })
          .returning({ id: transactions.id });
        await tx
          .update(splitAllocations)
          .set({ status: 'success', allocatedAmount: a.allocatedAmount, transactionId: txn!.id, updatedAt: ctx.now() })
          .where(eq(splitAllocations.id, alloc!.id));
        states.push('success');
      } else {
        const ben = rule.beneficiary!;
        const transferId = crypto.randomUUID();
        // Our reference doubles as the provider Idempotency-Key: a retry can never pay twice.
        const transferRef = `PST-${transferId.replace(/-/g, '').toUpperCase()}`;
        const txnRef = newReference('TRF', ctx.now());
        const [txn] = await tx
          .insert(transactions)
          .values({
            userId: user.id,
            reference: txnRef,
            type: 'beneficiary_transfer',
            status: 'pending',
            amount: a.allocatedAmount,
            currency,
            description: `${rule.name} (split ${reference})`,
            sourceLabel: 'Salary account',
            destinationLabel: `${ben.name} · ${ben.bankName}`,
            category: ben.category,
            beneficiaryId: ben.id,
            salaryReceiptId: receipt.id,
            executionId: execution!.id,
            ruleId: rule.id,
            transferId,
            providerReference: transferRef,
            isTest: receipt.isTest,
          })
          .returning({ id: transactions.id });
        await tx.insert(transfers).values({
          id: transferId,
          userId: user.id,
          beneficiaryId: ben.id,
          allocationId: alloc!.id,
          reference: transferRef,
          provider: ctx.payments?.name ?? 'unconfigured',
          amount: a.allocatedAmount,
          currency,
          recipient: { bankCode: ben.bankCode, bankName: ben.bankName, accountNumber: ben.accountNumber, accountName: ben.accountName },
          narration: (ben.narration || `PaySplit ${rule.name}`).slice(0, 100),
          status: 'queued',
          transactionId: txn!.id,
        });
        // Reserve the funds now so nothing else can allocate them while the transfer is in flight.
        await postEntry(tx, {
          reference: `transfer:init:${transferId}`,
          kind: 'transfer_initiated',
          description: `Split ${reference}: ${rule.name} -> ${ben.name}`,
          currency,
          postings: [
            { accountId: salaryAcct, direction: 'debit', amount: a.allocatedAmount },
            { accountId: clearingAcct, direction: 'credit', amount: a.allocatedAmount },
          ],
          metadata: { executionId: execution!.id, allocationId: alloc!.id, transferId },
        });
        await tx
          .update(splitAllocations)
          .set({ allocatedAmount: a.allocatedAmount, transactionId: txn!.id, transferId, updatedAt: ctx.now() })
          .where(eq(splitAllocations.id, alloc!.id));
        transferIds.push(transferId);
        states.push('pending');
      }
    }

    const status = executionStatusOf(states);
    await tx
      .update(splitExecutions)
      .set({ status, completedAt: status === 'pending' ? null : ctx.now() })
      .where(eq(splitExecutions.id, execution!.id));

    if (skippedForFunds.length) {
      await notify(tx, {
        userId: user.id,
        type: 'insufficient_funds',
        title: 'Some rules were skipped',
        body: `Not enough salary was available for: ${skippedForFunds.join(', ')}.`,
        data: { executionId: execution!.id },
        dedupeKey: `insufficient:${execution!.id}`,
        email: {
          subject: 'Some split rules were skipped (insufficient funds)',
          text: `When we split your salary (reference ${reference}) there was not enough left for: ${skippedForFunds.join(', ')}.\n\nThose rules were skipped, not partially paid. The remainder stays in your salary account.`,
        },
      });
    }
    if (status !== 'pending') await notifyExecutionFinished(tx, execution!.id);
    await audit(tx, actor, 'split.executed', { type: 'split_execution', id: execution!.id }, { trigger, status, receiptId: receipt.id });
    return { outcome: 'executed', executionId: execution!.id, transferIds } as const;
  });
}

/** Recomputes an execution's status from its allocations after a transfer settles or fails. */
export async function refreshExecutionStatus(tx: Tx, executionId: string, now: Date): Promise<void> {
  const allocs = await tx
    .select({ status: splitAllocations.status, amount: splitAllocations.allocatedAmount, type: splitAllocations.destinationType })
    .from(splitAllocations)
    .where(eq(splitAllocations.executionId, executionId));
  const [exec] = await tx.select().from(splitExecutions).where(eq(splitExecutions.id, executionId));
  if (!exec) return;
  const status = executionStatusOf(allocs.map((a) => a.status as never));
  const okOrPending = (a: (typeof allocs)[number]) => a.status === 'success' || a.status === 'pending';
  const toWallets = allocs.filter((a) => a.type === 'wallet' && okOrPending(a)).reduce((s, a) => s + a.amount, 0);
  const toBens = allocs.filter((a) => a.type === 'beneficiary' && okOrPending(a)).reduce((s, a) => s + a.amount, 0);
  await tx
    .update(splitExecutions)
    .set({
      status,
      totalToWallets: toWallets,
      totalToBeneficiaries: toBens,
      remainingAmount: exec.salaryAmount - toWallets - toBens,
      completedAt: status === 'pending' ? null : (exec.completedAt ?? now),
    })
    .where(eq(splitExecutions.id, executionId));
  if (exec.status === 'pending' && status !== 'pending') await notifyExecutionFinished(tx, executionId);
}

async function notifyExecutionFinished(tx: Tx, executionId: string): Promise<void> {
  const [exec] = await tx.select().from(splitExecutions).where(eq(splitExecutions.id, executionId));
  if (!exec) return;
  const allocs = await tx.select().from(splitAllocations).where(eq(splitAllocations.executionId, executionId)).orderBy(asc(splitAllocations.position));
  const cur = (await tx.select({ c: salaryReceipts.currency }).from(salaryReceipts).where(eq(salaryReceipts.id, exec.salaryReceiptId)))[0]?.c ?? 'NGN';
  const lines = allocs.map((a) => {
    const s = a.ruleSnapshot;
    const state = a.status === 'skipped' ? skipMessage(a.skipReason) : a.status;
    return `• ${s.name} -> ${s.destinationName}: ${formatMoney(a.status === 'skipped' ? a.requestedAmount : a.allocatedAmount, cur)} (${state})`;
  });
  const label = { successful: 'completed', partially_completed: 'partially completed', failed: 'failed', pending: 'pending' }[exec.status] ?? exec.status;
  await notify(tx, {
    userId: exec.userId,
    type: 'split_summary',
    title: `Salary split ${label}`,
    body: `${formatMoney(exec.totalToWallets + exec.totalToBeneficiaries, cur)} allocated, ${formatMoney(exec.remainingAmount, cur)} remains in your salary account.`,
    data: { executionId },
    dedupeKey: `split_finished:${executionId}`,
    email: {
      category: 'split_summary',
      subject: `Your salary split ${label} (${exec.reference})`,
      text: [
        `Salary: ${formatMoney(exec.salaryAmount, cur)}`,
        `To wallets: ${formatMoney(exec.totalToWallets, cur)}`,
        `To beneficiaries: ${formatMoney(exec.totalToBeneficiaries, cur)}`,
        `Remaining in salary account: ${formatMoney(exec.remainingAmount, cur)}`,
        '',
        ...lines,
      ].join('\n'),
    },
  });
}

/** Confirmed salary receipts of a user that have never been split, oldest first. */
export async function unsplitReceipts(db: AppContext['db'], userId: string) {
  return db
    .select()
    .from(salaryReceipts)
    .where(
      and(
        eq(salaryReceipts.userId, userId),
        notExists(db.select({ x: sql`1` }).from(splitExecutions).where(eq(splitExecutions.salaryReceiptId, salaryReceipts.id))),
      ),
    )
    .orderBy(asc(salaryReceipts.receivedAt));
}

/** Run Now: split salary funds that are confirmed, available and never allocated before. */
export async function runNow(ctx: AppContext, user: typeof users.$inferSelect) {
  const pending = await unsplitReceipts(ctx.db, user.id);
  const results: { receiptId: string; result: ExecuteResult }[] = [];
  for (const r of pending) {
    results.push({ receiptId: r.id, result: await executeSplitForReceipt(ctx, r.id, 'manual', { type: 'user', id: user.id }) });
  }
  return results;
}

export async function transfersForExecutions(ctx: AppContext, executionIds: string[]) {
  if (executionIds.length === 0) return [];
  return ctx.db
    .select({ id: transfers.id })
    .from(transfers)
    .innerJoin(splitAllocations, eq(splitAllocations.transferId, transfers.id))
    .where(and(inArray(splitAllocations.executionId, executionIds), eq(transfers.status, 'queued')));
}
