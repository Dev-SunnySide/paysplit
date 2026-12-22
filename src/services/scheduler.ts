import { and, eq, gte, isNotNull, lt, notExists, sql } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { emailOutbox, jobRuns, salaryReceipts, splitExecutions, splitRules, users } from '../db/schema.js';
import { addDaysLocal, formatLocalDate, localDateIn, nextExpectedSalaryDate, payCycleOf } from '../lib/dates.js';
import { formatMoney } from '../lib/money.js';
import { retryPendingProvisioning } from './collection-accounts.js';
import { sendDueEmails } from './email-outbox.js';
import { notify } from './notifications.js';
import { reconcileCollectionCredits } from './reconciliation.js';
import { splitAndDispatch } from './payment-events.js';
import { dispatchDueTransfers, reconcileOpenTransfers } from './transfers.js';

/**
 * The pay-cycle scheduler. Automatic splits are EVENT-driven (a confirmed salary triggers them),
 * never date-driven: the expected salary date only drives reminders and display (PRD FR-08).
 * The tick is the safety net that makes the system self-healing:
 *  - missed-run handling: confirmed salaries whose automatic split never ran (crash, outage);
 *  - transfers queued but not sent, or with unknown outcome (reconciled before any retry);
 *  - collection credits whose webhook never arrived (pulled from the provider);
 *  - salary-account provisioning that failed transiently;
 *  - email outbox delivery; daily reminders and monthly summaries (each at most once).
 * Every job is idempotent, so overlapping ticks or multiple instances cannot double-act.
 * On hosts that sleep, an external cron can call POST /internal/cron/tick.
 */
export async function runSchedulerTick(ctx: AppContext): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  const step = async (name: string, fn: () => Promise<number>) => {
    try {
      out[name] = await fn();
    } catch (err) {
      ctx.log.error({ err, job: name }, 'scheduler job failed');
      out[name] = -1;
    }
  };
  await step('missedSplits', () => runMissedAutomaticSplits(ctx));
  await step('transfersDispatched', () => dispatchDueTransfers(ctx));
  await step('transfersReconciled', () => reconcileOpenTransfers(ctx));
  await step('provisioningRetried', () => retryPendingProvisioning(ctx));
  await step('creditsImported', () => reconcileCollectionCredits(ctx));
  await step('emailsUnstuck', () => unstickEmails(ctx));
  await step('emailsSent', () => sendDueEmails(ctx));
  await step('reminders', () => upcomingSplitReminders(ctx));
  await step('monthlySummaries', () => monthlySummaries(ctx));
  return out;
}

async function runMissedAutomaticSplits(ctx: AppContext): Promise<number> {
  const since = new Date(ctx.now().getTime() - 7 * 86_400_000);
  const settleBefore = new Date(ctx.now().getTime() - 2 * 60_000);
  const missed = await ctx.db
    .select({ id: salaryReceipts.id })
    .from(salaryReceipts)
    .where(
      and(
        gte(salaryReceipts.createdAt, since),
        lt(salaryReceipts.createdAt, settleBefore),
        eq(salaryReceipts.isTest, false),
        notExists(ctx.db.select({ x: sql`1` }).from(splitExecutions).where(eq(splitExecutions.salaryReceiptId, salaryReceipts.id))),
        notExists(
          ctx.db
            .select({ x: sql`1` })
            .from(jobRuns)
            .where(and(eq(jobRuns.job, 'auto_split_attempt'), sql`${jobRuns.runKey} = ${salaryReceipts.id}::text`)),
        ),
      ),
    )
    .limit(50);
  for (const r of missed) await splitAndDispatch(ctx, r.id, 'automatic');
  return missed.length;
}

async function unstickEmails(ctx: AppContext): Promise<number> {
  const res = await ctx.db
    .update(emailOutbox)
    .set({ status: 'pending' })
    .where(and(eq(emailOutbox.status, 'sending'), lt(emailOutbox.nextAttemptAt, new Date(ctx.now().getTime() - 10 * 60_000))))
    .returning({ id: emailOutbox.id });
  return res.length;
}

async function once(ctx: AppContext, job: string, key: string): Promise<boolean> {
  const res = await ctx.db.insert(jobRuns).values({ job, runKey: key }).onConflictDoNothing().returning({ id: jobRuns.id });
  return res.length > 0;
}

