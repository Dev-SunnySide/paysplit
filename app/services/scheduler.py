"""
The pay-cycle scheduler. Automatic splits are EVENT-driven (a confirmed salary triggers them), never
date-driven: the expected salary date only drives reminders and display.
The tick is the safety net that makes the system self-healing:
 - missed-run handling: confirmed salaries whose automatic split never ran (crash, outage);
 - transfers queued but not sent, or with unknown outcome (reconciled before any retry);
 - collection credits whose webhook never arrived (pulled from the provider);
 - salary-account provisioning that failed transiently;
 - email outbox delivery; daily reminders and monthly summaries (each at most once).
Every job is idempotent, so overlapping ticks or multiple instances cannot double-act.
On hosts that sleep, an external cron can call POST /internal/cron/tick.
"""

from __future__ import annotations

import threading
from collections.abc import Callable
from datetime import timedelta

from app.context import AppContext
from app.dates import add_days, local_date_in, next_expected_salary_date, pay_cycle_of
from app.money import format_money
from app.services.collection_accounts import retry_pending_provisioning
from app.services.email_outbox import send_due_emails
from app.services.notifications import notify
from app.services.payment_events import split_and_dispatch
from app.services.reconciliation import reconcile_collection_credits
from app.services.transfers import dispatch_due_transfers, reconcile_open_transfers


def run_scheduler_tick(ctx: AppContext) -> dict[str, int]:
    out: dict[str, int] = {}

    def step(name: str, fn: Callable[[], int]) -> None:
        try:
            out[name] = fn()
        except Exception:
            ctx.log.exception("scheduler job failed job=%s", name)
            out[name] = -1

    step("missedSplits", lambda: run_missed_automatic_splits(ctx))
    step("transfersDispatched", lambda: dispatch_due_transfers(ctx))
    step("transfersReconciled", lambda: reconcile_open_transfers(ctx))
    step("provisioningRetried", lambda: retry_pending_provisioning(ctx))
    step("creditsImported", lambda: reconcile_collection_credits(ctx))
    step("emailsUnstuck", lambda: unstick_emails(ctx))
    step("emailsSent", lambda: send_due_emails(ctx))
    step("reminders", lambda: upcoming_split_reminders(ctx))
    step("monthlySummaries", lambda: monthly_summaries(ctx))
    return out


def run_missed_automatic_splits(ctx: AppContext) -> int:
    now = ctx.now()
    missed = ctx.db.all(
        """select r.id from salary_receipts r
            where r.created_at >= %s and r.created_at < %s and r.is_test = false
              and not exists (select 1 from split_executions e where e.salary_receipt_id = r.id)
              and not exists (select 1 from job_runs j where j.job = 'auto_split_attempt' and j.run_key = r.id::text)
            limit 50""",
        (now - timedelta(days=7), now - timedelta(minutes=2)),
    )
    for r in missed:
        split_and_dispatch(ctx, r["id"], "automatic")
    return len(missed)


def unstick_emails(ctx: AppContext) -> int:
    return ctx.db.execute(
        "update email_outbox set status='pending' where status='sending' and next_attempt_at < %s", (ctx.now() - timedelta(minutes=10),)
    )


def _once(ctx: AppContext, job: str, key: str) -> bool:
    return bool(ctx.db.scalar("insert into job_runs (job, run_key) values (%s,%s) on conflict do nothing returning id", (job, key)))


def upcoming_split_reminders(ctx: AppContext) -> int:
    """Day-before reminder of the next expected salary/split, in the user's timezone."""
    candidates = ctx.db.all(
        """select u.id, u.expected_salary_day as day, u.timezone as tz from users u
            where u.status='active' and u.kyc_status='approved' and u.expected_salary_day is not null
              and exists (select 1 from split_rules s where s.user_id = u.id and s.status='active' and s.deleted_at is null)"""
    )
    sent = 0
    now = ctx.now()
    for u in candidates:
        today = local_date_in(u["tz"], now)
        nxt = next_expected_salary_date(u["day"], u["tz"], now)
        if add_days(today, 1) != nxt:
            continue
        date = nxt.isoformat()
        if not _once(ctx, "upcoming_split", f"{u['id']}:{date}"):
            continue
        notify(
            ctx.db,
            user_id=u["id"],
            type="upcoming_split",
            title="Salary expected tomorrow",
            body=f"Your salary is expected on {date}. Your active rules will run as soon as it is confirmed, not before.",
            dedupe_key=f"upcoming:{u['id']}:{date}",
            email={
                "category": "upcoming_split",
                "subject": f"Your salary is expected on {date}",
                "text": f"Your salary is expected tomorrow ({date}). PaySplit will split it automatically once it is confirmed in your "
                "salary account. If it arrives later, the split simply waits for it.",
            },
        )
        sent += 1
    return sent


def monthly_summaries(ctx: AppContext) -> int:
    """On the 1st of each month (user timezone), a summary of the previous month's splits."""
    rows = ctx.db.all("select id, timezone as tz, currency from users where status='active' and email_verified_at is not null")
    sent = 0
    now = ctx.now()
    for u in rows:
        if local_date_in(u["tz"], now).day != 1:
            continue
        prev = pay_cycle_of(u["tz"], now - timedelta(days=2))
        if not _once(ctx, "monthly_summary", f"{u['id']}:{prev}"):
            continue
        execs = ctx.db.all("select * from split_executions where user_id=%s and pay_cycle=%s", (u["id"], prev))
        if not execs:
            continue
        cur = u["currency"]
        salary = sum(e["salary_amount"] for e in execs)
        to_w = sum(e["total_to_wallets"] for e in execs)
        to_b = sum(e["total_to_beneficiaries"] for e in execs)
        notify(
            ctx.db,
            user_id=u["id"],
            type="monthly_summary",
            title=f"Your {prev} summary",
            body=f"Salary {format_money(salary, cur)}; {format_money(to_w, cur)} to wallets; {format_money(to_b, cur)} to beneficiaries.",
            dedupe_key=f"monthly:{u['id']}:{prev}",
            email={
                "category": "monthly_summary",
                "subject": f"Your PaySplit summary for {prev}",
                "text": f"Here is how your salary was split in {prev}:\n\nSalary split: {format_money(salary, cur)}\n"
                f"To wallets: {format_money(to_w, cur)}\nTo beneficiaries: {format_money(to_b, cur)}\n"
                f"Left in salary account: {format_money(salary - to_w - to_b, cur)}\nExecutions: {len(execs)}",
            },
        )
        sent += 1
    return sent


def run_locked_tick(ctx: AppContext) -> dict[str, int] | None:
    """Runs one tick under a cross-instance Postgres lock; returns None if another instance holds it."""
    with ctx.db.tx() as tx:
        if not tx.scalar("select pg_try_advisory_xact_lock(hashtextextended('paysplit:scheduler', 0))"):
            return None
        return run_scheduler_tick(ctx)


class Scheduler:
    """In-process interval runner on a daemon thread."""

    def __init__(self, ctx: AppContext):
        self.ctx = ctx
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._loop, name="paysplit-scheduler", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=10)

    def _loop(self) -> None:
        if self._stop.wait(2):
            return
        while not self._stop.is_set():
            try:
                run_locked_tick(self.ctx)
            except Exception:
                self.ctx.log.exception("scheduler tick failed")
            self._stop.wait(self.ctx.settings.SCHEDULER_INTERVAL_SECONDS)
