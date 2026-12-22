import { and, eq, ne } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { kycVerifications, users } from '../db/schema.js';
import { keyedHash } from '../lib/crypto.js';
import { conflict, forbidden, tooMany, unprocessable } from '../lib/errors.js';
import type { IdType } from '../providers/kyc/types.js';
import { audit, type Actor } from './audit.js';
import { provisionCollectionAccount } from './collection-accounts.js';
import { notify } from './notifications.js';

type UserRow = typeof users.$inferSelect;
type KycRow = typeof kycVerifications.$inferSelect;

const MAX_IDENTITY_ATTEMPTS = 5;
const MAX_LIVENESS_ATTEMPTS = 5;

export type KycView = ReturnType<typeof kycView>;

export function kycView(ctx: AppContext, user: UserRow, kyc: KycRow | undefined) {
  const adapter = user.country ? ctx.verification.forCountry(user.country) : undefined;
  const status = (kyc?.status ?? 'not_started') as string;
  let nextStep: { action: string; description: string } | null = null;
  if (!user.country || !user.phone) nextStep = { action: 'complete_profile', description: 'Add your country and phone number: PATCH /v1/me' };
  else if (!adapter) nextStep = { action: 'region_unsupported', description: `Identity verification is not yet available for ${user.country}.` };
  else if (status === 'approved') nextStep = null;
  else if (status === 'rejected') nextStep = { action: 'contact_support', description: 'Verification was rejected. Contact support.' };
  else if (kyc?.identityStatus !== 'passed') nextStep = { action: 'submit_identity', description: `Submit your ${adapter.supportedIdTypes.join(' or ')}: POST /v1/kyc/identity` };
  else if (adapter.requiresLiveness && kyc.livenessStatus !== 'passed') nextStep = { action: 'submit_liveness', description: 'Take a selfie for the liveness check: POST /v1/kyc/liveness' };

  return {
    status,
    country: user.country,
    provider: adapter?.name ?? null,
    supportedIdTypes: adapter?.supportedIdTypes ?? [],
    livenessRequired: adapter?.requiresLiveness ?? false,
    idType: (kyc?.idType ?? null) as IdType | null,
    idNumberMasked: kyc?.idNumberLast4 ? `*******${kyc.idNumberLast4}` : null,
    identityStatus: kyc?.identityStatus ?? 'not_started',
    livenessStatus: kyc?.livenessStatus ?? 'not_started',
    identityAttemptsRemaining: Math.max(0, MAX_IDENTITY_ATTEMPTS - (kyc?.identityAttempts ?? 0)),
    livenessAttemptsRemaining: Math.max(0, MAX_LIVENESS_ATTEMPTS - (kyc?.livenessAttempts ?? 0)),
    failureReason: kyc?.failureReason ?? null,
    approvedAt: kyc?.approvedAt ?? null,
    nextStep,
  };
}

export async function getKyc(ctx: AppContext, userId: string): Promise<KycRow | undefined> {
  const [row] = await ctx.db.select().from(kycVerifications).where(eq(kycVerifications.userId, userId));
  return row;
}

function requireAdapter(ctx: AppContext, user: UserRow) {
  if (!user.country || !user.phone) throw forbidden('profile_incomplete', 'Add your country and phone number before verification.', { nextStep: 'PATCH /v1/me' });
  const adapter = ctx.verification.forCountry(user.country);
  if (!adapter) throw unprocessable('kyc_region_unsupported', `Identity verification is not yet available for ${user.country}.`);
  return adapter;
}

async function setStatus(ctx: AppContext, userId: string, patch: Partial<KycRow>): Promise<KycRow> {
  const [row] = await ctx.db
    .update(kycVerifications)
    .set({ ...patch, updatedAt: ctx.now() })
    .where(eq(kycVerifications.userId, userId))
    .returning();
  if (patch.status) await ctx.db.update(users).set({ kycStatus: patch.status, updatedAt: ctx.now() }).where(eq(users.id, userId));
  return row!;
}

