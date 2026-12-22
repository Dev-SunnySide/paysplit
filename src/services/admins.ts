import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { admins } from '../db/schema.js';
import { hashPassword } from '../lib/crypto.js';
import { Password } from './auth.js';
import { audit, SYSTEM } from './audit.js';

/**
 * Creates an admin account, or resets the password of an existing one. Admins are never
 * self-registered: this runs from the CLI (npm run admin:create) by someone with database access.
 */
export async function upsertAdmin(
  db: Db,
  input: { email: string; password: string; firstName: string; lastName: string },
): Promise<{ id: string; created: boolean }> {
  const email = input.email.trim().toLowerCase();
  const pw = Password.safeParse(input.password);
  if (!pw.success) throw new Error(`Password rejected: ${pw.error.issues.map((i) => i.message).join('; ')}`);
  const passwordHash = await hashPassword(input.password);
  const [existing] = await db.select({ id: admins.id }).from(admins).where(eq(admins.email, email));
  if (existing) {
    await db.update(admins).set({ passwordHash, tokenVersion: sql`${admins.tokenVersion} + 1`, updatedAt: new Date() }).where(eq(admins.id, existing.id));
    await audit(db, SYSTEM, 'admin.password_set_by_cli', { type: 'admin', id: existing.id });
    return { id: existing.id, created: false };
  }
  const [row] = await db.insert(admins).values({ email, passwordHash, firstName: input.firstName, lastName: input.lastName }).returning({ id: admins.id });
  await audit(db, SYSTEM, 'admin.created_by_cli', { type: 'admin', id: row!.id });
  return { id: row!.id, created: true };
}
