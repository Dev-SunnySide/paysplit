import crypto from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { jwtVerify, SignJWT } from 'jose';
import type { AppContext } from '../context.js';
import { sessions } from '../db/schema.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { unauthorized } from '../lib/errors.js';

export type SubjectType = 'user' | 'admin';
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const REFRESH_TOKEN_TTL_DAYS = 30;
const ISSUER = 'paysplit-api';

const secretKey = (ctx: AppContext) => new TextEncoder().encode(ctx.config.JWT_SECRET);
const audienceOf = (t: SubjectType) => `paysplit:${t}`;

export type TokenPair = { accessToken: string; refreshToken: string; tokenType: 'Bearer'; expiresIn: number };

export async function issueTokens(
  ctx: AppContext,
  subject: { type: SubjectType; id: string; tokenVersion: number },
  meta: { userAgent?: string; ip?: string },
  familyId: string = crypto.randomUUID(),
): Promise<TokenPair> {
  // Issue and verify against the same clock (ctx.now), so tokens behave consistently.
  const iat = Math.floor(ctx.now().getTime() / 1000);
  const accessToken = await new SignJWT({ ver: subject.tokenVersion })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(subject.id)
    .setIssuer(ISSUER)
    .setAudience(audienceOf(subject.type))
    .setIssuedAt(iat)
    .setExpirationTime(iat + ACCESS_TOKEN_TTL_SECONDS)
    .sign(secretKey(ctx));
  const refreshToken = randomToken(32);
  await ctx.db.insert(sessions).values({
    subjectType: subject.type,
    subjectId: subject.id,
    tokenHash: sha256(refreshToken),
    familyId,
    userAgent: meta.userAgent?.slice(0, 300) ?? null,
    ip: meta.ip ?? null,
    expiresAt: new Date(ctx.now().getTime() + REFRESH_TOKEN_TTL_DAYS * 86_400_000),
  });
  return { accessToken, refreshToken, tokenType: 'Bearer', expiresIn: ACCESS_TOKEN_TTL_SECONDS };
}

export async function verifyAccessToken(ctx: AppContext, token: string, type: SubjectType): Promise<{ id: string; ver: number }> {
  try {
    const { payload } = await jwtVerify(token, secretKey(ctx), {
      issuer: ISSUER,
      audience: audienceOf(type),
      algorithms: ['HS256'],
      currentDate: ctx.now(),
    });
    if (!payload.sub || typeof payload.ver !== 'number') throw new Error('malformed');
    return { id: payload.sub, ver: payload.ver };
  } catch {
    throw unauthorized('Invalid or expired access token', 'invalid_token');
  }
}

/**
 * Rotates a refresh token. Presenting a token that was already rotated or revoked is treated as
 * theft: the whole session family is revoked and the caller must sign in again.
 */
export async function rotateRefreshToken(
  ctx: AppContext,
  token: string,
  type: SubjectType,
  meta: { userAgent?: string; ip?: string },
  loadVersion: (id: string) => Promise<number | null>,
): Promise<{ pair: TokenPair; subjectId: string; reuseDetected: false } | { reuseDetected: true; subjectId: string }> {
  const [session] = await ctx.db.select().from(sessions).where(and(eq(sessions.tokenHash, sha256(token)), eq(sessions.subjectType, type)));
  if (!session) throw unauthorized('Invalid refresh token', 'invalid_token');
  if (session.revokedAt || session.rotatedAt) {
    await revokeFamily(ctx, session.familyId);
    return { reuseDetected: true, subjectId: session.subjectId };
  }
  if (session.expiresAt.getTime() <= ctx.now().getTime()) throw unauthorized('Refresh token expired', 'invalid_token');
  const version = await loadVersion(session.subjectId);
  if (version === null) throw unauthorized('Account unavailable', 'invalid_token');

  // Conditional update: only one concurrent refresh can win the rotation.
  const claimed = await ctx.db
    .update(sessions)
    .set({ rotatedAt: ctx.now() })
    .where(and(eq(sessions.id, session.id), isNull(sessions.rotatedAt), isNull(sessions.revokedAt)))
    .returning({ id: sessions.id });
  if (claimed.length === 0) {
    await revokeFamily(ctx, session.familyId);
    return { reuseDetected: true, subjectId: session.subjectId };
  }
  const pair = await issueTokens(ctx, { type, id: session.subjectId, tokenVersion: version }, meta, session.familyId);
  return { pair, subjectId: session.subjectId, reuseDetected: false };
}

export async function revokeRefreshToken(ctx: AppContext, token: string, type: SubjectType): Promise<void> {
  await ctx.db
    .update(sessions)
    .set({ revokedAt: ctx.now() })
    .where(and(eq(sessions.tokenHash, sha256(token)), eq(sessions.subjectType, type), isNull(sessions.revokedAt)));
}

export async function revokeFamily(ctx: AppContext, familyId: string): Promise<void> {
  await ctx.db.update(sessions).set({ revokedAt: ctx.now() }).where(and(eq(sessions.familyId, familyId), isNull(sessions.revokedAt)));
}

export async function revokeAllSessions(ctx: AppContext, type: SubjectType, subjectId: string): Promise<void> {
  await ctx.db
    .update(sessions)
    .set({ revokedAt: ctx.now() })
    .where(and(eq(sessions.subjectType, type), eq(sessions.subjectId, subjectId), isNull(sessions.revokedAt)));
}