/** Day-before reminder of the next expected salary/split, in the user's timezone. */
async function upcomingSplitReminders(ctx: AppContext): Promise<number> {
  const candidates = await ctx.db
    .select({ id: users.id, day: users.expectedSalaryDay, tz: users.timezone })
    .from(users)
    .where(
      and(
        eq(users.status, 'active'),
        eq(users.kycStatus, 'approved'),
        isNotNull(users.expectedSalaryDay),
        sql`exists (select 1 from ${splitRules} where ${splitRules.userId} = ${users.id} and ${splitRules.status} = 'active' and ${splitRules.deletedAt} is null)`,
      ),
    );
  let sent = 0;
  for (const u of candidates) {
    const today = localDateIn(u.tz, ctx.now());
    const next = nextExpectedSalaryDate(u.day!, u.tz, ctx.now());
    if (formatLocalDate(addDaysLocal(today, 1)) !== formatLocalDate(next)) continue;
    const date = formatLocalDate(next);
    if (!(await once(ctx, 'upcoming_split', `${u.id}:${date}`))) continue;
    await notify(ctx.db, {
      userId: u.id,
      type: 'upcoming_split',
      title: 'Salary expected tomorrow',
      body: `Your salary is expected on ${date}. Your active rules will run as soon as it is confirmed, not before.`,
      dedupeKey: `upcoming:${u.id}:${date}`,
      email: {
        category: 'upcoming_split',
        subject: `Your salary is expected on ${date}`,
        text: `Your salary is expected tomorrow (${date}). PaySplit will split it automatically once it is confirmed in your salary account. If it arrives later, the split simply waits for it.`,
      },
    });
    sent++;
  }
  return sent;
}

/** On the 1st of each month (user timezone), a summary of the previous month's splits. */
async function monthlySummaries(ctx: AppContext): Promise<number> {
  const rows = await ctx.db.select({ id: users.id, tz: users.timezone, currency: users.currency }).from(users).where(and(eq(users.status, 'active'), isNotNull(users.emailVerifiedAt)));
  let sent = 0;
  for (const u of rows) {
    const today = localDateIn(u.tz, ctx.now());
    if (today.day !== 1) continue;
    const prev = payCycleOf(u.tz, new Date(ctx.now().getTime() - 2 * 86_400_000));
    if (!(await once(ctx, 'monthly_summary', `${u.id}:${prev}`))) continue;
    const execs = await ctx.db.select().from(splitExecutions).where(and(eq(splitExecutions.userId, u.id), eq(splitExecutions.payCycle, prev)));
    if (execs.length === 0) continue;
    const salary = execs.reduce((a, e) => a + e.salaryAmount, 0);
    const toW = execs.reduce((a, e) => a + e.totalToWallets, 0);
    const toB = execs.reduce((a, e) => a + e.totalToBeneficiaries, 0);
    await notify(ctx.db, {
      userId: u.id,
      type: 'monthly_summary',
      title: `Your ${prev} summary`,
      body: `Salary ${formatMoney(salary, u.currency)}; ${formatMoney(toW, u.currency)} to wallets; ${formatMoney(toB, u.currency)} to beneficiaries.`,
      dedupeKey: `monthly:${u.id}:${prev}`,
      email: {
        category: 'monthly_summary',
        subject: `Your PaySplit summary for ${prev}`,
        text: `Here is how your salary was split in ${prev}:\n\nSalary split: ${formatMoney(salary, u.currency)}\nTo wallets: ${formatMoney(toW, u.currency)}\nTo beneficiaries: ${formatMoney(toB, u.currency)}\nLeft in salary account: ${formatMoney(salary - toW - toB, u.currency)}\nExecutions: ${execs.length}`,
      },
    });
    sent++;
  }
  return sent;
}

/** In-process interval runner with a cross-instance lock (Postgres) so only one instance ticks at a time. */
export function startScheduler(ctx: AppContext, driver: 'pg' | 'pglite'): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (driver === 'pg') {
        await ctx.db.transaction(async (tx) => {
          const res = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtextextended('paysplit:scheduler', 0)) as ok`);
          const ok = (res as unknown as { rows: { ok: boolean }[] }).rows[0]?.ok;
          if (ok) await runSchedulerTick(ctx);
        });
      } else {
        await runSchedulerTick(ctx);
      }
    } catch (err) {
      ctx.log.error({ err }, 'scheduler tick failed');
    } finally {
      running = false;
    }
  };
  const handle = setInterval(tick, ctx.config.SCHEDULER_INTERVAL_SECONDS * 1000);
  handle.unref();
  setTimeout(tick, 2_000).unref();
  return () => clearInterval(handle);
}
