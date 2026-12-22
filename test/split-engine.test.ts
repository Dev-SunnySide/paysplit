import { describe, expect, it } from 'vitest';
import { executionStatusOf, planSplit, type PlanRule } from '../src/domain/split-engine.js';
import { percentageOf } from '../src/lib/money.js';

const NAIRA = 100; // minor units per naira
const LIMITS = { minTransferAmount: 100, perTransferLimit: 5_000_000 * NAIRA, remainingDailyOutbound: 20_000_000 * NAIRA };

let seq = 0;
function rule(p: Partial<PlanRule> & Pick<PlanRule, 'method'>): PlanRule {
  seq++;
  return {
    id: `r${String(seq).padStart(3, '0')}`,
    priority: 5,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)),
    fixedAmount: null,
    percentageBps: null,
    destinationType: 'beneficiary',
    destinationAvailable: true,
    ...p,
  };
}

describe('planSplit', () => {
  it('splits the brief example: 600k salary, 10% tithe, 100k mum, 50k brother, 200k savings', () => {
    const salary = 600_000 * NAIRA;
    const rules = [
      rule({ method: 'percentage', percentageBps: 1000, priority: 1 }),
      rule({ method: 'fixed', fixedAmount: 100_000 * NAIRA, priority: 2 }),
      rule({ method: 'fixed', fixedAmount: 50_000 * NAIRA, priority: 3 }),
      rule({ method: 'fixed', fixedAmount: 200_000 * NAIRA, priority: 4, destinationType: 'wallet' }),
    ];
    const plan = planSplit({ salaryAmount: salary, availableAmount: salary, rules, limits: LIMITS });
    expect(plan.allocations.map((a) => a.allocatedAmount)).toEqual([60_000, 100_000, 50_000, 200_000].map((n) => n * NAIRA));
    expect(plan.totalToBeneficiaries).toBe(210_000 * NAIRA);
    expect(plan.totalToWallets).toBe(200_000 * NAIRA);
    expect(plan.remainingAmount).toBe(190_000 * NAIRA);
    // Conservation: nothing created or lost.
    expect(plan.totalToWallets + plan.totalToBeneficiaries + plan.remainingAmount).toBe(salary);
  });

  it('skips (never partially pays) a rule that cannot be fully funded, and keeps evaluating later rules', () => {
    const rules = [
      rule({ method: 'fixed', fixedAmount: 70_000, priority: 1 }),
      rule({ method: 'fixed', fixedAmount: 50_000, priority: 2 }), // only 30_000 left -> skip
      rule({ method: 'fixed', fixedAmount: 20_000, priority: 3 }), // still fits
    ];
    const plan = planSplit({ salaryAmount: 100_000, availableAmount: 100_000, rules, limits: LIMITS });
    expect(plan.allocations.map((a) => [a.outcome, a.allocatedAmount, a.skipReason])).toEqual([
      ['allocate', 70_000, null],
      ['skip', 0, 'insufficient_funds'],
      ['allocate', 20_000, null],
    ]);
    expect(plan.allocations[1]!.availableBefore).toBe(30_000);
    expect(plan.remainingAmount).toBe(10_000);
  });

  it('bases percentages on the original salary, not the shrinking remainder', () => {
    const rules = [
      rule({ method: 'fixed', fixedAmount: 50_000, priority: 1, destinationType: 'wallet' }),
      rule({ method: 'percentage', percentageBps: 2500, priority: 2, destinationType: 'wallet' }),
    ];
    const plan = planSplit({ salaryAmount: 100_000, availableAmount: 100_000, rules, limits: LIMITS });
    expect(plan.allocations[1]!.allocatedAmount).toBe(25_000);
  });

  it('orders by priority, then creation time, then id', () => {
    const late = rule({ method: 'fixed', fixedAmount: 1_000, priority: 1, createdAt: new Date('2026-02-01') });
    const early = rule({ method: 'fixed', fixedAmount: 1_000, priority: 1, createdAt: new Date('2026-01-01') });
    const first = rule({ method: 'fixed', fixedAmount: 1_000, priority: 1, createdAt: new Date('2025-12-31') });
    const low = rule({ method: 'fixed', fixedAmount: 1_000, priority: 10 });
    const plan = planSplit({ salaryAmount: 10_000, availableAmount: 10_000, rules: [low, late, early, first], limits: LIMITS });
    expect(plan.allocations.map((a) => a.ruleId)).toEqual([first.id, early.id, late.id, low.id]);
    expect(plan.allocations.map((a) => a.position)).toEqual([1, 2, 3, 4]);
  });

  it('rounds percentages down so the total can never exceed the salary', () => {
    // 3 x 33.33% of 100.01 naira
    const rules = [1, 2, 3].map((p) => rule({ method: 'percentage', percentageBps: 3333, priority: p, destinationType: 'wallet' }));
    const plan = planSplit({ salaryAmount: 10_001, availableAmount: 10_001, rules, limits: LIMITS });
    expect(plan.allocations.map((a) => a.allocatedAmount)).toEqual([3333, 3333, 3333]);
    expect(plan.remainingAmount).toBe(2);
    expect(percentageOf(999, 10_000)).toBe(999);
    expect(percentageOf(1, 5000)).toBe(0);
  });

  it('applies tier limits and the provider minimum to beneficiary transfers only', () => {
    const rules = [
      rule({ method: 'fixed', fixedAmount: 50, priority: 1 }), // below provider minimum
      rule({ method: 'fixed', fixedAmount: 50, priority: 2, destinationType: 'wallet' }), // wallets have no minimum
      rule({ method: 'fixed', fixedAmount: 6_000, priority: 3 }), // over per-transfer limit
      rule({ method: 'fixed', fixedAmount: 4_000, priority: 4 }),
      rule({ method: 'fixed', fixedAmount: 2_000, priority: 5 }), // daily limit exhausted
    ];
    const plan = planSplit({
      salaryAmount: 100_000,
      availableAmount: 100_000,
      rules,
      limits: { minTransferAmount: 100, perTransferLimit: 5_000, remainingDailyOutbound: 5_000 },
    });
    expect(plan.allocations.map((a) => a.skipReason)).toEqual(['below_minimum_transfer', null, 'exceeds_transfer_limit', null, 'exceeds_daily_limit']);
  });

  it('blocks all disbursement for an unverified tier (zero limits) but still allows wallets', () => {
    const rules = [rule({ method: 'fixed', fixedAmount: 1_000, priority: 1 }), rule({ method: 'fixed', fixedAmount: 1_000, priority: 2, destinationType: 'wallet' })];
    const plan = planSplit({ salaryAmount: 10_000, availableAmount: 10_000, rules, limits: { minTransferAmount: 100, perTransferLimit: 0, remainingDailyOutbound: 0 } });
    expect(plan.allocations.map((a) => a.outcome)).toEqual(['skip', 'allocate']);
  });

  it('skips removed destinations and zero amounts', () => {
    const rules = [
      rule({ method: 'fixed', fixedAmount: 1_000, priority: 1, destinationAvailable: false }),
      rule({ method: 'percentage', percentageBps: 1, priority: 2 }), // 0.01% of 50 kobo floors to 0
    ];
    const plan = planSplit({ salaryAmount: 50, availableAmount: 50, rules, limits: LIMITS });
    expect(plan.allocations.map((a) => a.skipReason)).toEqual(['destination_unavailable', 'zero_amount']);
    expect(plan.remainingAmount).toBe(50);
  });

  it('never allocates more than is actually available', () => {
    const rules = [rule({ method: 'fixed', fixedAmount: 8_000, priority: 1, destinationType: 'wallet' })];
    const plan = planSplit({ salaryAmount: 10_000, availableAmount: 5_000, rules, limits: LIMITS });
    expect(plan.allocations[0]!.skipReason).toBe('insufficient_funds');
  });

  it('rejects non-integer money', () => {
    expect(() => planSplit({ salaryAmount: 10.5, availableAmount: 10, rules: [], limits: LIMITS })).toThrow(RangeError);
  });
});

describe('executionStatusOf', () => {
  it('derives the overall status', () => {
    expect(executionStatusOf(['success', 'pending'])).toBe('pending');
    expect(executionStatusOf(['success', 'success'])).toBe('successful');
    expect(executionStatusOf(['success', 'skipped'])).toBe('partially_completed');
    expect(executionStatusOf(['success', 'failed'])).toBe('partially_completed');
    expect(executionStatusOf(['failed', 'skipped'])).toBe('failed');
    expect(executionStatusOf([])).toBe('failed');
  });
});
