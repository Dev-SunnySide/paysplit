import { and, eq, isNull, lt, or } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { collectionAccounts, reconciliationIssues } from '../db/schema.js';
import { ingestSalaryCredit } from './salary.js';
import { splitAndDispatch } from './payment-events.js';

/**
 * Pulls credits from the provider's record of truth for each active collection account and
 * imports any we never heard about (e.g. a webhook that was lost). Import is idempotent
 * (unique provider reference), so overlapping with webhooks is safe. Missed credits are
 * also recorded as reconciliation issues so operators can see the webhook gap.
 */
export async function reconcileCollectionCredits(ctx: AppContext, opts: { force?: boolean } = {}): Promise<number> {
  const payments = ctx.payments;
  if (!payments) return 0;
  const staleBefore = new Date(ctx.now().getTime() - 60 * 60_000);
  const accounts = await ctx.db
    .select()
    .from(collectionAccounts)
    .where(
      and(
        eq(collectionAccounts.status, 'active'),
        opts.force ? undefined : or(isNull(collectionAccounts.lastReconciledAt), lt(collectionAccounts.lastReconciledAt, staleBefore)),
      ),
    )
    .limit(opts.force ? 500 : 25);

  let imported = 0;
  for (const acct of accounts) {
    try {
      for (let page = 1; page <= 4; page++) {
        const { items, total } = await payments.listCollectionCredits(acct.providerReference, page, 50);
        for (const p of items) {
          if (p.status !== 'success') continue;
          const res = await ingestSalaryCredit(ctx, {
            provider: payments.name,
            providerReference: p.reference,
            amount: p.amountPaid || p.amount,
            fee: p.fee,
            currency: p.currency,
            sender: p.sender,
            receivedAt: p.paidAt ?? ctx.now(),
            source: 'virtual_account',
            isTest: false,
            collectionAccountReference: acct.providerReference,
          });
          if ('created' in res && res.created) {
            imported++;
            await ctx.db
              .insert(reconciliationIssues)
              .values({ kind: 'missed_webhook_credit', subjectType: 'salary_receipt', subjectId: res.receiptId, details: { providerReference: p.reference } })
              .onConflictDoNothing();
            await splitAndDispatch(ctx, res.receiptId, 'automatic');
          }
        }
        if (page * 50 >= total) break;
      }
      await ctx.db.update(collectionAccounts).set({ lastReconciledAt: ctx.now() }).where(eq(collectionAccounts.id, acct.id));
    } catch (err) {
      ctx.log.warn({ accountId: acct.id, err: (err as Error).message }, 'collection reconciliation failed');
    }
  }
  return imported;
}
