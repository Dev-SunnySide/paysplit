"""
Double-entry ledger. Balances are DERIVED from postings, never stored or mutated. The database
itself rejects unbalanced entries (deferred constraint trigger) and any UPDATE/DELETE of history
(see migrations/0002_ledger_guards.sql).
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal

from app.db import Conn, DbOrConn, jsonb
from app.money import assert_minor

NORMAL_SIDE = {"salary": "credit", "wallet": "credit", "payout_clearing": "credit", "provider_cash": "debit", "fee_expense": "debit"}


def get_user_account(db: DbOrConn, user_id: str, kind: Literal["salary", "payout_clearing"], currency: str) -> str:
    sel = "select id from ledger_accounts where user_id=%s and kind=%s and currency=%s and wallet_id is null"
    found = db.scalar(sel, (user_id, kind, currency))
    if found:
        return found
    db.execute(
        "insert into ledger_accounts (user_id, kind, currency, normal_side) values (%s,%s,%s,%s) on conflict do nothing",
        (user_id, kind, currency, NORMAL_SIDE[kind]),
    )
    return db.scalar(sel, (user_id, kind, currency))


def get_wallet_account(db: DbOrConn, user_id: str, wallet_id: str, currency: str) -> str:
    found = db.scalar("select id from ledger_accounts where wallet_id=%s", (wallet_id,))
    if found:
        return found
    db.execute(
        "insert into ledger_accounts (user_id, wallet_id, kind, currency, normal_side) values (%s,%s,'wallet',%s,'credit') on conflict do nothing",
        (user_id, wallet_id, currency),
    )
    return db.scalar("select id from ledger_accounts where wallet_id=%s", (wallet_id,))


def get_system_account(db: DbOrConn, kind: Literal["provider_cash", "fee_expense"], currency: str) -> str:
    sel = "select id from ledger_accounts where user_id is null and kind=%s and currency=%s"
    found = db.scalar(sel, (kind, currency))
    if found:
        return found
    db.execute(
        "insert into ledger_accounts (kind, currency, normal_side) values (%s,%s,%s) on conflict do nothing",
        (kind, currency, NORMAL_SIDE[kind]),
    )
    return db.scalar(sel, (kind, currency))


@dataclass(frozen=True)
class Posting:
    account_id: str
    direction: Literal["debit", "credit"]
    amount: int


def post_entry(
    db: Conn, *, reference: str, kind: str, description: str, currency: str, postings: list[Posting], metadata: dict[str, Any] | None = None
) -> str:
    """Posts one balanced journal entry. `reference` is unique, so posting the same business event
    twice fails at the database: every money movement is idempotent by construction."""
    postings = [p for p in postings if p.amount != 0]
    for p in postings:
        assert_minor(p.amount)
    debits = sum(p.amount for p in postings if p.direction == "debit")
    credits = sum(p.amount for p in postings if p.direction == "credit")
    if debits != credits or debits == 0:
        raise ValueError(f"unbalanced entry {reference}: {debits} != {credits}")
    entry_id = db.scalar(
        "insert into journal_entries (reference, kind, description, metadata) values (%s,%s,%s,%s) returning id",
        (reference, kind, description, jsonb(metadata or {})),
    )
    for p in postings:
        db.execute(
            "insert into ledger_postings (entry_id, account_id, direction, amount, currency) values (%s,%s,%s,%s,%s)",
            (entry_id, p.account_id, p.direction, p.amount, currency),
        )
    return entry_id


def balances_of(db: DbOrConn, account_ids: list[str], as_of: datetime | None = None) -> dict[str, int]:
    """Balance in each account's normal direction (credit-normal: credits - debits)."""
    out = {a: 0 for a in account_ids}
    if not account_ids:
        return out
    rows = db.all(
        """
        select p.account_id, a.normal_side,
               coalesce(sum(case when p.direction='debit' then p.amount else 0 end),0) as debits,
               coalesce(sum(case when p.direction='credit' then p.amount else 0 end),0) as credits
          from ledger_postings p join ledger_accounts a on a.id = p.account_id
         where p.account_id = any(%s::uuid[]) and (%s::timestamptz is null or p.created_at < %s::timestamptz)
         group by p.account_id, a.normal_side
        """,
        (account_ids, as_of, as_of),
    )
    for r in rows:
        d, c = int(r["debits"]), int(r["credits"])
        out[r["account_id"]] = c - d if r["normal_side"] == "credit" else d - c
    return out


def balance_of(db: DbOrConn, account_id: str, as_of: datetime | None = None) -> int:
    return balances_of(db, [account_id], as_of)[account_id]


def lock_user(db: Conn, user_id: str) -> None:
    """Serialises money operations per user inside a transaction (prevents double-spend)."""
    db.execute("select pg_advisory_xact_lock(hashtextextended(%s, 0))", (f"user:{user_id}",))


def trial_balance(db: DbOrConn) -> dict[str, Any]:
    """Global ledger invariant: across all accounts, total debits equal total credits."""
    row = db.one(
        """select coalesce(sum(case when direction='debit' then amount else 0 end),0) as debits,
                  coalesce(sum(case when direction='credit' then amount else 0 end),0) as credits from ledger_postings"""
    ) or {"debits": 0, "credits": 0}
    d, c = int(row["debits"]), int(row["credits"])
    return {"debits": d, "credits": c, "balanced": d == c}