/** Step 1: BVN or NIN identity check against the regional provider. */
export async function submitIdentity(ctx: AppContext, user: UserRow, input: { idType: IdType; idNumber: string }, actor: Actor) {
  const adapter = requireAdapter(ctx, user);
  if (!adapter.supportedIdTypes.includes(input.idType)) {
    throw unprocessable('id_type_unsupported', `Use one of: ${adapter.supportedIdTypes.join(', ')}`);
  }
  let kyc = await getKyc(ctx, user.id);
  if (kyc?.status === 'approved') throw conflict('kyc_already_approved', 'Your identity is already verified.');
  if (kyc?.status === 'rejected') throw forbidden('kyc_rejected', 'Verification was rejected. Contact support.');
  if (kyc?.identityStatus === 'passed') throw conflict('identity_already_verified', 'Identity is verified. Continue with the liveness check.');
  if ((kyc?.identityAttempts ?? 0) >= MAX_IDENTITY_ATTEMPTS) throw tooMany('Too many identity attempts. Contact support.');

  const idHash = keyedHash(ctx.config.HASH_PEPPER, `${input.idType}:${input.idNumber}`);
  if (ctx.config.KYC_ENFORCE_UNIQUE_IDENTITY) {
    const [taken] = await ctx.db
      .select({ id: kycVerifications.id })
      .from(kycVerifications)
      .where(and(eq(kycVerifications.idNumberHash, idHash), eq(kycVerifications.identityStatus, 'passed'), ne(kycVerifications.userId, user.id)));
    if (taken) throw conflict('identity_in_use', 'This identity number is already linked to another PaySplit account.');
  }

  if (!kyc) {
    await ctx.db
      .insert(kycVerifications)
      .values({ userId: user.id, country: user.country!, provider: adapter.name, status: 'in_progress' })
      .onConflictDoNothing();
    kyc = (await getKyc(ctx, user.id))!;
  }
  await setStatus(ctx, user.id, {
    status: 'in_progress',
    provider: adapter.name,
    country: user.country!,
    idType: input.idType,
    idNumberEnc: ctx.cipher.encrypt(input.idNumber),
    idNumberHash: idHash,
    idNumberLast4: input.idNumber.slice(-4),
    identityAttempts: kyc.identityAttempts + 1,
  });

  // Provider errors (outage) propagate as 503 and leave the attempt counted but status unchanged.
  const result = await adapter.verifyIdentity({ idType: input.idType, idNumber: input.idNumber, firstName: user.firstName, lastName: user.lastName });
  const attempts = kyc.identityAttempts + 1;

  let row: KycRow;
  if (result.outcome === 'passed') {
    row = await setStatus(ctx, user.id, {
      identityStatus: 'passed',
      failureReason: null,
      providerData: { identity: result.raw },
      status: adapter.requiresLiveness ? 'in_progress' : 'approved',
      ...(adapter.requiresLiveness ? {} : { approvedAt: ctx.now() }),
    });
    if (!adapter.requiresLiveness) await onApproved(ctx, user.id);
  } else {
    const exhausted = attempts >= MAX_IDENTITY_ATTEMPTS;
    row = await setStatus(ctx, user.id, {
      identityStatus: 'failed',
      failureReason: result.reason,
      status: exhausted ? 'rejected' : 'action_required',
    });
    if (exhausted) await onRejected(ctx, user.id, result.reason);
  }
  await audit(ctx.db, actor, 'kyc.identity_submitted', { type: 'user', id: user.id }, { idType: input.idType, outcome: result.outcome, provider: adapter.name });
  const [fresh] = await ctx.db.select().from(users).where(eq(users.id, user.id));
  return kycView(ctx, fresh!, row);
}

/** Step 2: liveness + selfie-to-ID face match. Approval unlocks financial features and provisions the salary account. */
export async function submitLiveness(ctx: AppContext, user: UserRow, input: { selfieImage: string }, actor: Actor) {
  const adapter = requireAdapter(ctx, user);
  const kyc = await getKyc(ctx, user.id);
  if (kyc?.status === 'approved') throw conflict('kyc_already_approved', 'Your identity is already verified.');
  if (kyc?.status === 'rejected') throw forbidden('kyc_rejected', 'Verification was rejected. Contact support.');
  if (!kyc || kyc.identityStatus !== 'passed' || !kyc.idNumberEnc || !kyc.idType) {
    throw forbidden('identity_required', 'Verify your BVN or NIN first.', { nextStep: 'POST /v1/kyc/identity' });
  }
  if (kyc.livenessAttempts >= MAX_LIVENESS_ATTEMPTS) throw tooMany('Too many liveness attempts. Contact support.');
  await setStatus(ctx, user.id, { livenessAttempts: kyc.livenessAttempts + 1 });

  const result = await adapter.verifyLiveness({
    idType: kyc.idType as IdType,
    idNumber: ctx.cipher.decrypt(kyc.idNumberEnc),
    selfieBase64: input.selfieImage,
  });
  const attempts = kyc.livenessAttempts + 1;
  let row: KycRow;
  if (result.outcome === 'passed') {
    row = await setStatus(ctx, user.id, {
      livenessStatus: 'passed',
      status: 'approved',
      approvedAt: ctx.now(),
      failureReason: null,
      providerData: { ...kyc.providerData, liveness: { livenessScore: result.livenessScore, faceMatchScore: result.faceMatchScore } },
    });
    await onApproved(ctx, user.id);
  } else {
    const exhausted = attempts >= MAX_LIVENESS_ATTEMPTS || !result.retryable;
    row = await setStatus(ctx, user.id, {
      livenessStatus: 'failed',
      failureReason: result.reason,
      status: exhausted ? 'rejected' : 'action_required',
    });
    if (exhausted) await onRejected(ctx, user.id, result.reason);
  }
  await audit(ctx.db, actor, 'kyc.liveness_submitted', { type: 'user', id: user.id }, { outcome: result.outcome, provider: adapter.name });
  const [fresh] = await ctx.db.select().from(users).where(eq(users.id, user.id));
  return kycView(ctx, fresh!, row);
}

async function onApproved(ctx: AppContext, userId: string): Promise<void> {
  await notify(ctx.db, {
    userId,
    type: 'verification',
    title: 'Identity verified',
    body: 'Your identity is verified. Financial features are now unlocked and your salary account is being set up.',
    dedupeKey: `kyc_approved:${userId}`,
    email: {
      subject: 'Your identity has been verified',
      text: 'Your identity verification was approved. Your dedicated salary account is being created; we will email its details as soon as it is ready.',
    },
  });
  // Provision outside the request path; the scheduler retries if this attempt fails.
  ctx.background.run('provision-collection-account', () => provisionCollectionAccount(ctx, userId));
}

async function onRejected(ctx: AppContext, userId: string, reason: string): Promise<void> {
  await notify(ctx.db, {
    userId,
    type: 'verification',
    title: 'Verification unsuccessful',
    body: `We could not verify your identity: ${reason}`,
    dedupeKey: `kyc_rejected:${userId}`,
    email: {
      subject: 'We could not verify your identity',
      text: `Your identity verification was not successful.\n\nReason: ${reason}\n\nFinancial features stay locked. Please contact support for help.`,
    },
  });
}
