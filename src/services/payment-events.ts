import { and, eq, isNull } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { adminPayins, jobRuns, webhookEvents } from '../db/schema.js';
import { unauthorized } from '../lib/errors.js';
import type { PaymentWebhookEvent, ProviderPayment } from '../providers/payments/types.js';
import { ingestSalaryCredit } from './salary.js';
import { executeSplitForReceipt, type Trigger } from './splits.js';
import { applyProviderTransfer, dispatchTransfer } from './transfers.js';

/**
 * Entry point for payment-provider webhooks.
 * 1. Verify the signature over the raw body (reject otherwise).
 * 2. Store the event keyed by (provider, event id): duplicates are acknowledged and skipped.
 * 3. Apply it. Every handler is itself idempotent, so a redelivery after a crash is harmless.
 * Events can arrive out of order; handlers never regress a final state.
 */
export async function handlePaymentWebhook(
  ctx: AppContext,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
): Promise<{ status: 'processed' | 'duplicate' | 'ignored'; eventId: string }> {
  const payments = ctx.payments;
  if (!payments || !payments.verifyWebhook(rawBody, headers)) throw unauthorized('Invalid webhook signature', 'invalid_signature');

  const event = payments.parseWebhook(rawBody);
  const payload = JSON.parse(rawBody.toString('utf8'));
  const inserted = await ctx.db
    .insert(webhookEvents)
    .values({ provider: payments.name, eventId: event.eventId, eventType: event.type, payload })
    .onConflictDoNothing()
    .returning({ id: webhookEvents.id });
  if (inserted.length === 0) {
    const [prior] = await ctx.db
      .select({ processedAt: webhookEvents.processedAt })
      .from(webhookEvents)
      .where(and(eq(webhookEvents.provider, payments.name), eq(webhookEvents.eventId, event.eventId)));
    if (prior?.processedAt) return { status: 'duplicate', eventId: event.eventId };
  }

  try {
    const outcome = await applyPaymentEvent(ctx, event);
    await ctx.db
      .update(webhookEvents)
      .set({ processedAt: ctx.now(), error: null })
      .where(and(eq(webhookEvents.provider, payments.name), eq(webhookEvents.eventId, event.eventId)));
    return { status: outcome, eventId: event.eventId };
  } catch (err) {
    await ctx.db
      .update(webhookEvents)
      .set({ error: (err instanceof Error ? err.message : String(err)).slice(0, 1000) })
      .where(and(eq(webhookEvents.provider, payments.name), eq(webhookEvents.eventId, event.eventId)));
    throw err; // non-2xx makes the provider redeliver
  }
}

async function applyPaymentEvent(ctx: AppContext, event: PaymentWebhookEvent): Promise<'processed' | 'ignored'> {
  switch (event.kind) {
    case 'collection_credited': {
      if (event.payment.status !== 'success') return 'ignored';
      const res = await ingestSalaryCredit(ctx, {
        provider: ctx.payments!.name,
        providerReference: event.payment.reference,
        amount: event.payment.amountPaid || event.payment.amount,
        fee: event.payment.fee,
        currency: event.payment.currency,
        sender: event.payment.sender,
        receivedAt: event.payment.paidAt ?? ctx.now(),
        source: 'virtual_account',
        isTest: false,
        collectionAccountReference: event.payment.collectionAccountReference,
      });
      if ('unmatched' in res) {
        ctx.log.warn({ reference: event.payment.reference }, 'credit for unknown collection account');
        return 'ignored';
      }
      if (res.created) await splitAndDispatch(ctx, res.receiptId, 'automatic');
      return 'processed';
    }
    case 'payment_updated': {
      if (event.payment.metadata.purpose !== 'salary_test_payin') return 'ignored';
      await applyAdminPayinUpdate(ctx, event.payment);
      return 'processed';
    }
    case 'transfer_updated':
      await applyProviderTransfer(ctx, event.transfer, 'webhook');
      return 'processed';
    default:
      return 'ignored';
  }
}

/** Runs the split for a fresh receipt, then dispatches its transfers outside the request path. */
export async function splitAndDispatch(ctx: AppContext, receiptId: string, trigger: Trigger, adminId?: string) {
  const result = await executeSplitForReceipt(
    ctx,
    receiptId,
    trigger,
    adminId ? { type: 'admin', id: adminId } : { type: 'system' },
    adminId,
  );
  if (trigger === 'automatic') {
    // Recorded after the attempt completes (even when blocked), so the scheduler's missed-run job
    // only retries receipts whose attempt never finished (crash, outage).
    await ctx.db.insert(jobRuns).values({ job: 'auto_split_attempt', runKey: receiptId }).onConflictDoNothing();
  }
  if (result.outcome === 'executed' && result.transferIds.length) {
    ctx.background.run('dispatch-transfers', async () => {
      for (const id of result.transferIds) await dispatchTransfer(ctx, id);
    });
  }
  return result;
}

/**
 * Confirms an admin test pay-in (FR-32). The confirmed provider payment becomes a salary receipt
 * flagged is_test, then goes through exactly the same split logic as a real salary.
 */
export async function applyAdminPayinUpdate(ctx: AppContext, payment: ProviderPayment): Promise<void> {
  const [payin] = await ctx.db.select().from(adminPayins).where(eq(adminPayins.reference, payment.reference));
  if (!payin) return;
  if (payment.status === 'failed') {
    await ctx.db
      .update(adminPayins)
      .set({ status: 'failed', providerStatus: payment.providerStatus, failureReason: payment.failureReason })
      .where(and(eq(adminPayins.id, payin.id), eq(adminPayins.status, 'initiated')));
    return;
  }
  if (payment.status !== 'success') {
    await ctx.db.update(adminPayins).set({ providerStatus: payment.providerStatus }).where(eq(adminPayins.id, payin.id));
    return;
  }
  const res = await ingestSalaryCredit(ctx, {
    provider: ctx.payments!.name,
    providerReference: payment.reference,
    amount: payment.amountPaid || payment.amount,
    fee: payment.fee,
    currency: payment.currency,
    sender: { accountName: 'PaySplit admin test pay-in' },
    receivedAt: payment.paidAt ?? ctx.now(),
    source: 'admin_test_payin',
    isTest: true,
    userId: payin.userId,
  });
  if ('unmatched' in res) return;
  await ctx.db
    .update(adminPayins)
    .set({ status: 'confirmed', providerStatus: payment.providerStatus, salaryReceiptId: res.receiptId, confirmedAt: ctx.now() })
    .where(and(eq(adminPayins.id, payin.id), isNull(adminPayins.salaryReceiptId)));
  if (res.created) await splitAndDispatch(ctx, res.receiptId, 'admin_test', payin.adminId);
}
