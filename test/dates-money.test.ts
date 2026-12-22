import { describe, expect, it } from 'vitest';
import { expectedDateInMonth, formatLocalDate, nextExpectedSalaryDate, payCycleOf, startOfLocalDay } from '../src/lib/dates.js';
import { FieldCipher, maskAccountNumber } from '../src/lib/crypto.js';
import { formatMoney, percentageOf } from '../src/lib/money.js';

describe('pay-cycle dates', () => {
  it('clamps a 31st salary day to the last day of short months', () => {
    expect(formatLocalDate(expectedDateInMonth(2027, 2, 31))).toBe('2027-02-28');
    expect(formatLocalDate(expectedDateInMonth(2028, 2, 31))).toBe('2028-02-29');
    expect(formatLocalDate(expectedDateInMonth(2027, 4, 31))).toBe('2027-04-30');
  });

  it('computes the next expected date in the user timezone', () => {
    // 23:30 UTC on 24 Dec is already 25 Dec in Lagos (UTC+1).
    const at = new Date('2026-12-24T23:30:00Z');
    expect(formatLocalDate(nextExpectedSalaryDate(25, 'Africa/Lagos', at))).toBe('2026-12-25');
    expect(formatLocalDate(nextExpectedSalaryDate(20, 'Africa/Lagos', at))).toBe('2027-01-20');
  });

  it('assigns the pay cycle by local month', () => {
    expect(payCycleOf('Africa/Lagos', new Date('2026-12-31T23:30:00Z'))).toBe('2027-01');
    expect(payCycleOf('UTC', new Date('2026-12-31T23:30:00Z'))).toBe('2026-12');
  });

  it('finds local midnight', () => {
    expect(startOfLocalDay({ year: 2026, month: 12, day: 22 }, 'Africa/Lagos').toISOString()).toBe('2026-12-21T23:00:00.000Z');
  });
});

describe('money', () => {
  it('computes percentages in integer kobo, rounding down', () => {
    expect(percentageOf(60_000_000, 1000)).toBe(6_000_000);
    expect(percentageOf(333, 3333)).toBe(110);
    expect(percentageOf(Number.MAX_SAFE_INTEGER, 10_000)).toBe(Number.MAX_SAFE_INTEGER);
  });
  it('formats naira', () => {
    expect(formatMoney(60_000_000, 'NGN')).toContain('600,000.00');
  });
});

describe('field encryption', () => {
  it('round-trips and never repeats ciphertext', () => {
    const c = new FieldCipher(Buffer.alloc(32, 1).toString('base64'));
    const a = c.encrypt('22222222222');
    const b = c.encrypt('22222222222');
    expect(a).not.toBe(b);
    expect(c.decrypt(a)).toBe('22222222222');
    const [v, iv, tag, ct] = a.split('.') as [string, string, string, string];
    const tampered = [v, iv, tag, (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1)].join('.');
    expect(() => c.decrypt(tampered)).toThrow();
  });
  it('masks account numbers', () => {
    expect(maskAccountNumber('0123456789')).toBe('******6789');
  });
});
