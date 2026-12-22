import PDFDocument from 'pdfkit';
import { and, asc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import type { AppContext } from '../context.js';
import { transactions, transfers, users, wallets } from '../db/schema.js';
import { maskAccountNumber } from '../lib/crypto.js';
import { formatMoney } from '../lib/money.js';
import { balancesOf, getUserAccount, getWalletAccount } from './ledger.js';

type UserRow = typeof users.$inferSelect;
type TxnRow = typeof transactions.$inferSelect;

/**
 * Account statement for a period. "Funds held" = salary account + wallets + transfers in flight,
 * all read from the ledger. Reconciliation identity (checked and reported):
 *   opening + money in - money out = closing
 * Money in: salary credits and reversals. Money out: transfers that actually left (settled).
 * Wallet allocations and wallet->salary moves are internal and net to zero.
 */
export async function buildStatement(ctx: AppContext, user: UserRow, from: Date, to: Date) {
  const accountIds = [
    await getUserAccount(ctx.db, user.id, 'salary', user.currency),
    await getUserAccount(ctx.db, user.id, 'payout_clearing', user.currency),
  ];
  const ws = await ctx.db.select({ id: wallets.id }).from(wallets).where(eq(wallets.userId, user.id));
  for (const w of ws) accountIds.push(await getWalletAccount(ctx.db, user.id, w.id, user.currency));

  const sumAt = async (at: Date) => [...(await balancesOf(ctx.db, accountIds, at)).values()].reduce((a, b) => a + b, 0);
  const opening = await sumAt(from);
  const closing = await sumAt(to);

  const rows = await ctx.db
    .select()
    .from(transactions)
    .where(and(eq(transactions.userId, user.id), gte(transactions.createdAt, from), lt(transactions.createdAt, to)))
    .orderBy(asc(transactions.createdAt));

  const moneyIn = rows.filter((t) => (t.type === 'salary_credit' || t.type === 'reversal') && t.status === 'success').reduce((a, t) => a + t.amount, 0);
  // Money leaves the user's funds when a transfer SETTLES (not when it is queued), so count by
  // settlement time. Reversed transfers settled first and came back later as a separate reversal row.
  const [out] = await ctx.db
    .select({ total: sql<string>`coalesce(sum(${transfers.amount}), 0)` })
    .from(transfers)
    .where(and(eq(transfers.userId, user.id), inArray(transfers.status, ['success', 'reversed']), gte(transfers.completedAt, from), lt(transfers.completedAt, to)));
  const moneyOut = Number(out?.total ?? 0);
  const inFlight = rows.filter((t) => t.type === 'beneficiary_transfer' && (t.status === 'pending' || t.status === 'retrying')).reduce((a, t) => a + t.amount, 0);
  const expectedClosing = opening + moneyIn - moneyOut;

  return {
    user,
    from,
    to,
    currency: user.currency,
    rows,
    totals: {
      openingBalance: opening,
      moneyIn,
      moneyOut,
      inFlight,
      closingBalance: closing,
      reconciled: expectedClosing === closing,
      difference: closing - expectedClosing,
    },
  };
}

const TYPE_LABEL: Record<string, string> = {
  salary_credit: 'Salary received',
  wallet_allocation: 'Wallet allocation',
  beneficiary_transfer: 'Beneficiary transfer',
  wallet_to_salary: 'Wallet to salary account',
  reversal: 'Reversal',
};

function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // neutralise spreadsheet formula injection
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function statementCsv(s: Awaited<ReturnType<typeof buildStatement>>): string {
  const header = ['date', 'reference', 'type', 'description', 'source', 'destination', 'status', 'amount_minor', 'amount', 'currency'];
  const lines = s.rows.map((t) =>
    [t.createdAt.toISOString(), t.reference, TYPE_LABEL[t.type] ?? t.type, t.description, t.sourceLabel, t.destinationLabel, t.status, t.amount, (t.amount / 100).toFixed(2), t.currency]
      .map(csvCell)
      .join(','),
  );
  const summary = [
    '',
    `# Statement period,${s.from.toISOString()},${s.to.toISOString()}`,
    `# Opening balance (minor),${s.totals.openingBalance}`,
    `# Money in (minor),${s.totals.moneyIn}`,
    `# Money out (minor),${s.totals.moneyOut}`,
    `# Closing balance (minor),${s.totals.closingBalance}`,
    `# Reconciled,${s.totals.reconciled}`,
  ];
  return [header.join(','), ...lines, ...summary].join('\n');
}

function pdfToBuffer(build: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: 'PaySplit', Author: 'PaySplit' } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    build(doc);
    doc.end();
  });
}

