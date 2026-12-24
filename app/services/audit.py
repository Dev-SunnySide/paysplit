from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from app.db import DbOrConn, jsonb


@dataclass(frozen=True)
class Actor:
    type: str  # user | admin | system | provider
    id: str | None = None
    ip: str | None = None


SYSTEM = Actor("system")


def audit(db: DbOrConn, actor: Actor, action: str, target: tuple[str, str] | None = None, metadata: dict[str, Any] | None = None) -> None:
    """Append-only audit trail of sensitive actions. Never store secrets or raw PII in metadata."""
    db.execute(
        "insert into audit_logs (actor_type, actor_id, action, target_type, target_id, ip, metadata) values (%s,%s,%s,%s,%s,%s,%s)",
        (actor.type, actor.id, action, target[0] if target else None, target[1] if target else None, actor.ip, jsonb(metadata or {})),
    )
