import { and, eq, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import type { Tx } from '../db/client.js';
import { reconciliationIssues, splitAllocations, transactions, transfers } from '../db/schema.js';
import { formatMoney } from '../lib/money.js';
import type { ProviderTransfer } from '../providers/payments/types.js';
import { ProviderError } from '../providers/provider-error.js';
import { audit } from './audit.js';
import { getSystemAccount, getUserAccount, lockUser, postEntry } from './ledger.js';
import { notify } from './notifications.js';
import { newReference } from './references.js';
import { refreshExecutionStatus } from './splits.js';

/**
 * Beneficiary transfer lifecycle.
 *
 *   queued ──claim──▶ submitting ──provider ok──▶ pending ──webhook/poll──▶ success ──▶ (reversed)
 *                         │                                   └────────────▶ failed
 *                         └─ timeout / 5xx ─▶ unknown ──reconcile: provider has it?──▶ adopt its status
 *                                                       └─ provider never saw it ──▶ queued (same reference)
 *
 * The transfer reference is also the provider Idempotency-Key, and every ledger movement uses a
 * unique journal reference, so retries, duplicate webhooks and concurrent workers can never pay a
 * beneficiary twice or post the same money twice. Terminal states never regress.
 */

const MAX_ATTEMPTS = 6;
const backoffMs = (attempt: number) => Math.min(60 * 60_000, 30_000 * 2 ** Math.max(0, attempt - 1));
const STUCK_MS = 5 * 60_000;

type TransferRow = typeof transfers.$inferSelect;

export async function dispatchTransfer(ctx: AppContext, transferId: string): Promise<void> {
  const payments = ctx.payments;
  if (!payments) return;
  const now = ctx.now();
  const [claimed] = await ctx.db
    .update(transfers)
    .set({ status: 'submitting', attempts: sqlIncrement(), lastAttemptAt: now, updatedAt: now })
    .where(and(eq(transfers.id, transferId), eq(transfers.status, 'queued'), or(isNull(transfers.nextAttemptAt), lte(transfers.nextAttemptAt, now))))
    .returning();
  if (!claimed) return; // someone else has it, or it is not due

  try {
    const result = await payments.transfer({
      reference: claimed.reference,
      amount: claimed.amount,
      currency: claimed.currency,
      narration: claimed.narration,
      recipient: claimed.recipient,
      metadata: { transferId: claimed.id, userId: claimed.userId },
    });
    await applyProviderTransfer(ctx, result, 'dispatch');
  } catch (err) {
    if (err instanceof ProviderError && err.kind === 'definitive' && err.code !== 'duplicate_reference') {
      await failTransfer(ctx, claimed.id, `${err.code}: ${err.message}`);
      return;
    }
    // Transient, or the provider already knows this reference: the outcome is UNKNOWN.
    // Never resend blindly; reconcile against the provider first.
    const reason = err instanceof Error ? err.message : String(err);
    ctx.log.warn({ transferId: claimed.id, reason }, 'transfer outcome unknown; will reconcile');
    await markUnknown(ctx, claimed, reason);
  }
}

async function markUnknown(ctx: AppContext, t: TransferRow, reason: string): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    await tx
      .update(transfers)
      .set({ status: 'unknown', failureReason: reason.slice(0, 500), nextAttemptAt: new Date(ctx.now().getTime() + backoffMs(t.attempts)), updatedAt: ctx.now() })
      .where(and(eq(transfers.id, t.id), eq(transfers.status, 'submitting')));
    if (t.transactionId) {
      await tx.update(transactions).set({ status: 'retrying', updatedAt: ctx.now() }).where(eq(transactions.id, t.transactionId));
    }
    await notify(tx, {
      userId: t.userId,
      type: 'transfer_retrying',
      title: 'Transfer delayed',
      body: `A transfer of ${formatMoney(t.amount, t.currency)} to ${t.recipient.accountName} is delayed. We are confirming it with the bank and will retry safely if needed.`,
      data: { transferId: t.id },
      dedupeKey: `transfer_retrying:${t.id}`,
    });
  });
}

