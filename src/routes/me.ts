import { and, desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import {
  auditLogs,
  beneficiaries,
  collectionAccounts,
  kycVerifications,
  splitExecutions,
  splitRules,
  transactions,
  users,
  wallets,
} from '../db/schema.js';
import { toBeneficiaryDto, toExecutionDto, toTransactionDto, toUserDto, UserDto } from '../http/dto.js';
import { requireUser, userOf } from '../http/guards.js';
import { commonErrors, Money, Ok } from '../http/schemas.js';
import { hashPassword, verifyPassword } from '../lib/crypto.js';
import { isValidTimezone } from '../lib/dates.js';
import { badRequest, conflict, forbidden } from '../lib/errors.js';
import { audit } from '../services/audit.js';
import { Password } from '../services/auth.js';
import { balancesOf, getUserAccount, getWalletAccount } from '../services/ledger.js';
import { notify, OPTIONAL_EMAIL_CATEGORIES } from '../services/notifications.js';
import { limitsFor } from '../services/splits.js';
import { revokeAllSessions } from '../services/tokens.js';

/** Normalises a phone number for the selected country (FR-03). Nigeria gets strict local validation. */
export function normalisePhone(country: string, phone: string): string | null {
  const p = phone.replace(/[\s()-]/g, '');
  if (country === 'NG') {
    const m = /^(?:\+?234|0)([789][01]\d{8})$/.exec(p);
    return m ? `+234${m[1]}` : null;
  }
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
}

const LimitsDto = z.object({
  tier: z.enum(['unverified', 'verified']),
  perTransferLimit: Money,
  dailyOutboundLimit: Money,
  dailyOutboundUsed: Money,
  remainingDailyOutbound: Money,
  minTransferAmount: Money,
  note: z.string(),
});

export async function meRoutes(app: FastifyInstance, ctx: AppContext) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const auth = requireUser(ctx);
  const sec = [{ bearerAuth: [] }];

  r.get(
    '/me',
    {
      preHandler: requireUser(ctx, { verifiedEmail: false }),
      schema: { tags: ['Profile'], summary: 'Current user profile', security: sec, response: { 200: UserDto, ...commonErrors } },
    },
    async (req) => toUserDto(userOf(req), ctx.now()),
  );

  r.patch(
    '/me',
    {
      preHandler: auth,
      schema: {
        tags: ['Profile'],
        summary: 'Update profile, country/phone and expected salary date',
        description:
          'Country + phone are required before identity verification. Names are locked once identity verification has passed. expectedSalaryDay (1-31) is an estimate used for display only; a day that does not exist in a month falls back to the last day of that month.',
        security: sec,
        body: z
          .object({
            firstName: z.string().trim().min(1).max(80),
            lastName: z.string().trim().min(1).max(80),
            country: z
              .string()
              .length(2)
              .transform((c) => c.toUpperCase())
              .describe('ISO 3166-1 alpha-2, e.g. NG'),
            phone: z.string().min(7).max(20),
            expectedSalaryDay: z.number().int().min(1).max(31).nullable(),
            expectedSalaryAmount: Money.nullable().describe('Optional. Used to warn about over-allocation when activating rules.'),
            timezone: z.string().refine(isValidTimezone, 'Unknown IANA timezone'),
          })
          .partial(),
        response: { 200: UserDto, ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const b = req.body;
      const [kyc] = await ctx.db.select().from(kycVerifications).where(eq(kycVerifications.userId, user.id));
      const identityLocked = kyc && kyc.identityStatus === 'passed';
      if ((b.firstName || b.lastName || b.country) && identityLocked) {
        throw forbidden('identity_locked', 'Name and country cannot change after identity verification.');
      }
      const country = b.country ?? user.country;
      let phone: string | undefined;
      if (b.phone !== undefined || b.country !== undefined) {
        const raw = b.phone ?? user.phone;
        if (raw) {
          if (!country) throw badRequest('country_required', 'Set your country to validate the phone number.');
          const normalised = normalisePhone(country, raw);
          if (!normalised) throw badRequest('invalid_phone', `Phone number is not valid for ${country}.`);
          phone = normalised;
        }
      }
      const [updated] = await ctx.db
        .update(users)
        .set({
          ...(b.firstName ? { firstName: b.firstName } : {}),
          ...(b.lastName ? { lastName: b.lastName } : {}),
          ...(b.country ? { country: b.country } : {}),
          ...(phone ? { phone } : {}),
          ...(b.expectedSalaryDay !== undefined ? { expectedSalaryDay: b.expectedSalaryDay } : {}),
          ...(b.expectedSalaryAmount !== undefined ? { expectedSalaryAmount: b.expectedSalaryAmount } : {}),
          ...(b.timezone ? { timezone: b.timezone } : {}),
          updatedAt: ctx.now(),
        })
        .where(eq(users.id, user.id))
        .returning();
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'user.profile_updated', { type: 'user', id: user.id }, { fields: Object.keys(b) });
      return toUserDto(updated!, ctx.now());
    },
  );

  r.post(
    '/me/password',
    {
      preHandler: auth,
      config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
      schema: {
        tags: ['Profile'],
        summary: 'Change password (signs out other sessions)',
        security: sec,
        body: z
          .object({ currentPassword: z.string(), newPassword: Password, confirmPassword: z.string() })
          .refine((b) => b.newPassword === b.confirmPassword, { message: 'Passwords do not match', path: ['confirmPassword'] }),
        response: { 200: Ok, ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      if (!(await verifyPassword(req.body.currentPassword, user.passwordHash))) throw badRequest('invalid_password', 'Current password is incorrect.');
      await ctx.db
        .update(users)
        .set({ passwordHash: await hashPassword(req.body.newPassword), tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: ctx.now() })
        .where(eq(users.id, user.id));
      await revokeAllSessions(ctx, 'user', user.id);
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'user.password_changed', { type: 'user', id: user.id });
      await notify(ctx.db, {
        userId: user.id,
        type: 'security',
        title: 'Password changed',
        body: 'Your password was changed. Other sessions were signed out.',
        dedupeKey: `pw_change:${user.id}:${ctx.now().getTime()}`,
        email: { subject: 'Your PaySplit password was changed', text: 'Your password was changed and all sessions were signed out. If this was not you, reset your password now.' },
      });
      return { ok: true as const };
    },
  );

  const Prefs = z.object(Object.fromEntries(OPTIONAL_EMAIL_CATEGORIES.map((c) => [c, z.boolean()])) as Record<(typeof OPTIONAL_EMAIL_CATEGORIES)[number], z.ZodBoolean>);
  const PrefsResponse = z.object({
    email: Prefs,
    mandatory: z.array(z.string()).describe('Notices that cannot be switched off'),
    channels: z.array(z.string()),
  });
  const prefsOf = (u: typeof users.$inferSelect) => ({
    email: Object.fromEntries(OPTIONAL_EMAIL_CATEGORIES.map((c) => [c, u.notificationPrefs[`email.${c}`] !== false])) as z.infer<typeof Prefs>,
    mandatory: ['security alerts', 'verification results', 'failed transfer alerts', 'password and account changes'],
    channels: ['in_app', 'email'],
  });

  r.get(
    '/me/notification-preferences',
    { preHandler: auth, schema: { tags: ['Profile'], summary: 'Notification preferences', security: sec, response: { 200: PrefsResponse, ...commonErrors } } },
    async (req) => prefsOf(userOf(req)),
  );

  r.put(
    '/me/notification-preferences',
    {
      preHandler: auth,
      schema: {
        tags: ['Profile'],
        summary: 'Update optional email notifications',
        description: 'Preferences never change how or whether money moves.',
        security: sec,
        body: z.object({ email: Prefs.partial() }),
        response: { 200: PrefsResponse, ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      const next = { ...user.notificationPrefs };
      for (const [k, v] of Object.entries(req.body.email)) next[`email.${k}`] = v as boolean;
      const [updated] = await ctx.db.update(users).set({ notificationPrefs: next, updatedAt: ctx.now() }).where(eq(users.id, user.id)).returning();
      return prefsOf(updated!);
    },
  );

  r.get(
    '/me/limits',
    {
      preHandler: auth,
      schema: { tags: ['Profile'], summary: 'Transaction limits for the current tier', security: sec, response: { 200: LimitsDto, ...commonErrors } },
    },
    async (req) => {
      const l = await limitsFor(ctx, ctx.db, userOf(req));
      return {
        ...l,
        note: l.tier === 'unverified' ? 'Verify your identity to unlock transfers, splits and wallet withdrawals.' : 'Daily limit resets at midnight in your timezone.',
      };
    },
  );

  r.get(
    '/me/export',
    {
      preHandler: auth,
      config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
      schema: {
        tags: ['Profile'],
        summary: 'Download all your personal and financial data (JSON)',
        security: sec,
        response: { 200: z.record(z.string(), z.unknown()), ...commonErrors },
      },
    },
    async (req, reply) => {
      const user = userOf(req);
      const [ws, bs, rules, execs, txns, acct, kyc, events] = await Promise.all([
        ctx.db.select().from(wallets).where(eq(wallets.userId, user.id)),
        ctx.db.select().from(beneficiaries).where(eq(beneficiaries.userId, user.id)),
        ctx.db.select().from(splitRules).where(eq(splitRules.userId, user.id)),
        ctx.db.select().from(splitExecutions).where(eq(splitExecutions.userId, user.id)),
        ctx.db.select().from(transactions).where(eq(transactions.userId, user.id)).orderBy(desc(transactions.createdAt)),
        ctx.db.select().from(collectionAccounts).where(eq(collectionAccounts.userId, user.id)),
        ctx.db.select().from(kycVerifications).where(eq(kycVerifications.userId, user.id)),
        ctx.db.select().from(auditLogs).where(and(eq(auditLogs.actorType, 'user'), eq(auditLogs.actorId, user.id))).orderBy(desc(auditLogs.createdAt)).limit(500),
      ]);
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'user.data_exported', { type: 'user', id: user.id });
      reply.header('Content-Disposition', `attachment; filename="paysplit-export-${user.id}.json"`);
      return {
        exportedAt: ctx.now().toISOString(),
        profile: toUserDto(user, ctx.now()),
        verification: kyc[0]
          ? { status: kyc[0].status, idType: kyc[0].idType, idNumberLast4: kyc[0].idNumberLast4, approvedAt: kyc[0].approvedAt }
          : null,
        salaryAccount: acct[0] ? { accountNumber: acct[0].accountNumber, bankName: acct[0].bankName, accountName: acct[0].accountName, status: acct[0].status } : null,
        wallets: ws,
        beneficiaries: bs.map((b) => toBeneficiaryDto(b, null)),
        splitRules: rules,
        splitExecutions: execs.map(toExecutionDto),
        transactions: txns.map(toTransactionDto),
        activity: events.map((e) => ({ action: e.action, at: e.createdAt, ip: e.ip })),
      };
    },
  );

  r.post(
    '/me/close',
    {
      preHandler: auth,
      schema: {
        tags: ['Profile'],
        summary: 'Close the account',
        description: 'Only possible when every balance is zero and nothing is in flight. Financial records are retained as required; sign-in is disabled.',
        security: sec,
        body: z.object({ password: z.string() }),
        response: { 200: Ok, ...commonErrors },
      },
    },
    async (req) => {
      const user = userOf(req);
      if (!(await verifyPassword(req.body.password, user.passwordHash))) throw badRequest('invalid_password', 'Password is incorrect.');
      const ws = await ctx.db.select({ id: wallets.id }).from(wallets).where(eq(wallets.userId, user.id));
      const ids = [
        await getUserAccount(ctx.db, user.id, 'salary', user.currency),
        await getUserAccount(ctx.db, user.id, 'payout_clearing', user.currency),
      ];
      for (const w of ws) ids.push(await getWalletAccount(ctx.db, user.id, w.id, user.currency));
      const balances = await balancesOf(ctx.db, ids);
      const total = [...balances.values()].reduce((a, b) => a + b, 0);
      if (total !== 0) throw conflict('balance_not_zero', 'Move or withdraw all funds before closing your account.', { totalBalance: total });
      await ctx.db.update(users).set({ status: 'closed', tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: ctx.now() }).where(eq(users.id, user.id));
      await ctx.db.update(splitRules).set({ status: 'paused', updatedAt: ctx.now() }).where(eq(splitRules.userId, user.id));
      await revokeAllSessions(ctx, 'user', user.id);
      await audit(ctx.db, { type: 'user', id: user.id, ip: req.ip }, 'user.closed', { type: 'user', id: user.id });
      return { ok: true as const };
    },
  );
}
