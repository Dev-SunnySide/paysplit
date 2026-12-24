from __future__ import annotations

import logging
import smtplib
import ssl
from dataclasses import dataclass
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
from typing import Protocol

from app.security import mask_email

log = logging.getLogger("paysplit.email")


@dataclass
class OutgoingEmail:
    to: str
    subject: str
    text: str
    html: str | None = None


class EmailSender(Protocol):
    name: str

    def send(self, email: OutgoingEmail) -> None: ...


class SmtpEmailSender:
    name = "smtp"

    def __init__(self, *, host: str, port: int, secure: bool, user: str | None, password: str | None, sender: str):
        self.host, self.port, self.secure, self.user, self.password, self.sender = host, port, secure, user, password, sender

    def send(self, email: OutgoingEmail) -> None:
        msg = EmailMessage()
        msg["From"] = self.sender
        msg["To"] = email.to
        msg["Subject"] = email.subject
        msg["Date"] = formatdate(localtime=False)
        msg["Message-ID"] = make_msgid(domain=self.sender.rsplit("@", 1)[-1].strip(">"))
        msg.set_content(email.text)
        if email.html:
            msg.add_alternative(email.html, subtype="html")
        context = ssl.create_default_context()
        if self.secure or self.port == 465:
            with smtplib.SMTP_SSL(self.host, self.port, context=context, timeout=20) as s:
                if self.user:
                    s.login(self.user, self.password or "")
                s.send_message(msg)
        else:
            with smtplib.SMTP(self.host, self.port, timeout=20) as s:
                s.starttls(context=context)
                if self.user:
                    s.login(self.user, self.password or "")
                s.send_message(msg)


class LogEmailSender:
    """Development fallback when SMTP is not configured: logs that an email would be sent (never its body)."""

    name = "log"

    def send(self, email: OutgoingEmail) -> None:
        log.info("email (SMTP not configured, not sent) to=%s subject=%s", mask_email(email.to), email.subject)


class MemoryEmailSender:
    """Test double: keeps sent emails in memory."""

    name = "memory"

    def __init__(self) -> None:
        self.sent: list[OutgoingEmail] = []

    def send(self, email: OutgoingEmail) -> None:
        self.sent.append(email)
