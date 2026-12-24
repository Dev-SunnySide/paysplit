"""
Postgres access with psycopg 3 and plain SQL.

`Database` runs each call in its own short transaction; `Database.tx()` yields a `Conn` that runs
everything in ONE transaction. Both expose the same methods, so services accept either and the
caller decides the transaction boundary. Rows come back as dicts; uuid columns come back as str.
"""

from __future__ import annotations

import re
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Protocol

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg.types.string import TextLoader
from psycopg_pool import ConnectionPool

Row = dict[str, Any]
MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations"


class Queries(Protocol):
    def one(self, sql: str, params: Any = None) -> Row | None: ...
    def all(self, sql: str, params: Any = None) -> list[Row]: ...
    def scalar(self, sql: str, params: Any = None) -> Any: ...
    def execute(self, sql: str, params: Any = None) -> int: ...


def jsonb(value: Any) -> Jsonb:
    return Jsonb(value)


class Conn:
    """A connection inside an open transaction."""

    def __init__(self, conn: psycopg.Connection):
        self.raw = conn

    def one(self, sql: str, params: Any = None) -> Row | None:
        with self.raw.cursor(row_factory=dict_row) as cur:
            cur.execute(sql, params)
            return cur.fetchone() if cur.description else None

    def all(self, sql: str, params: Any = None) -> list[Row]:
        with self.raw.cursor(row_factory=dict_row) as cur:
            cur.execute(sql, params)
            return cur.fetchall() if cur.description else []

    def scalar(self, sql: str, params: Any = None) -> Any:
        with self.raw.cursor() as cur:
            cur.execute(sql, params)
            row = cur.fetchone() if cur.description else None
            return row[0] if row else None

    def execute(self, sql: str, params: Any = None) -> int:
        with self.raw.cursor() as cur:
            cur.execute(sql, params)
            return cur.rowcount


def _configure(conn: psycopg.Connection) -> None:
    conn.adapters.register_loader("uuid", TextLoader)
    conn.autocommit = False


class Database:
    def __init__(self, url: str, max_size: int = 10):
        self.url = url
        # Sessions run in UTC so timestamps always serialise the same way, whatever the server's zone.
        self.pool = ConnectionPool(
            url, min_size=1, max_size=max_size, configure=_configure, open=True, timeout=30, kwargs={"options": "-c timezone=UTC"}
        )

    def close(self) -> None:
        self.pool.close()

    @contextmanager
    def tx(self) -> Iterator[Conn]:
        with self.pool.connection() as conn:
            with conn.transaction():
                yield Conn(conn)

    def one(self, sql: str, params: Any = None) -> Row | None:
        with self.tx() as c:
            return c.one(sql, params)

    def all(self, sql: str, params: Any = None) -> list[Row]:
        with self.tx() as c:
            return c.all(sql, params)

    def scalar(self, sql: str, params: Any = None) -> Any:
        with self.tx() as c:
            return c.scalar(sql, params)

    def execute(self, sql: str, params: Any = None) -> int:
        with self.tx() as c:
            return c.execute(sql, params)


DbOrConn = Database | Conn


def is_unique_violation(err: BaseException, constraint: str | None = None) -> bool:
    cur: BaseException | None = err
    for _ in range(5):
        if isinstance(cur, psycopg.errors.UniqueViolation):
            if constraint is None:
                return True
            diag = getattr(cur, "diag", None)
            name = getattr(diag, "constraint_name", None) or ""
            return name == constraint or constraint in str(cur)
        cur = cur.__cause__ or cur.__context__ if cur else None
        if cur is None:
            return False
    return False


def run_migrations(url: str) -> list[str]:
    """Applies migrations/*.sql in order, once each, under an advisory lock (safe with many instances)."""
    applied: list[str] = []
    with psycopg.connect(url, autocommit=True) as conn:
        conn.execute("select pg_advisory_lock(hashtextextended('paysplit:migrations', 0))")
        try:
            conn.execute(
                "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())"
            )
            done = {r[0] for r in conn.execute("select name from schema_migrations").fetchall()}
            for path in sorted(MIGRATIONS_DIR.glob("*.sql")):
                if path.name in done:
                    continue
                sql = path.read_text(encoding="utf-8")
                statements = [s.strip() for s in re.split(r"-->\s*statement-breakpoint", sql) if s.strip()]
                with conn.transaction():
                    for stmt in statements:
                        conn.execute(stmt)  # type: ignore[arg-type]
                    conn.execute("insert into schema_migrations (name) values (%s)", (path.name,))
                applied.append(path.name)
        finally:
            conn.execute("select pg_advisory_unlock(hashtextextended('paysplit:migrations', 0))")
    return applied