// PDF standard fonts cannot render the naira sign; use the ISO code in PDFs.
const pdfMoney = (amount: number, currency: string) => formatMoney(amount, currency).replace('₦', 'NGN ');

export function statementPdf(s: Awaited<ReturnType<typeof buildStatement>>): Promise<Buffer> {
  return pdfToBuffer((doc) => {
    doc.fontSize(18).text('PaySplit account statement');
    doc.moveDown(0.3).fontSize(10).fillColor('#555')
      .text(`${s.user.firstName} ${s.user.lastName} · ${s.user.email}`)
      .text(`Period: ${s.from.toISOString().slice(0, 10)} to ${s.to.toISOString().slice(0, 10)} (UTC)`);
    doc.moveDown().fillColor('#000').fontSize(11);
    const t = s.totals;
    [
      ['Opening balance', t.openingBalance],
      ['Money in', t.moneyIn],
      ['Money out', t.moneyOut],
      ['Closing balance', t.closingBalance],
    ].forEach(([label, v]) => doc.text(`${label}: ${pdfMoney(v as number, s.currency)}`));
    doc.fontSize(9).fillColor(t.reconciled ? '#047857' : '#b91c1c').text(t.reconciled ? 'Totals reconcile with the ledger.' : `Ledger difference: ${t.difference}`);
    doc.moveDown().fillColor('#000').fontSize(9);
    if (s.rows.length === 0) doc.text('No transactions in this period.');
    for (const r of s.rows) {
      doc.text(
        `${r.createdAt.toISOString().slice(0, 16).replace('T', ' ')}  ${r.reference}  ${TYPE_LABEL[r.type] ?? r.type}  ${r.sourceLabel} -> ${r.destinationLabel}  ${r.status.toUpperCase()}  ${pdfMoney(r.amount, r.currency)}`,
      );
    }
  });
}

export function receiptPdf(t: TxnRow, extra: { recipientAccount?: string | null; executionReference?: string | null }): Promise<Buffer> {
  return pdfToBuffer((doc) => {
    doc.fontSize(18).text('PaySplit transaction receipt');
    doc.moveDown().fontSize(11);
    const lines: [string, string][] = [
      ['Reference', t.reference],
      ['Type', TYPE_LABEL[t.type] ?? t.type],
      ['Amount', pdfMoney(t.amount, t.currency)],
      ['Status', t.status.toUpperCase()],
      ['Date', (t.completedAt ?? t.createdAt).toISOString()],
      ['From', t.sourceLabel],
      ['To', t.destinationLabel + (extra.recipientAccount ? ` (${maskAccountNumber(extra.recipientAccount)})` : '')],
      ['Description', t.description],
    ];
    if (t.providerReference) lines.push(['Provider reference', t.providerReference]);
    if (extra.executionReference) lines.push(['Split execution', extra.executionReference]);
    for (const [k, v] of lines) doc.font('Helvetica-Bold').text(`${k}: `, { continued: true }).font('Helvetica').text(v);
    doc.moveDown().fontSize(8).fillColor('#555').text('This receipt reflects the authoritative PaySplit transaction record at the time of download.');
  });
}
