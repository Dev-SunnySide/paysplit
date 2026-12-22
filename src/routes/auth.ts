import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { users } from '../db/schema.js';
import { TokenPairDto, toUserDto, UserDto } from '../http/dto.js';
import { requireUser, userOf } from '../http/guards.js';
import { commonErrors, Ok } from '../http/schemas.js';
import { getDummyPasswordHash, hashPassword, verifyPassword } from '../lib/crypto.js';
import { badRequest, forbidden, isUniqueViolation, unauthorized } from '../lib/errors.js';
import { audit } from '../services/audit.js';
import { consumeEmailCode, consumeResetToken, createEmailCode, createResetToken, Email, Password, PASSWORD_RULES, recentEmailCodes } from '../services/auth.js';
import { getUserAccount } from '../services/ledger.js';
import { kickEmails } from '../services/email-outbox.js';
import { notify, queueEmail } from '../services/notifications.js';
import { issueTokens, revokeAllSessions, revokeRefreshToken, rotateRefreshToken } from '../services/tokens.js';

const AUTH_LIMIT = { rateLimit: { max: 10, timeWindow: '15 minutes' } };
const Accepted = z.object({ message: z.string() });

export async function authRoutes(app: FastifyInstance, ctx: AppContext) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const meta = (req: { headers: Record<string, unknown>; ip: string }) => ({ userAgent: String(req.headers['user-agent'] ?? ''), ip: req.ip });

  r.post(
    '/auth/register',
    {
      config: AUTH_LIMIT,
      schema: {
        tags: ['Auth'],
        summary: 'Register a new account',
        description: `Creates the account and emails a 6-digit verification code. Password rules: ${PASSWORD_RULES} The response is identical whether or not the email is already registered (prevents account enumeration).`,
        body: z
          .object({
            firstName: z.string().trim().min(1).max(80),
            lastName: z.string().trim().min(1).max(80),
            email: Email,
            password: Password,
            confirmPassword: z.string(),
          })
          .refine((b) => b.password === b.confirmPassword, { message: 'Passwords do not match', path: ['confirmPassword'] }),
        response: { 202: Accepted, ...commonErrors },
      },
    },
    async (req, reply) => {
      const { firstName, lastName, email, password } = req.body;
      const message = 'If this email can be registered, a verification code has been sent to it.';
      const [existing] = await ctx.db.select().from(users).where(eq(users.email, email));
      if (existing) {
        if (existing.emailVerifiedAt) {
          await queueEmail(ctx.db, {
            dedupeKey: `dup-register:${existing.id}:${ctx.now().toISOString().slice(0, 13)}`,
            to: email,
            subject: 'Someone tried to register with your email',
            text: `Hi ${existing.firstName},\n\nSomeone tried to create a PaySplit account with this email address. You already have an account, so nothing changed. If it was you, sign in or reset your password.\n\n— PaySplit`,
          });
        } else if ((await recentEmailCodes(ctx, existing.id, 60_000)) === 0) {
          await sendVerificationCode(ctx, existing.id, email, existing.firstName);
        }
        return reply.status(202).send({ message });
      }
      const passwordHash = await hashPassword(password);
      try {
        const user = await ctx.db.transaction(async (tx) => {
          const [u] = await tx.insert(users).values({ firstName, lastName, email, passwordHash }).returning();
          await getUserAccount(tx, u!.id, 'salary', u!.currency);
          await getUserAccount(tx, u!.id, 'payout_clearing', u!.currency);
          await audit(tx, { type: 'user', id: u!.id, ip: req.ip }, 'user.registered', { type: 'user', id: u!.id });
          return u!;
        });
        await sendVerificationCode(ctx, user.id, email, firstName);
      } catch (err) {
        if (!isUniqueViolation(err)) throw err; // concurrent duplicate registration: same generic answer
      }
      return reply.status(202).send({ message });
    },
  );

  r.post(
    '/auth/verify-email',
    {
      config: AUTH_LIMIT,
      schema: {
        tags: ['Auth'],
        summary: 'Verify email with the 6-digit code and sign in',
        body: z.object({ email: Email, code: z.string().regex(/^\d{6}$/) }),
        response: { 200: z.object({ user: UserDto, tokens: TokenPairDto }), ...commonErrors },
      },
    },
    async (req) => {
      const [user] = await ctx.db.select().from(users).where(eq(users.email, req.body.email));
      if (!user) throw badRequest('invalid_code', 'The code is invalid or has expired. Request a new one.');
      if (!user.emailVerifiedAt) {
        await consumeEmailCode(ctx, user.id, req.body.code);
        await ctx.db.update(users).set({ emailVerifiedAt: ctx.now(), updatedAt: ctx.now() }).where(eq(users.id, user.id));
        await notify(ctx.db, {
          userId: user.id,
          type: 'welcome',
          title: 'Welcome to PaySplit',
          body: 'Your email is verified. Next: add your country and phone number, then verify your identity.',
          dedupeKey: `welcome:${user.id}`,
          email: {
            subject: 'Welcome to PaySplit',
            text: 'Your email is verified. Next steps:\n1. Add your country and phone number.\n2. Verify your identity (BVN or NIN + a selfie).\n3. Share your dedicated salary account with your employer and set up your split rules.',
          },
        });
        await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'user.email_verified', { type: 'user', id: user.id });
      } else {
        throw badRequest('already_verified', 'This email is already verified. Sign in instead.');
      }
      const [fresh] = await ctx.db.select().from(users).where(eq(users.id, user.id));
      const tokens = await issueTokens(ctx, { type: 'user', id: user.id, tokenVersion: fresh!.tokenVersion }, meta(req));
      return { user: toUserDto(fresh!, ctx.now()), tokens };
    },
  );

  r.post(
    '/auth/resend-verification',
    {
      config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
      schema: {
        tags: ['Auth'],
        summary: 'Resend the email verification code',
        description: 'At most one code per minute and five per hour per account. Always answers 202.',
        body: z.object({ email: Email }),
        response: { 202: Accepted, ...commonErrors },
      },
    },
    async (req, reply) => {
      const [user] = await ctx.db.select().from(users).where(eq(users.email, req.body.email));
      if (user && !user.emailVerifiedAt) {
        const lastMinute = await recentEmailCodes(ctx, user.id, 60_000);
        const lastHour = await recentEmailCodes(ctx, user.id, 3_600_000);
        if (lastMinute === 0 && lastHour < 5) await sendVerificationCode(ctx, user.id, user.email, user.firstName);
      }
      return reply.status(202).send({ message: 'If the account exists and is unverified, a new code has been sent.' });
    },
  );

  r.post(
    '/auth/login',
    {
      config: AUTH_LIMIT,
      schema: {
        tags: ['Auth'],
        summary: 'Sign in with email and password',
        body: z.object({ email: Email, password: z.string().min(1).max(128) }),
        response: { 200: z.object({ user: UserDto, tokens: TokenPairDto }), ...commonErrors },
      },
    },
    async (req) => {
      const [user] = await ctx.db.select().from(users).where(eq(users.email, req.body.email));
      // Always run a hash comparison so response time does not reveal whether the email exists.
      const ok = await verifyPassword(req.body.password, user?.passwordHash ?? (await getDummyPasswordHash()));
      if (!user || !ok || user.status !== 'active') {
        await audit(ctx.db, { type: 'user', id: user?.id ?? null, ip: req.ip }, 'auth.login_failed', undefined, {});
        throw unauthorized('Email or password is incorrect', 'invalid_credentials');
      }
      if (!user.emailVerifiedAt) {
        throw forbidden('email_not_verified', 'Verify your email before signing in.', { nextStep: 'POST /v1/auth/verify-email' });
      }
      const tokens = await issueTokens(ctx, { type: 'user', id: user.id, tokenVersion: user.tokenVersion }, meta(req));
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'auth.login', { type: 'user', id: user.id });
      await notify(ctx.db, {
        userId: user.id,
        type: 'security',
        title: 'New sign-in',
        body: `New sign-in from ${meta(req).userAgent || 'an unknown device'}.`,
        dedupeKey: `login:${user.id}:${tokens.refreshToken.slice(0, 16)}`,
        email: {
          subject: 'New sign-in to your PaySplit account',
          text: `We noticed a new sign-in to your account.\n\nTime: ${ctx.now().toISOString()}\nDevice: ${meta(req).userAgent || 'unknown'}\nIP: ${req.ip}\n\nIf this wasn't you, reset your password immediately.`,
        },
      });
      return { user: toUserDto(user, ctx.now()), tokens };
    },
  );

  r.post(
    '/auth/refresh',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['Auth'],
        summary: 'Exchange a refresh token for a new token pair (rotation)',
        description: 'Refresh tokens are single use. Re-using a rotated token revokes every session in its family.',
        body: z.object({ refreshToken: z.string().min(10) }),
        response: { 200: TokenPairDto, ...commonErrors },
      },
    },
    async (req) => {
      const result = await rotateRefreshToken(ctx, req.body.refreshToken, 'user', meta(req), async (id) => {
        const [u] = await ctx.db.select().from(users).where(eq(users.id, id));
        return u && u.status === 'active' ? u.tokenVersion : null;
      });
      if (result.reuseDetected) {
        await audit(ctx.db, { type: 'user', id: result.subjectId, ip: req.ip }, 'auth.refresh_token_reuse', { type: 'user', id: result.subjectId });
        await notify(ctx.db, {
          userId: result.subjectId,
          type: 'security',
          title: 'Sessions signed out',
          body: 'An old sign-in token was reused, so we signed out your sessions to protect you.',
          dedupeKey: `refresh_reuse:${result.subjectId}:${ctx.now().toISOString().slice(0, 16)}`,
          email: { subject: 'We signed you out for your security', text: 'A previously used sign-in token was presented again. As a precaution we signed out all sessions in that chain. Sign in again, and reset your password if you did not expect this.' },
        });
        throw unauthorized('Refresh token already used; please sign in again', 'refresh_token_reused');
      }
      return result.pair;
    },
  );

  r.post(
    '/auth/logout',
    { schema: { tags: ['Auth'], summary: 'Revoke a refresh token', body: z.object({ refreshToken: z.string() }), response: { 200: Ok, ...commonErrors } } },
    async (req) => {
      await revokeRefreshToken(ctx, req.body.refreshToken, 'user');
      return { ok: true as const };
    },
  );

  r.post(
    '/auth/logout-all',
    {
      preHandler: requireUser(ctx, { verifiedEmail: false }),
      schema: { tags: ['Auth'], summary: 'Sign out everywhere', security: [{ bearerAuth: [] }], response: { 200: Ok, ...commonErrors } },
    },
    async (req) => {
      const user = userOf(req);
      await ctx.db.update(users).set({ tokenVersion: sql`${users.tokenVersion} + 1` }).where(eq(users.id, user.id));
      await revokeAllSessions(ctx, 'user', user.id);
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'auth.logout_all', { type: 'user', id: user.id });
      return { ok: true as const };
    },
  );

  r.post(
    '/auth/forgot-password',
    {
      config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
      schema: {
        tags: ['Auth'],
        summary: 'Email a password reset token',
        body: z.object({ email: Email }),
        response: { 202: Accepted, ...commonErrors },
      },
    },
    async (req, reply) => {
      const [user] = await ctx.db.select().from(users).where(eq(users.email, req.body.email));
      if (user && user.status === 'active') {
        const token = await createResetToken(ctx, 'user', user.id);
        await queueEmail(ctx.db, {
          dedupeKey: `reset:${user.id}:${token.slice(0, 12)}`,
          to: user.email,
          subject: 'Reset your PaySplit password',
          text: `Hi ${user.firstName},\n\nUse this token to reset your password within 30 minutes:\n\n${token}\n\n(Submit it to POST /v1/auth/reset-password, or follow the link in the PaySplit app.)\n\nIf you did not ask for this, ignore this email.\n\n— PaySplit`,
        });
        await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'auth.password_reset_requested', { type: 'user', id: user.id });
        kickEmails(ctx);
      }
      return reply.status(202).send({ message: 'If the account exists, a reset email has been sent.' });
    },
  );

  r.post(
    '/auth/reset-password',
    {
      config: AUTH_LIMIT,
      schema: {
        tags: ['Auth'],
        summary: 'Set a new password with a reset token',
        description: 'Signs out every existing session.',
        body: z
          .object({ token: z.string().min(20), newPassword: Password, confirmPassword: z.string() })
          .refine((b) => b.newPassword === b.confirmPassword, { message: 'Passwords do not match', path: ['confirmPassword'] }),
        response: { 200: Ok, ...commonErrors },
      },
    },
    async (req) => {
      const userId = await consumeResetToken(ctx, 'user', req.body.token);
      await ctx.db
        .update(users)
        .set({ passwordHash: await hashPassword(req.body.newPassword), tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: ctx.now() })
        .where(eq(users.id, userId));
      await revokeAllSessions(ctx, 'user', userId);
      await audit(ctx.db, { type: 'user', id: userId, ip: req.ip }, 'auth.password_reset', { type: 'user', id: userId });
      await notify(ctx.db, {
        userId,
        type: 'security',
        title: 'Password changed',
        body: 'Your password was reset and all sessions were signed out.',
        dedupeKey: `pw_reset:${userId}:${ctx.now().getTime()}`,
        email: { subject: 'Your PaySplit password was changed', text: 'Your password was just reset and every session was signed out. If this was not you, contact support immediately.' },
      });
      return { ok: true as const };
    },
  );
}

async function sendVerificationCode(ctx: AppContext, userId: string, email: string, firstName: string) {
  const code = await createEmailCode(ctx, userId);
  await queueEmail(ctx.db, {
    dedupeKey: `verify:${userId}:${ctx.now().getTime()}`,
    to: email,
    subject: `${code} is your PaySplit verification code`,
    text: `Hi ${firstName},\n\nYour PaySplit verification code is ${code}. It expires in 15 minutes.\n\nIf you did not create an account, ignore this email.\n\n— PaySplit`,
  });
  kickEmails(ctx);
}
