import { and, eq } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { collectionAccounts, salaryReceipts, transactions, users } from '../db/schema.js';
import { payCycleOf } from '../lib/dates.js';
import { formatMoney } from '../lib/money.js';
import { audit } from './audit.js';
import { getSystemAccount, getUserAccount, lockUser, postEntry } from './ledger.js';
import { notify } from './notifications.js';
import { newReference } from './references.js';

export type SalaryCredit = {
  provider: string;
  providerReference: string;
  amount: number;
  fee: number;
  currency: string;
  sender: Record<string, unknown> | null;
  receivedAt: Date;
  source: 'virtual_account' | 'admin_test_payin';
  isTest: boolean;
  /** For virtual-account credits: the provider reference of the collection account. */
  collectionAccountReference?: string | null;
  /** For admin test pay-ins: the target user. */
  userId?: string;
};

/**
 * Records a CONFIRMED incoming salary payment exactly once (unique on provider + reference), posts it
 * to the ledger and creates the user-facing transaction. Duplicate provider events are no-ops.
 */
export async function ingestSalaryCredit(
  ctx: AppContext,
  credit: SalaryCredit,
): Promise<{ receiptId: string; userId: string; created: boolean } | { unmatched: true }> {
  if (!Number.isSafeInteger(credit.amount) || credit.amount <= 0) throw new Error('invalid salary amount');

  return ctx.db.transaction(async (tx) => {
    let userId = credit.userId;
    let collectionAccountId: string | null = null;
    if (credit.collectionAccountReference) {
      const [acct] = await tx
        .select({ id: collectionAccounts.id, userId: collectionAccounts.userId })
        .from(collectionAccounts)
        .where(and(eq(collectionAccounts.provider, credit.provider), eq(collectionAccounts.providerReference, credit.collectionAccountReference)));
      if (!acct) return { unmatched: true as const };
      userId = acct.userId;
      collectionAccountId = acct.id;
    }
    if (!userId) return { unmatched: true as const };

    await lockUser(tx, userId);
    const [existing] = await tx
      .select({ id: salaryReceipts.id })
      .from(salaryReceipts)
      .where(and(eq(salaryReceipts.provider, credit.provider), eq(salaryReceipts.providerReference, credit.providerReference)));
    if (existing) return { receiptId: existing.id, userId, created: false };

    const [user] = await tx.select().from(users).where(eq(users.id, userId));
    if (!user) return { unmatched: true as const };

    const fee = Math.min(Math.max(credit.fee, 0), credit.amount);
    const txRef = newReference('SAL');
    const [receipt] = await tx
      .insert(salaryReceipts)
      .values({
        userId,
        collectionAccountId,
        provider: credit.provider,
        providerReference: credit.providerReference,
        amount: credit.amount,
        fee,
        currency: credit.currency,
        sender: credit.sender,
        isTest: credit.isTest,
        source: credit.source,
        payCycle: payCycleOf(user.timezone, credit.receivedAt),
        receivedAt: credit.receivedAt,
      })
      .returning();

    // The user is credited the full salary. Any collection fee charged by the provider is absorbed
    // by PaySplit as an expense, so the user's numbers always match what their employer sent.
    const salaryAcct = await getUserAccount(tx, userId, 'salary', credit.currency);
    await postEntry(tx, {
      reference: `salary:${receipt!.id}`,
      kind: 'salary_receipt',
      description: `Salary received (${credit.provider} ${credit.providerReference})`,
      currency: credit.currency,
      postings: [
        { accountId: await getSystemAccount(tx, 'provider_cash', credit.currency), direction: 'debit', amount: credit.amount - fee },
        { accountId: await getSystemAccount(tx, 'fee_expense', credit.currency), direction: 'debit', amount: fee },
        { accountId: salaryAcct, direction: 'credit', amount: credit.amount },
      ],
      metadata: { receiptId: receipt!.id, isTest: credit.isTest },
    });

    const senderName = typeof credit.sender?.accountName === 'string' ? credit.sender.accountName : null;
    const [txn] = await tx
      .insert(transactions)
      .values({
        userId,
        reference: txRef,
        type: 'salary_credit',
        status: 'success',
        amount: credit.amount,
        currency: credit.currency,
        description: credit.isTest ? 'Test salary pay-in' : 'Salary received',
        sourceLabel: senderName ?? (credit.isTest ? 'Admin test pay-in' : 'Employer'),
        destinationLabel: 'Salary account',
        category: 'salary',
        salaryReceiptId: receipt!.id,
        providerReference: credit.providerReference,
        isTest: credit.isTest,
        completedAt: credit.receivedAt,
      })
      .returning({ id: transactions.id });
    await tx.update(salaryReceipts).set({ transactionId: txn!.id }).where(eq(salaryReceipts.id, receipt!.id));

    await notify(tx, {
      userId,
      type: 'salary_received',
      title: 'Salary received',
      body: `${formatMoney(credit.amount, credit.currency)} arrived in your salary account.`,
      data: { receiptId: receipt!.id, transactionId: txn!.id },
      dedupeKey: `salary_received:${receipt!.id}`,
      email: {
        category: 'salary_received',
        subject: `Salary received: ${formatMoney(credit.amount, credit.currency)}`,
        text: `We received ${formatMoney(credit.amount, credit.currency)} in your PaySplit salary account (reference ${txRef}).\n\nYour active split rules will now run.`,
      },
    });
    await audit(tx, { type: 'provider', id: credit.provider }, 'salary.received', { type: 'salary_receipt', id: receipt!.id }, {
      amount: credit.amount,
      isTest: credit.isTest,
    });
    return { receiptId: receipt!.id, userId, created: true };
  });
}
