import { and, desc, eq, gte, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { oneTimeTokens } from '../db/schema.js';
import { keyedHash, randomNumericCode, randomToken, safeEqualHex } from '../lib/crypto.js';
import { badRequest } from '../lib/errors.js';
import type { SubjectType } from './tokens.js';

export const PASSWORD_RULES = 'At least 10 characters, with an uppercase letter, a lowercase letter and a number.';
export const Password = z
  .string()
  .min(10, PASSWORD_RULES)
  .max(128)
  .refine((p) => /[A-Z]/.test(p) && /[a-z]/.test(p) && /[0-9]/.test(p), PASSWORD_RULES)
  .describe(PASSWORD_RULES);
export const Email = z
  .email()
  .max(254)
  .transform((e) => e.trim().toLowerCase());

const CODE_TTL_MS = 15 * 60_000;
const RESET_TTL_MS = 30 * 60_000;
const MAX_CODE_ATTEMPTS = 5;

/** Creates a 6-digit email verification code (stored as a keyed hash). Returns the plain code to email. */
export async function createEmailCode(ctx: AppContext, userId: string): Promise<string> {
  const code = randomNumericCode(6);
  // Invalidate older codes so only the latest one works.
  await ctx.db
    .update(oneTimeTokens)
    .set({ consumedAt: ctx.now() })
    .where(and(eq(oneTimeTokens.purpose, 'email_verification'), eq(oneTimeTokens.subjectId, userId), isNull(oneTimeTokens.consumedAt)));
  await ctx.db.insert(oneTimeTokens).values({
    purpose: 'email_verification',
    subjectType: 'user',
    subjectId: userId,
    tokenHash: keyedHash(ctx.config.HASH_PEPPER, `email:${userId}:${code}`),
    expiresAt: new Date(ctx.now().getTime() + CODE_TTL_MS),
  });
  return code;
}

/** How many verification codes were issued recently (resend rate limiting). */
export async function recentEmailCodes(ctx: AppContext, userId: string, windowMs: number): Promise<number> {
  const rows = await ctx.db
    .select({ id: oneTimeTokens.id })
    .from(oneTimeTokens)
    .where(
      and(
        eq(oneTimeTokens.purpose, 'email_verification'),
        eq(oneTimeTokens.subjectId, userId),
        gte(oneTimeTokens.createdAt, new Date(ctx.now().getTime() - windowMs)),
      ),
    );
  return rows.length;
}

export async function consumeEmailCode(ctx: AppContext, userId: string, code: string): Promise<void> {
  const [token] = await ctx.db
    .select()
    .from(oneTimeTokens)
    .where(and(eq(oneTimeTokens.purpose, 'email_verification'), eq(oneTimeTokens.subjectId, userId), isNull(oneTimeTokens.consumedAt)))
    .orderBy(desc(oneTimeTokens.createdAt))
    .limit(1);
  const invalid = badRequest('invalid_code', 'The code is invalid or has expired. Request a new one.');
  if (!token || token.expiresAt.getTime() < ctx.now().getTime() || token.attempts >= MAX_CODE_ATTEMPTS) throw invalid;
  const ok = safeEqualHex(token.tokenHash, keyedHash(ctx.config.HASH_PEPPER, `email:${userId}:${code}`));
  if (!ok) {
    await ctx.db.update(oneTimeTokens).set({ attempts: token.attempts + 1 }).where(eq(oneTimeTokens.id, token.id));
    throw invalid;
  }
  await ctx.db.update(oneTimeTokens).set({ consumedAt: ctx.now() }).where(and(eq(oneTimeTokens.id, token.id), isNull(oneTimeTokens.consumedAt)));
}

export async function createResetToken(ctx: AppContext, subjectType: SubjectType, subjectId: string): Promise<string> {
  const token = randomToken(32);
  await ctx.db
    .update(oneTimeTokens)
    .set({ consumedAt: ctx.now() })
    .where(and(eq(oneTimeTokens.purpose, 'password_reset'), eq(oneTimeTokens.subjectType, subjectType), eq(oneTimeTokens.subjectId, subjectId), isNull(oneTimeTokens.consumedAt)));
  await ctx.db.insert(oneTimeTokens).values({
    purpose: 'password_reset',
    subjectType,
    subjectId,
    tokenHash: keyedHash(ctx.config.HASH_PEPPER, `reset:${token}`),
    expiresAt: new Date(ctx.now().getTime() + RESET_TTL_MS),
  });
  return token;
}

/** Validates and consumes a password reset token, returning whose password to change. */
export async function consumeResetToken(ctx: AppContext, subjectType: SubjectType, token: string): Promise<string> {
  const [row] = await ctx.db
    .update(oneTimeTokens)
    .set({ consumedAt: ctx.now() })
    .where(
      and(
        eq(oneTimeTokens.purpose, 'password_reset'),
        eq(oneTimeTokens.subjectType, subjectType),
        eq(oneTimeTokens.tokenHash, keyedHash(ctx.config.HASH_PEPPER, `reset:${token}`)),
        isNull(oneTimeTokens.consumedAt),
        gte(oneTimeTokens.expiresAt, ctx.now()),
      ),
    )
    .returning({ subjectId: oneTimeTokens.subjectId });
  if (!row) throw badRequest('invalid_token', 'The reset link is invalid or has expired.');
  return row.subjectId;
}
