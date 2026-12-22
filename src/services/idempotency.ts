import { and, eq } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { idempotencyKeys } from '../db/schema.js';
import { sha256 } from '../lib/crypto.js';
import { conflict, isUniqueViolation, unprocessable } from '../lib/errors.js';

/**
 * Client Idempotency-Key handling for money-moving endpoints.
 * Same key + same request -> the stored response is replayed (no second money movement).
 * Same key + different request -> 422. Same key while the first call is still running -> 409.
 * A failed call releases the key so the client can retry.
 */
export async function withIdempotency<T>(
  ctx: AppContext,
  scope: string,
  key: string,
  request: unknown,
  run: () => Promise<{ status: number; body: T }>,
): Promise<{ status: number; body: T; replayed: boolean }> {
  const requestHash = sha256(JSON.stringify(request ?? null));
  const where = and(eq(idempotencyKeys.scope, scope), eq(idempotencyKeys.key, key));

  try {
    await ctx.db.insert(idempotencyKeys).values({ scope, key, requestHash });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const [existing] = await ctx.db.select().from(idempotencyKeys).where(where);
    if (!existing) throw conflict('idempotency_in_progress', 'Retry this request.');
    if (existing.requestHash !== requestHash) {
      throw unprocessable('idempotency_key_reused', 'This Idempotency-Key was already used with a different request.');
    }
    if (existing.responseStatus === null) throw conflict('idempotency_in_progress', 'The original request is still being processed.');
    return { status: existing.responseStatus, body: existing.responseBody as T, replayed: true };
  }

  try {
    const result = await run();
    await ctx.db.update(idempotencyKeys).set({ responseStatus: result.status, responseBody: result.body as never }).where(where);
    return { ...result, replayed: false };
  } catch (err) {
    await ctx.db.delete(idempotencyKeys).where(where);
    throw err;
  }
}
