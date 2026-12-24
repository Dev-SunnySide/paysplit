from __future__ import annotations

from datetime import timedelta

from app.context import AppContext
from app.providers.email import OutgoingEmail
from app.security import mask_email

MAX_ATTEMPTS = 8


def send_due_emails(ctx: AppContext, limit: int = 25) -> int:
    """Delivers due outbox emails with exponential backoff. Each row is claimed atomically first."""
    due = ctx.db.all(
        "select id from email_outbox where status='pending' and next_attempt_at <= %s order by created_at limit %s", (ctx.now(), limit)
    )
    sent = 0
    for d in due:
        row = ctx.db.one("update email_outbox set status='sending' where id=%s and status='pending' returning *", (d["id"],))
        if not row:
            continue
        try:
            ctx.email.send(OutgoingEmail(row["to_address"], row["subject"], row["text_body"], row["html_body"]))
            ctx.db.execute(
                "update email_outbox set status='sent', sent_at=%s, attempts=attempts+1, last_error=null where id=%s", (ctx.now(), row["id"])
            )
            ctx.log.info("email sent to=%s via=%s", mask_email(row["to_address"]), ctx.email.name)
            sent += 1
        except Exception as exc:  # SMTP errors of every kind
            attempts = row["attempts"] + 1
            ctx.log.warning("email delivery failed to=%s attempts=%s err=%s", mask_email(row["to_address"]), attempts, exc)
            ctx.db.execute(
                "update email_outbox set status=%s, attempts=%s, last_error=%s, next_attempt_at=%s where id=%s",
                (
                    "failed" if attempts >= MAX_ATTEMPTS else "pending",
                    attempts,
                    str(exc)[:500],
                    ctx.now() + timedelta(milliseconds=min(3_600_000, 30_000 * 2**attempts)),
                    row["id"],
                ),
            )
    return sent


def kick_emails(ctx: AppContext) -> None:
    """Deliver promptly (e.g. verification codes) without waiting for the next scheduler tick."""
    ctx.background.run("send-emails", lambda: send_due_emails(ctx))
