import { and, asc, eq, lte } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { emailOutbox } from '../db/schema.js';
import { maskEmail } from '../providers/email.js';

const MAX_ATTEMPTS = 8;

/** Delivers due outbox emails with exponential backoff. Each row is claimed atomically before sending. */
export async function sendDueEmails(ctx: AppContext, limit = 25): Promise<number> {
  const due = await ctx.db
    .select({ id: emailOutbox.id })
    .from(emailOutbox)
    .where(and(eq(emailOutbox.status, 'pending'), lte(emailOutbox.nextAttemptAt, ctx.now())))
    .orderBy(asc(emailOutbox.createdAt))
    .limit(limit);
  let sent = 0;
  for (const { id } of due) {
    const [row] = await ctx.db
      .update(emailOutbox)
      .set({ status: 'sending' })
      .where(and(eq(emailOutbox.id, id), eq(emailOutbox.status, 'pending')))
      .returning();
    if (!row) continue;
    try {
      await ctx.email.send({ to: row.toAddress, subject: row.subject, text: row.textBody, html: row.htmlBody });
      await ctx.db.update(emailOutbox).set({ status: 'sent', sentAt: ctx.now(), attempts: row.attempts + 1, lastError: null }).where(eq(emailOutbox.id, id));
      ctx.log.info({ to: maskEmail(row.toAddress), via: ctx.email.name }, 'email sent');
      sent++;
    } catch (err) {
      const attempts = row.attempts + 1;
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.warn({ to: maskEmail(row.toAddress), attempts, err: message }, 'email delivery failed');
      await ctx.db
        .update(emailOutbox)
        .set({
          status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
          attempts,
          lastError: message.slice(0, 500),
          nextAttemptAt: new Date(ctx.now().getTime() + Math.min(3_600_000, 30_000 * 2 ** attempts)),
        })
        .where(eq(emailOutbox.id, id));
    }
  }
  return sent;
}

/** Deliver promptly (e.g. verification codes) without waiting for the next scheduler tick. */
export function kickEmails(ctx: AppContext): void {
  ctx.background.run('send-emails', () => sendDueEmails(ctx));
}