/** Applies an authoritative provider status (from dispatch, webhook or polling). Idempotent and monotonic. */
export async function applyProviderTransfer(ctx: AppContext, pt: ProviderTransfer, source: 'dispatch' | 'webhook' | 'reconcile'): Promise<void> {
  const [t] = await ctx.db.select().from(transfers).where(eq(transfers.reference, pt.reference));
  if (!t) {
    ctx.log.warn({ reference: pt.reference, source }, 'provider transfer update for unknown reference');
    return;
  }
  if (pt.amount !== t.amount) {
    await recordIssue(ctx, 'transfer_amount_mismatch', t.id, { ours: t.amount, provider: pt.amount });
  }
  switch (pt.status) {
    case 'success':
      return settleTransfer(ctx, t.id, pt);
    case 'failed':
      if (t.status === 'success') return recordIssue(ctx, 'failed_after_success', t.id, { providerStatus: pt.providerStatus });
      return failTransfer(ctx, t.id, pt.failureReason ?? `Provider status ${pt.providerStatus}`);
    case 'reversed':
      if (t.status === 'success') return reverseTransfer(ctx, t.id, pt);
      return failTransfer(ctx, t.id, pt.failureReason ?? 'Transfer was reversed by the bank');
    case 'pending':
      if (['queued', 'submitting', 'unknown', 'pending'].includes(t.status)) {
        await ctx.db
          .update(transfers)
          .set({ status: 'pending', providerStatus: pt.providerStatus, fee: pt.fee || t.fee, updatedAt: ctx.now() })
          .where(and(eq(transfers.id, t.id), inArray(transfers.status, ['queued', 'submitting', 'unknown', 'pending'])));
        if (t.transactionId) {
          await ctx.db.update(transactions).set({ status: 'pending', updatedAt: ctx.now() }).where(eq(transactions.id, t.transactionId));
        }
      }
  }
}

const OPEN = ['queued', 'submitting', 'pending', 'unknown'];

async function settleTransfer(ctx: AppContext, transferId: string, pt: ProviderTransfer): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const t = await lockTransfer(tx, transferId);
    if (!t || !OPEN.includes(t.status)) return;
    const now = ctx.now();
    const fee = Math.max(0, pt.fee || 0);
    const clearing = await getUserAccount(tx, t.userId, 'payout_clearing', t.currency);
    const cash = await getSystemAccount(tx, 'provider_cash', t.currency);
    await postEntry(tx, {
      reference: `transfer:settle:${t.id}`,
      kind: 'transfer_settled',
      description: `Transfer ${t.reference} paid to ${t.recipient.accountName}`,
      currency: t.currency,
      postings: [
        { accountId: clearing, direction: 'debit', amount: t.amount },
        { accountId: cash, direction: 'credit', amount: t.amount },
      ],
      metadata: { transferId: t.id },
    });
    if (fee > 0) {
      // Provider payout fees are a PaySplit cost, not deducted from the user's allocation.
      await postEntry(tx, {
        reference: `transfer:fee:${t.id}`,
        kind: 'transfer_fee',
        description: `Payout fee for ${t.reference}`,
        currency: t.currency,
        postings: [
          { accountId: await getSystemAccount(tx, 'fee_expense', t.currency), direction: 'debit', amount: fee },
          { accountId: cash, direction: 'credit', amount: fee },
        ],
      });
    }
    await tx
      .update(transfers)
      .set({ status: 'success', providerStatus: pt.providerStatus, fee, failureReason: null, completedAt: now, updatedAt: now })
      .where(eq(transfers.id, t.id));
    if (t.transactionId) {
      await tx.update(transactions).set({ status: 'success', failureReason: null, completedAt: now, updatedAt: now }).where(eq(transactions.id, t.transactionId));
    }
    await finishAllocation(tx, t, 'success', now);
    const [txn] = t.transactionId ? await tx.select({ reference: transactions.reference }).from(transactions).where(eq(transactions.id, t.transactionId)) : [];
    await notify(tx, {
      userId: t.userId,
      type: 'disbursement_receipt',
      title: 'Transfer successful',
      body: `${formatMoney(t.amount, t.currency)} was sent to ${t.recipient.accountName}.`,
      data: { transferId: t.id, transactionId: t.transactionId },
      dedupeKey: `transfer_success:${t.id}`,
      email: {
        category: 'disbursement_receipt',
        subject: `Receipt: ${formatMoney(t.amount, t.currency)} sent to ${t.recipient.accountName}`,
        text: [
          `Amount: ${formatMoney(t.amount, t.currency)}`,
          `To: ${t.recipient.accountName} · ${t.recipient.bankName} · ****${t.recipient.accountNumber.slice(-4)}`,
          `Reference: ${txn?.reference ?? t.reference}`,
          `Date: ${now.toISOString()}`,
          `Status: Successful`,
        ].join('\n'),
      },
    });
    await audit(tx, { type: 'provider', id: t.provider }, 'transfer.succeeded', { type: 'transfer', id: t.id }, { amount: t.amount });
  });
}

