import { percentageOf } from '../lib/money.js';

/**
 * Pure, deterministic allocation planner (no I/O). Rules (PRD §9.2):
 *  - Rules run in ascending priority (1 = highest); ties go to the earlier-created rule, then id.
 *  - Percentage rules use the ORIGINAL confirmed salary amount as their base; the base never shrinks.
 *  - Percentages round DOWN to the minor unit, so rounding can never over-allocate.
 *  - Each rule is checked against funds left after earlier successful allocations. A rule that
 *    cannot be fully funded is SKIPPED (never partially paid) and later rules are still evaluated.
 *  - Beneficiary transfers must also fit the per-transfer limit, the remaining daily limit and the
 *    provider minimum.
 *  - Whatever is not allocated stays in the salary account (the remainder).
 */

export type PlanRule = {
  id: string;
  priority: number;
  createdAt: Date;
  method: 'fixed' | 'percentage';
  fixedAmount: number | null;
  percentageBps: number | null;
  destinationType: 'wallet' | 'beneficiary';
  /** false when the destination was removed or cannot receive funds. */
  destinationAvailable: boolean;
};

export type PlanInput = {
  /** Original confirmed salary amount: the base for percentage rules. */
  salaryAmount: number;
  /** Funds actually available for this execution (never more than the salary). */
  availableAmount: number;
  rules: PlanRule[];
  limits: {
    /** Smallest amount the payment provider will transfer. */
    minTransferAmount: number;
    /** Largest single transfer allowed for this user's tier. */
    perTransferLimit: number;
    /** What is left of the user's daily outbound limit. */
    remainingDailyOutbound: number;
  };
};

export type SkipReason =
  | 'insufficient_funds'
  | 'destination_unavailable'
  | 'zero_amount'
  | 'below_minimum_transfer'
  | 'exceeds_transfer_limit'
  | 'exceeds_daily_limit';

export type PlannedAllocation = {
  ruleId: string;
  position: number;
  destinationType: 'wallet' | 'beneficiary';
  requestedAmount: number;
  availableBefore: number;
  outcome: 'allocate' | 'skip';
  allocatedAmount: number;
  skipReason: SkipReason | null;
};

export type Plan = {
  allocations: PlannedAllocation[];
  totalToWallets: number;
  totalToBeneficiaries: number;
  totalSkippedRequested: number;
  remainingAmount: number;
};

export function sortRulesForExecution<T extends Pick<PlanRule, 'priority' | 'createdAt' | 'id'>>(rules: T[]): T[] {
  return [...rules].sort(
    (a, b) =>
      a.priority - b.priority ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export function requestedAmountFor(rule: Pick<PlanRule, 'method' | 'fixedAmount' | 'percentageBps'>, salaryAmount: number): number {
  if (rule.method === 'fixed') return rule.fixedAmount ?? 0;
  return percentageOf(salaryAmount, rule.percentageBps ?? 0);
}

export function planSplit(input: PlanInput): Plan {
  if (!Number.isSafeInteger(input.salaryAmount) || input.salaryAmount < 0) throw new RangeError('salaryAmount');
  if (!Number.isSafeInteger(input.availableAmount) || input.availableAmount < 0) throw new RangeError('availableAmount');

  let available = Math.min(input.availableAmount, input.salaryAmount);
  let dailyLeft = Math.max(0, input.limits.remainingDailyOutbound);
  const allocations: PlannedAllocation[] = [];
  let toWallets = 0;
  let toBeneficiaries = 0;
  let skipped = 0;

  sortRulesForExecution(input.rules).forEach((rule, index) => {
    const requested = requestedAmountFor(rule, input.salaryAmount);
    const base = {
      ruleId: rule.id,
      position: index + 1,
      destinationType: rule.destinationType,
      requestedAmount: requested,
      availableBefore: available,
    };
    const skip = (reason: SkipReason) => {
      skipped += requested;
      allocations.push({ ...base, outcome: 'skip', allocatedAmount: 0, skipReason: reason });
    };

    if (!rule.destinationAvailable) return skip('destination_unavailable');
    if (requested <= 0) return skip('zero_amount');
    if (requested > available) return skip('insufficient_funds');
    if (rule.destinationType === 'beneficiary') {
      if (requested < input.limits.minTransferAmount) return skip('below_minimum_transfer');
      if (requested > input.limits.perTransferLimit) return skip('exceeds_transfer_limit');
      if (requested > dailyLeft) return skip('exceeds_daily_limit');
      dailyLeft -= requested;
      toBeneficiaries += requested;
    } else {
      toWallets += requested;
    }
    available -= requested;
    allocations.push({ ...base, outcome: 'allocate', allocatedAmount: requested, skipReason: null });
  });

  return {
    allocations,
    totalToWallets: toWallets,
    totalToBeneficiaries: toBeneficiaries,
    totalSkippedRequested: skipped,
    remainingAmount: input.salaryAmount - toWallets - toBeneficiaries,
  };
}

export type AllocationState = 'success' | 'pending' | 'failed' | 'skipped';
export type ExecutionStatus = 'pending' | 'successful' | 'partially_completed' | 'failed';

/**
 * Overall execution status (FR-19): Pending while anything awaits confirmation; Successful when every
 * applicable allocation succeeded; Partially Completed when at least one succeeded and another was
 * skipped or failed; Failed when nothing succeeded.
 */
export function executionStatusOf(states: AllocationState[]): ExecutionStatus {
  if (states.some((s) => s === 'pending')) return 'pending';
  const succeeded = states.filter((s) => s === 'success').length;
  if (succeeded === 0) return 'failed';
  return succeeded === states.length ? 'successful' : 'partially_completed';
}
