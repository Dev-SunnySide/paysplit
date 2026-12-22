/**
 * Money helpers. Every amount in PaySplit is an integer count of minor units
 * (kobo for NGN). Floating point is never used for money; percentage maths is
 * done in BigInt and always rounds DOWN, so allocations can never exceed the base.
 */

export const MINOR_UNITS: Record<string, number> = { NGN: 2, USD: 2, GHS: 2, KES: 2, ZAR: 2 };

export function assertMinor(amount: number, field = 'amount'): number {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError(`${field} must be a non-negative integer number of minor units`);
  }
  return amount;
}

/** floor(base * bps / 10000), exact for any safe-integer base. 10000 bps = 100%. */
export function percentageOf(base: number, bps: number): number {
  assertMinor(base, 'base');
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new RangeError('bps must be 0..10000');
  return Number((BigInt(base) * BigInt(bps)) / 10_000n);
}

/** Human formatting for emails/receipts, e.g. 60000000 NGN -> "₦600,000.00". */
export function formatMoney(amount: number, currency = 'NGN'): string {
  const digits = MINOR_UNITS[currency] ?? 2;
  const major = amount / 10 ** digits;
  return new Intl.NumberFormat('en-NG', { style: 'currency', currency, minimumFractionDigits: digits }).format(major);
}

export function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}