/** Fails an open transfer and returns the reserved funds to the salary account (no permanent deduction). */
export async function failTransfer(ctx: AppContext, transferId: string, reason: string): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const t = await lockTransfer(tx, transferId);
    if (!t || !OPEN.includes(t.status)) return;
    const now = ctx.now();
    await postEntry(tx, {
      reference: `transfer:fail:${t.id}`,
      kind: 'transfer_failed',
      description: `Transfer ${t.reference} failed; funds returned to salary account`,
      currency: t.currency,
      postings: [
        { accountId: await getUserAccount(tx, t.userId, 'payout_clearing', t.currency), direction: 'debit', amount: t.amount },
        { accountId: await getUserAccount(tx, t.userId, 'salary', t.currency), direction: 'credit', amount: t.amount },
      ],
      metadata: { transferId: t.id, reason: reason.slice(0, 200) },
    });
    await tx.update(transfers).set({ status: 'failed', failureReason: reason.slice(0, 500), completedAt: now, updatedAt: now }).where(eq(transfers.id, t.id));
    if (t.transactionId) {
      await tx.update(transactions).set({ status: 'failed', failureReason: reason.slice(0, 500), updatedAt: now }).where(eq(transactions.id, t.transactionId));
    }
    await finishAllocation(tx, t, 'failed', now);
    await notify(tx, {
      userId: t.userId,
      type: 'transfer_failed',
      title: 'Transfer failed',
      body: `A transfer of ${formatMoney(t.amount, t.currency)} to ${t.recipient.accountName} failed. The money is back in your salary account.`,
      data: { transferId: t.id, transactionId: t.transactionId },
      dedupeKey: `transfer_failed:${t.id}`,
      email: {
        subject: `Transfer failed: ${formatMoney(t.amount, t.currency)} to ${t.recipient.accountName}`,
        text: `We could not complete a transfer of ${formatMoney(t.amount, t.currency)} to ${t.recipient.accountName} (${t.recipient.bankName}).\n\nReason: ${reason}\n\nThe full amount has been returned to your PaySplit salary account. Check the beneficiary's details, then use Run Now on your next salary or contact support.`,
      },
    });
    await audit(tx, { type: 'system' }, 'transfer.failed', { type: 'transfer', id: t.id }, { reason: reason.slice(0, 200) });
  });
}

async function reverseTransfer(ctx: AppContext, transferId: string, pt: ProviderTransfer): Promise<void> {
  await ctx.db.transaction(async (tx) => {
    const t = await lockTransfer(tx, transferId);
    if (!t || t.status !== 'success') return;
    const now = ctx.now();
    await postEntry(tx, {
      reference: `transfer:reverse:${t.id}`,
      kind: 'transfer_reversed',
      description: `Transfer ${t.reference} reversed by the bank`,
      currency: t.currency,
      postings: [
        { accountId: await getSystemAccount(tx, 'provider_cash', t.currency), direction: 'debit', amount: t.amount },
        { accountId: await getUserAccount(tx, t.userId, 'salary', t.currency), direction: 'credit', amount: t.amount },
      ],
      metadata: { transferId: t.id },
    });
    await tx.update(transfers).set({ status: 'reversed', providerStatus: pt.providerStatus, updatedAt: now }).where(eq(transfers.id, t.id));
    if (t.transactionId) await tx.update(transactions).set({ status: 'reversed', updatedAt: now }).where(eq(transactions.id, t.transactionId));
    // The original record is kept; the reversal is a new, linked transaction (FR-27).
    await tx.insert(transactions).values({
      userId: t.userId,
      reference: newReference('REV', now),
      type: 'reversal',
      status: 'success',
      amount: t.amount,
      currency: t.currency,
      description: `Reversal of transfer to ${t.recipient.accountName}`,
      sourceLabel: `${t.recipient.accountName} · ${t.recipient.bankName}`,
      destinationLabel: 'Salary account',
      beneficiaryId: t.beneficiaryId,
      transferId: t.id,
      relatedTransactionId: t.transactionId,
      providerReference: t.reference,
      completedAt: now,
    });
    await notify(tx, {
      userId: t.userId,
      type: 'transfer_failed',
      title: 'Transfer reversed',
      body: `${formatMoney(t.amount, t.currency)} sent to ${t.recipient.accountName} was reversed and returned to your salary account.`,
      data: { transferId: t.id },
      dedupeKey: `transfer_reversed:${t.id}`,
      email: {
        subject: `Transfer reversed: ${formatMoney(t.amount, t.currency)}`,
        text: `The bank reversed a transfer of ${formatMoney(t.amount, t.currency)} to ${t.recipient.accountName}. The amount is back in your salary account.`,
      },
    });
  });
}

