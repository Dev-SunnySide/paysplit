import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { DbOrTx } from '../db/client.js';
import { journalEntries, ledgerAccounts, ledgerPostings } from '../db/schema.js';
import { assertMinor } from '../lib/money.js';

/**
 * Double-entry ledger. Balances are DERIVED from postings, never stored or mutated.
 * The database itself rejects unbalanced entries (deferred constraint trigger) and any
 * UPDATE/DELETE of history (see drizzle/0001_ledger_guards.sql).
 */

export type AccountKind = 'salary' | 'wallet' | 'payout_clearing' | 'provider_cash' | 'fee_expense';
const NORMAL_SIDE: Record<AccountKind, 'debit' | 'credit'> = {
  salary: 'credit',
  wallet: 'credit',
  payout_clearing: 'credit',
  provider_cash: 'debit',
  fee_expense: 'debit',
};

export async function getUserAccount(db: DbOrTx, userId: string, kind: 'salary' | 'payout_clearing', currency: string): Promise<string> {
  const found = await db
    .select({ id: ledgerAccounts.id })
    .from(ledgerAccounts)
    .where(and(eq(ledgerAccounts.userId, userId), eq(ledgerAccounts.kind, kind), eq(ledgerAccounts.currency, currency), isNull(ledgerAccounts.walletId)));
  if (found[0]) return found[0].id;
  await db
    .insert(ledgerAccounts)
    .values({ userId, kind, currency, normalSide: NORMAL_SIDE[kind] })
    .onConflictDoNothing();
  return getUserAccount(db, userId, kind, currency);
}

export async function getWalletAccount(db: DbOrTx, userId: string, walletId: string, currency: string): Promise<string> {
  const found = await db.select({ id: ledgerAccounts.id }).from(ledgerAccounts).where(eq(ledgerAccounts.walletId, walletId));
  if (found[0]) return found[0].id;
  await db.insert(ledgerAccounts).values({ userId, walletId, kind: 'wallet', currency, normalSide: 'credit' }).onConflictDoNothing();
  return getWalletAccount(db, userId, walletId, currency);
}

export async function getSystemAccount(db: DbOrTx, kind: 'provider_cash' | 'fee_expense', currency: string): Promise<string> {
  const found = await db
    .select({ id: ledgerAccounts.id })
    .from(ledgerAccounts)
    .where(and(isNull(ledgerAccounts.userId), eq(ledgerAccounts.kind, kind), eq(ledgerAccounts.currency, currency)));
  if (found[0]) return found[0].id;
  await db.insert(ledgerAccounts).values({ kind, currency, normalSide: NORMAL_SIDE[kind] }).onConflictDoNothing();
  return getSystemAccount(db, kind, currency);
}

export type Posting = { accountId: string; direction: 'debit' | 'credit'; amount: number };

/**
 * Posts one balanced journal entry. `reference` is unique: posting the same business event twice
 * fails at the database, which makes every money movement idempotent by construction.
 */
export async function postEntry(
  db: DbOrTx,
  entry: { reference: string; kind: string; description: string; currency: string; postings: Posting[]; metadata?: Record<string, unknown> },
): Promise<string> {
  const postings = entry.postings.filter((p) => p.amount !== 0);
  postings.forEach((p) => assertMinor(p.amount));
  const debits = postings.filter((p) => p.direction === 'debit').reduce((a, p) => a + p.amount, 0);
  const credits = postings.filter((p) => p.direction === 'credit').reduce((a, p) => a + p.amount, 0);
  if (debits !== credits || debits === 0) throw new Error(`unbalanced entry ${entry.reference}: ${debits} != ${credits}`);

  const [row] = await db
    .insert(journalEntries)
    .values({ reference: entry.reference, kind: entry.kind, description: entry.description, metadata: entry.metadata ?? {} })
    .returning({ id: journalEntries.id });
  await db.insert(ledgerPostings).values(
    postings.map((p) => ({ entryId: row!.id, accountId: p.accountId, direction: p.direction, amount: p.amount, currency: entry.currency })),
  );
  return row!.id;
}

/** Balance in the account's normal direction (credit-normal: credits - debits). Optionally as of a point in time. */
export async function balanceOf(db: DbOrTx, accountId: string, asOf?: Date): Promise<number> {
  const balances = await balancesOf(db, [accountId], asOf);
  return balances.get(accountId) ?? 0;
}

export async function balancesOf(db: DbOrTx, accountIds: string[], asOf?: Date): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (accountIds.length === 0) return out;
  const rows = await db
    .select({
      accountId: ledgerPostings.accountId,
      normalSide: ledgerAccounts.normalSide,
      debits: sql<string>`coalesce(sum(case when ${ledgerPostings.direction} = 'debit' then ${ledgerPostings.amount} else 0 end), 0)`,
      credits: sql<string>`coalesce(sum(case when ${ledgerPostings.direction} = 'credit' then ${ledgerPostings.amount} else 0 end), 0)`,
    })
    .from(ledgerPostings)
    .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerPostings.accountId))
    .where(and(inArray(ledgerPostings.accountId, accountIds), asOf ? lt(ledgerPostings.createdAt, asOf) : undefined))
    .groupBy(ledgerPostings.accountId, ledgerAccounts.normalSide);
  for (const id of accountIds) out.set(id, 0);
  for (const r of rows) {
    const d = Number(r.debits);
    const c = Number(r.credits);
    out.set(r.accountId, r.normalSide === 'credit' ? c - d : d - c);
  }
  return out;
}

/** Serialises money operations per user inside a transaction (prevents double-spend under concurrency). */
export async function lockUser(tx: DbOrTx, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`user:${userId}`}, 0))`);
}

/** Global ledger invariant: across all accounts, total debits equal total credits. */
export async function trialBalance(db: DbOrTx): Promise<{ debits: number; credits: number; balanced: boolean }> {
  const res = await db.execute(sql`
    select coalesce(sum(case when direction = 'debit' then amount else 0 end), 0)::text as debits,
           coalesce(sum(case when direction = 'credit' then amount else 0 end), 0)::text as credits
      from ledger_postings`);
  const row = (res as unknown as { rows: { debits: string; credits: string }[] }).rows[0]!;
  const debits = Number(row.debits);
  const credits = Number(row.credits);
  return { debits, credits, balanced: debits === credits };
}
