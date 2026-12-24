from __future__ import annotations

from app.db import Database
from app.security import hash_password
from app.services.audit import SYSTEM, audit
from app.services.auth import password_problem


def upsert_admin(db: Database, *, email: str, password: str, first_name: str, last_name: str) -> tuple[str, bool]:
    """Creates an admin account, or resets the password of an existing one. Admins are never
    self-registered: this runs from the CLI (scripts_py/create_admin.py) by someone with database access."""
    email = email.strip().lower()
    problem = password_problem(password)
    if problem:
        raise ValueError(f"Password rejected: {problem}")
    password_hash = hash_password(password)
    existing = db.scalar("select id from admins where email=%s", (email,))
    if existing:
        db.execute("update admins set password_hash=%s, token_version=token_version+1, updated_at=now() where id=%s", (password_hash, existing))
        audit(db, SYSTEM, "admin.password_set_by_cli", ("admin", existing))
        return existing, False
    new_id = db.scalar(
        "insert into admins (email, password_hash, first_name, last_name) values (%s,%s,%s,%s) returning id", (email, password_hash, first_name, last_name)
    )
    audit(db, SYSTEM, "admin.created_by_cli", ("admin", new_id))
    return new_id, True
