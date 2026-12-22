import type { DbOrTx } from '../db/client.js';
import { auditLogs } from '../db/schema.js';

export type Actor = { type: 'user' | 'admin' | 'system' | 'provider'; id?: string | null; ip?: string | null };

/** Append-only audit trail of sensitive actions (who, what, when). Never store secrets or raw PII in metadata. */
export async function audit(
  db: DbOrTx,
  actor: Actor,
  action: string,
  target?: { type: string; id: string },
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await db.insert(auditLogs).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action,
    targetType: target?.type ?? null,
    targetId: target?.id ?? null,
    ip: actor.ip ?? null,
    metadata,
  });
}

export const SYSTEM: Actor = { type: 'system' };
