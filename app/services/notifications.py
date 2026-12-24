"""
In-app notification + transactional email, written in the SAME database transaction as the event
that caused them (transactional outbox). Emails are delivered later, so an SMTP outage never rolls
back a money movement, and a dedupe key guarantees one notification per event.
"""

from __future__ import annotations

import html
from typing import Any

from app.db import DbOrConn, jsonb

# Optional categories the user can switch off. Everything else is mandatory (security, verification, failures).
OPTIONAL_EMAIL_CATEGORIES = ("salary_received", "disbursement_receipt", "split_summary", "upcoming_split", "monthly_summary")


def notify(
    db: DbOrConn,
    *,
    user_id: str,
    type: str,
    title: str,
    body: str,
    dedupe_key: str,
    data: dict[str, Any] | None = None,
    in_app: bool = True,
    email: dict[str, str] | None = None,
) -> None:
    """`email` = {"subject", "text", "category"?}."""
    if in_app:
        db.execute(
            "insert into notifications (user_id, type, title, body, data, dedupe_key) values (%s,%s,%s,%s,%s,%s) on conflict do nothing",
            (user_id, type, title, body, jsonb(data or {}), dedupe_key),
        )
    if email:
        user = db.one("select email, first_name, notification_prefs from users where id=%s", (user_id,))
        if not user:
            return
        category = email.get("category")
        if category and (user["notification_prefs"] or {}).get(f"email.{category}") is False:
            return
        queue_email(
            db,
            dedupe_key=f"email:{dedupe_key}",
            to=user["email"],
            subject=email["subject"],
            text=f"Hi {user['first_name']},\n\n{email['text']}\n\n— PaySplit",
        )


def queue_email(db: DbOrConn, *, dedupe_key: str, to: str, subject: str, text: str) -> None:
    db.execute(
        "insert into email_outbox (dedupe_key, to_address, subject, text_body, html_body) values (%s,%s,%s,%s,%s) on conflict do nothing",
        (dedupe_key, to, subject, text, _to_html(text)),
    )


def _to_html(text: str) -> str:
    paras = "".join(f"<p>{html.escape(p).replace(chr(10), '<br>')}</p>" for p in text.split("\n\n"))
    return f'<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1f2937;max-width:560px">{paras}</div>'
