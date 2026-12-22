import { and, eq, isNull, lt } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { collectionAccounts, kycVerifications, users } from '../db/schema.js';
import { ProviderError } from '../providers/provider-error.js';
import { audit } from './audit.js';
import { notify } from './notifications.js';

/**
 * Provisions the user's dedicated salary collection (virtual) account once KYC is approved (FR-07).
 * Idempotent: the provider reference is derived from the user id, and the provider call carries
 * a matching idempotency key, so repeated attempts return the same account.
 */
export async function provisionCollectionAccount(ctx: AppContext, userId: string): Promise<typeof collectionAccounts.$inferSelect | null> {
  const payments = ctx.payments;
  const [user] = await ctx.db.select().from(users).where(eq(users.id, userId));
  if (!user || user.kycStatus !== 'approved') return null;
  const [kyc] = await ctx.db.select().from(kycVerifications).where(eq(kycVerifications.userId, userId));
  if (!kyc?.idNumberEnc || !kyc.idType) return null;

  const reference = `PSVA-${user.id.replace(/-/g, '')}`;
  await ctx.db
    .insert(collectionAccounts)
    .values({ userId, provider: payments?.name ?? 'unconfigured', providerReference: reference, status: 'pending', currency: user.currency })
    .onConflictDoNothing();
  const [existing] = await ctx.db.select().from(collectionAccounts).where(eq(collectionAccounts.userId, userId));
  if (!existing || existing.status === 'active' || !payments) return existing ?? null;

  await ctx.db
    .update(collectionAccounts)
    .set({ attempts: existing.attempts + 1, updatedAt: ctx.now() })
    .where(eq(collectionAccounts.id, existing.id));

  try {
    let result;
    try {
      result = await payments.createCollectionAccount({
        reference,
        customer: { email: user.email, name: `${user.firstName} ${user.lastName}`, externalId: user.id },
        accountName: `${user.firstName} ${user.lastName}`,
        currency: user.currency,
        identity: { type: kyc.idType as 'BVN' | 'NIN', number: ctx.cipher.decrypt(kyc.idNumberEnc) },
      });
    } catch (err) {
      // Created on an earlier attempt whose response we lost: fetch it instead.
      if (err instanceof ProviderError && err.code === 'duplicate_reference') result = await payments.getCollectionAccount(reference);
      else throw err;
    }
    const acct = result.accounts[0];
    const status = result.status === 'active' && acct ? 'active' : result.status === 'failed' ? 'failed' : 'pending';
    const [updated] = await ctx.db
      .update(collectionAccounts)
      .set({
        status,
        accountNumber: acct?.accountNumber ?? null,
        accountName: acct?.accountName ?? null,
        bankName: acct?.bankName ?? null,
        bankCode: acct?.bankCode ?? null,
        failureReason: result.failureReason,
        updatedAt: ctx.now(),
      })
      .where(eq(collectionAccounts.id, existing.id))
      .returning();
    if (status === 'active') {
      await notify(ctx.db, {
        userId,
        type: 'account',
        title: 'Your salary account is ready',
        body: `Share ${acct!.accountNumber} (${acct!.bankName}) with your employer to receive salary.`,
        dedupeKey: `collection_ready:${userId}`,
        email: {
          subject: 'Your PaySplit salary account is ready',
          text: `Your dedicated salary account is ready.\n\nBank: ${acct!.bankName}\nAccount number: ${acct!.accountNumber}\nAccount name: ${acct!.accountName}\n\nShare these details with your employer or payroll team.`,
        },
      });
      await audit(ctx.db, { type: 'system' }, 'collection_account.provisioned', { type: 'user', id: userId });
    }
    return updated ?? null;
  } catch (err) {
    const definitive = err instanceof ProviderError && err.kind === 'definitive';
    const reason = err instanceof Error ? err.message : String(err);
    ctx.log.warn({ userId, reason, definitive }, 'collection account provisioning failed');
    const [updated] = await ctx.db
      .update(collectionAccounts)
      .set({ status: definitive ? 'failed' : 'pending', failureReason: reason.slice(0, 500), updatedAt: ctx.now() })
      .where(eq(collectionAccounts.id, existing.id))
      .returning();
    return updated ?? null;
  }
}

/** Scheduler: retry provisioning that is still pending (transient failures) or not yet started. */
export async function retryPendingProvisioning(ctx: AppContext): Promise<number> {
  const stale = new Date(ctx.now().getTime() - 60_000);
  const rows = await ctx.db
    .select({ userId: collectionAccounts.userId })
    .from(collectionAccounts)
    .where(and(eq(collectionAccounts.status, 'pending'), lt(collectionAccounts.updatedAt, stale), lt(collectionAccounts.attempts, 20)))
    .limit(20);
  // Approved users whose provisioning never started (e.g. the process died right after approval).
  const missing = await ctx.db
    .select({ userId: users.id })
    .from(users)
    .leftJoin(collectionAccounts, eq(collectionAccounts.userId, users.id))
    .where(and(eq(users.kycStatus, 'approved'), isNull(collectionAccounts.id)))
    .limit(20);
  const all = [...rows, ...missing];
  for (const r of all) await provisionCollectionAccount(ctx, r.userId);
  return all.length;
}
