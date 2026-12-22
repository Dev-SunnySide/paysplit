import { eq } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { emailOutbox, notifications, users } from '../db/schema.js';

/**
 * In-app notification + transactional email, written in the SAME database transaction as the
 * event that caused them (transactional outbox). Emails are delivered later by the scheduler,
 * so a provider/SMTP outage never rolls back a money movement, and a dedupe key guarantees one
 * notification per event even if the event is processed twice.
 */

/** Optional categories the user can switch off. Everything else is mandatory (security, verification, failures). */
export const OPTIONAL_EMAIL_CATEGORIES = ['salary_received', 'disbursement_receipt', 'split_summary', 'upcoming_split', 'monthly_summary'] as const;
export type OptionalCategory = (typeof OPTIONAL_EMAIL_CATEGORIES)[number];

export type NotificationType =
  | 'welcome'
  | 'security'
  | 'verification'
  | 'salary_received'
  | 'split_summary'
  | 'disbursement_receipt'
  | 'transfer_failed'
  | 'transfer_retrying'
  | 'insufficient_funds'
  | 'upcoming_split'
  | 'monthly_summary'
  | 'account';

export async function notify(
  db: DbOrTx,
  input: {
    userId: string;
    type: NotificationType;
    title: string;
    body: string;
    data?: Record<string, unknown>;
    dedupeKey: string;
    inApp?: boolean;
    email?: { subject: string; text: string; category?: OptionalCategory };
  },
): Promise<void> {
  if (input.inApp !== false) {
    await db
      .insert(notifications)
      .values({ userId: input.userId, type: input.type, title: input.title, body: input.body, data: input.data ?? {}, dedupeKey: input.dedupeKey })
      .onConflictDoNothing();
  }
  if (input.email) {
    const [user] = await db.select({ email: users.email, prefs: users.notificationPrefs, firstName: users.firstName }).from(users).where(eq(users.id, input.userId));
    if (!user) return;
    if (input.email.category && user.prefs[`email.${input.email.category}`] === false) return;
    await queueEmail(db, {
      dedupeKey: `email:${input.dedupeKey}`,
      to: user.email,
      subject: input.email.subject,
      text: `Hi ${user.firstName},\n\n${input.email.text}\n\n— PaySplit`,
    });
  }
}

export async function queueEmail(db: DbOrTx, email: { dedupeKey: string; to: string; subject: string; text: string }): Promise<void> {
  await db
    .insert(emailOutbox)
    .values({ dedupeKey: email.dedupeKey, toAddress: email.to, subject: email.subject, textBody: email.text, htmlBody: toHtml(email.text) })
    .onConflictDoNothing();
}

function toHtml(text: string): string {
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1f2937;max-width:560px">${esc
    .split('\n\n')
    .map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
    .join('')}</div>`;
}