async function lockTransfer(tx: Tx, id: string): Promise<TransferRow | undefined> {
  const [row] = await tx.select({ userId: transfers.userId }).from(transfers).where(eq(transfers.id, id));
  if (!row) return undefined;
  await lockUser(tx, row.userId);
  const [t] = await tx.select().from(transfers).where(eq(transfers.id, id)).for('update');
  return t;
}

async function finishAllocation(tx: Tx, t: TransferRow, status: 'success' | 'failed', now: Date): Promise<void> {
  if (!t.allocationId) return;
  const [alloc] = await tx
    .update(splitAllocations)
    .set({ status, updatedAt: now, ...(status === 'failed' ? { allocatedAmount: 0 } : {}) })
    .where(eq(splitAllocations.id, t.allocationId))
    .returning({ executionId: splitAllocations.executionId });
  if (alloc) await refreshExecutionStatus(tx, alloc.executionId, now);
}

async function recordIssue(ctx: AppContext, kind: string, transferId: string, details: Record<string, unknown>): Promise<void> {
  ctx.log.error({ kind, transferId, details }, 'reconciliation issue');
  await ctx.db.insert(reconciliationIssues).values({ kind, subjectType: 'transfer', subjectId: transferId, details }).onConflictDoNothing();
}

/** Sends every queued transfer that is due. Safe to run concurrently (claims are atomic). */
export async function dispatchDueTransfers(ctx: AppContext, limit = 50): Promise<number> {
  const due = await ctx.db
    .select({ id: transfers.id })
    .from(transfers)
    .where(and(eq(transfers.status, 'queued'), or(isNull(transfers.nextAttemptAt), lte(transfers.nextAttemptAt, ctx.now()))))
    .limit(limit);
  for (const t of due) await dispatchTransfer(ctx, t.id);
  return due.length;
}

/**
 * Reconciles transfers whose outcome we do not know (timeouts), that a crash left mid-submission, or
 * that have been pending too long, against the provider's record. Only a transfer the provider has
 * NEVER seen is resent, and it is resent with the same reference/idempotency key.
 */
export async function reconcileOpenTransfers(ctx: AppContext, limit = 50): Promise<number> {
  const payments = ctx.payments;
  if (!payments) return 0;
  const now = ctx.now();
  const stuckBefore = new Date(now.getTime() - STUCK_MS);
  const rows = await ctx.db
    .select()
    .from(transfers)
    .where(
      or(
        and(eq(transfers.status, 'unknown'), lte(transfers.nextAttemptAt, now)),
        and(eq(transfers.status, 'submitting'), lt(transfers.updatedAt, stuckBefore)),
        and(eq(transfers.status, 'pending'), lt(transfers.updatedAt, stuckBefore)),
      ),
    )
    .limit(limit);

  for (const t of rows) {
    try {
      const pt = await payments.getTransfer(t.reference);
      await applyProviderTransfer(ctx, pt, 'reconcile');
      if (pt.status === 'pending') {
        await ctx.db.update(transfers).set({ updatedAt: now }).where(eq(transfers.id, t.id));
      }
    } catch (err) {
      if (err instanceof ProviderError && err.kind === 'not_found') {
        if (t.status === 'pending') {
          await recordIssue(ctx, 'pending_transfer_missing_at_provider', t.id, {});
        } else if (t.attempts >= MAX_ATTEMPTS) {
          await failTransfer(ctx, t.id, 'Could not be submitted to the bank after several attempts');
        } else {
          await ctx.db
            .update(transfers)
            .set({ status: 'queued', nextAttemptAt: new Date(now.getTime() + backoffMs(t.attempts)), updatedAt: now })
            .where(and(eq(transfers.id, t.id), inArray(transfers.status, ['unknown', 'submitting'])));
        }
      } else {
        ctx.log.warn({ transferId: t.id, err: (err as Error).message }, 'reconcile: provider unavailable');
        await ctx.db
          .update(transfers)
          .set({ nextAttemptAt: new Date(now.getTime() + backoffMs(t.attempts)), updatedAt: now })
          .where(eq(transfers.id, t.id));
      }
    }
  }
  return rows.length;
}

function sqlIncrement() {
  return sql`${transfers.attempts} + 1`;
}
