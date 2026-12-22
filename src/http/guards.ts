import { eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { admins, users } from '../db/schema.js';
import { forbidden, unauthorized } from '../lib/errors.js';
import { verifyAccessToken } from '../services/tokens.js';

export type UserRow = typeof users.$inferSelect;
export type AdminRow = typeof admins.$inferSelect;

declare module 'fastify' {
  interface FastifyRequest {
    currentUser?: UserRow;
    currentAdmin?: AdminRow;
  }
}

function bearer(req: FastifyRequest): string {
  const h = req.headers.authorization;
  if (!h || !h.startsWith('Bearer ')) throw unauthorized();
  return h.slice('Bearer '.length).trim();
}

/** Authenticated customer. By default also requires a verified email (PRD FR-01/FR-02). */
export function requireUser(ctx: AppContext, opts: { verifiedEmail?: boolean } = {}) {
  const needVerified = opts.verifiedEmail ?? true;
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    const claims = await verifyAccessToken(ctx, bearer(req), 'user');
    const [user] = await ctx.db.select().from(users).where(eq(users.id, claims.id));
    // tokenVersion lets password changes / logout-everywhere invalidate outstanding access tokens.
    if (!user || user.status !== 'active' || user.tokenVersion !== claims.ver) throw unauthorized('Session is no longer valid', 'invalid_token');
    if (needVerified && !user.emailVerifiedAt) {
      throw forbidden('email_not_verified', 'Verify your email address to continue.', { nextStep: 'POST /v1/auth/verify-email' });
    }
    req.currentUser = user;
  };
}

/** Admin dashboard access. Customer tokens carry a different audience and are rejected. */
export function requireAdmin(ctx: AppContext) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    const claims = await verifyAccessToken(ctx, bearer(req), 'admin');
    const [admin] = await ctx.db.select().from(admins).where(eq(admins.id, claims.id));
    if (!admin || admin.tokenVersion !== claims.ver) throw unauthorized('Session is no longer valid', 'invalid_token');
    req.currentAdmin = admin;
  };
}

export function userOf(req: FastifyRequest): UserRow {
  if (!req.currentUser) throw unauthorized();
  return req.currentUser;
}

export function adminOf(req: FastifyRequest): AdminRow {
  if (!req.currentAdmin) throw unauthorized();
  return req.currentAdmin;
}

/** FR-06: restricted financial actions need approved KYC. Enforced server-side on every such route. */
export function assertKycApproved(user: UserRow): void {
  if (user.kycStatus !== 'approved') {
    throw forbidden('kyc_required', 'Complete identity verification to perform this action.', {
      kycStatus: user.kycStatus,
      nextStep: 'GET /v1/kyc',
    });
  }
}
