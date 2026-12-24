from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime

from app.background import BackgroundTasks
from app.config import Settings
from app.dates import utcnow
from app.db import Database
from app.errors import provider_unavailable
from app.providers.email import EmailSender
from app.providers.kyc.router import VerificationRouter
from app.providers.payments.types import PaymentProvider
from app.security import FieldCipher


@dataclass
class AppContext:
    """Everything a service needs, passed explicitly (no globals) so tests can swap any dependency."""

    settings: Settings
    db: Database
    payments: PaymentProvider | None
    verification: VerificationRouter
    email: EmailSender
    cipher: FieldCipher
    background: BackgroundTasks = field(default_factory=lambda: BackgroundTasks())
    now: Callable[[], datetime] = utcnow
    log: logging.Logger = field(default_factory=lambda: logging.getLogger("paysplit"))


def require_payments(ctx: AppContext) -> PaymentProvider:
    if ctx.payments is None:
        raise provider_unavailable("The payment provider is not configured on this server.")
    return ctx.payments
