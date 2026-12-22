import { z } from 'zod';
import type {
  beneficiaries,
  collectionAccounts,
  notifications,
  splitAllocations,
  splitExecutions,
  splitRules,
  transactions,
  users,
  wallets,
} from '../db/schema.js';
import { maskAccountNumber } from '../lib/crypto.js';
import { formatLocalDate, nextExpectedSalaryDate } from '../lib/dates.js';
import { skipMessage } from '../services/splits.js';
import { BENEFICIARY_CATEGORIES, Currency, KYC_STATUSES, Money, NullableTimestamp, Timestamp, WALLET_CATEGORIES } from './schemas.js';

// ------------------------------------------------------------------ users

export const UserDto = z.object({
  id: z.uuid(),
  firstName: z.string(),
  lastName: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
  country: z.string().nullable(),
  phone: z.string().nullable(),
  timezone: z.string(),
  currency: Currency,
  expectedSalaryDay: z.number().int().nullable().describe('Day of month (1-31) salary normally arrives. An estimate, never a trigger.'),
  expectedSalaryAmount: Money.nullable(),
  nextExpectedSalaryDate: z.string().nullable().describe('YYYY-MM-DD in the user timezone; labelled "expected", not confirmed'),
  kycStatus: z.enum(KYC_STATUSES),
  createdAt: Timestamp,
});
export function toUserDto(u: typeof users.$inferSelect, now = new Date()): z.infer<typeof UserDto> {
  return {
    id: u.id,
    firstName: u.firstName,
    lastName: u.lastName,
    email: u.email,
    emailVerified: Boolean(u.emailVerifiedAt),
    country: u.country,
    phone: u.phone,
    timezone: u.timezone,
    currency: u.currency,
    expectedSalaryDay: u.expectedSalaryDay,
    expectedSalaryAmount: u.expectedSalaryAmount,
    nextExpectedSalaryDate: u.expectedSalaryDay ? formatLocalDate(nextExpectedSalaryDate(u.expectedSalaryDay, u.timezone, now)) : null,
    kycStatus: u.kycStatus as z.infer<typeof UserDto>['kycStatus'],
    createdAt: u.createdAt,
  };
}

export const TokenPairDto = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  tokenType: z.literal('Bearer'),
  expiresIn: z.number().int().describe('Access token lifetime in seconds'),
});

// ------------------------------------------------------------------ salary account

export const CollectionAccountDto = z.object({
  status: z.enum(['not_provisioned', 'pending', 'active', 'failed']),
  accountNumber: z.string().nullable(),
  accountName: z.string().nullable(),
  bankName: z.string().nullable(),
  bankCode: z.string().nullable(),
  currency: Currency,
  balance: Money.describe('Salary remaining in the collection account (from the ledger)'),
  failureReason: z.string().nullable(),
  nextStep: z.string().nullable(),
});
export function toCollectionAccountDto(
  acct: typeof collectionAccounts.$inferSelect | undefined,
  balance: number,
  currency: string,
  kycApproved: boolean,
): z.infer<typeof CollectionAccountDto> {
  const status = acct ? (acct.status as 'pending' | 'active' | 'failed') : 'not_provisioned';
  const nextStep = !kycApproved
    ? 'Complete identity verification to get your salary account.'
    : status === 'pending' || status === 'not_provisioned'
      ? 'Your salary account is being created. This usually takes a moment.'
      : status === 'failed'
        ? 'Provisioning failed. Retry with POST /v1/salary-account/provision or contact support.'
        : null;
  return {
    status,
    accountNumber: acct?.accountNumber ?? null,
    accountName: acct?.accountName ?? null,
    bankName: acct?.bankName ?? null,
    bankCode: acct?.bankCode ?? null,
    currency,
    balance,
    failureReason: acct?.failureReason ?? null,
    nextStep,
  };
}

// ------------------------------------------------------------------ split rules

export const RuleDto = z.object({
  id: z.uuid(),
  name: z.string(),
  destinationType: z.enum(['wallet', 'beneficiary']),
  destinationId: z.uuid(),
  destinationName: z.string(),
  destinationCategory: z.string(),
  method: z.enum(['fixed', 'percentage']),
  fixedAmount: Money.nullable(),
  percentageBps: z.number().int().nullable().describe('Basis points: 1000 = 10.00%'),
  priority: z.number().int().min(1).max(10).describe('1 = highest, executes first'),
  status: z.enum(['draft', 'active', 'paused']),
  operational: z.boolean().describe('False when the rule cannot execute right now (e.g. KYC not approved, destination removed)'),
  blockedReason: z.string().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export function toRuleDto(
  r: typeof splitRules.$inferSelect,
  dest: { name: string; category: string; deletedAt: Date | null } | null,
  kycApproved: boolean,
): z.infer<typeof RuleDto> {
  const blockedReason =
    r.status !== 'active'
      ? null
      : !dest || dest.deletedAt
        ? 'Destination no longer exists'
        : !kycApproved
          ? 'Identity verification required before rules can execute'
          : null;
  return {
    id: r.id,
    name: r.name,
    destinationType: r.destinationType as 'wallet' | 'beneficiary',
    destinationId: (r.walletId ?? r.beneficiaryId)!,
    destinationName: dest?.name ?? '(removed)',
    destinationCategory: dest?.category ?? 'other',
    method: r.method as 'fixed' | 'percentage',
    fixedAmount: r.fixedAmount,
    percentageBps: r.percentageBps,
    priority: r.priority,
    status: r.status as 'draft' | 'active' | 'paused',
    operational: r.status === 'active' && blockedReason === null,
    blockedReason,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

// ------------------------------------------------------------------ wallets & beneficiaries

export const WalletDto = z.object({
  id: z.uuid(),
  name: z.string(),
  category: z.enum(WALLET_CATEGORIES),
  description: z.string().nullable(),
  currency: Currency,
  balance: Money,
  targetAmount: Money.nullable(),
  targetProgressBps: z.number().int().nullable().describe('balance / target in basis points (10000 = 100%). Informational only; never locks funds.'),
  splitRuleId: z.uuid().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export function toWalletDto(w: typeof wallets.$inferSelect, balance: number, ruleId: string | null): z.infer<typeof WalletDto> {
  return {
    id: w.id,
    name: w.name,
    category: w.category as z.infer<typeof WalletDto>['category'],
    description: w.description,
    currency: w.currency,
    balance,
    targetAmount: w.targetAmount,
    targetProgressBps: w.targetAmount ? Math.floor((balance * 10_000) / w.targetAmount) : null,
    splitRuleId: ruleId,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

export const BeneficiaryDto = z.object({
  id: z.uuid(),
  name: z.string(),
  category: z.enum(BENEFICIARY_CATEGORIES),
  bankCode: z.string(),
  bankName: z.string(),
  accountNumberMasked: z.string(),
  accountName: z.string(),
  narration: z.string().nullable(),
  currency: Currency,
  splitRuleId: z.uuid().nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export function toBeneficiaryDto(b: typeof beneficiaries.$inferSelect, ruleId: string | null): z.infer<typeof BeneficiaryDto> {
  return {
    id: b.id,
    name: b.name,
    category: b.category as z.infer<typeof BeneficiaryDto>['category'],
    bankCode: b.bankCode,
    bankName: b.bankName,
    accountNumberMasked: maskAccountNumber(b.accountNumber),
    accountName: b.accountName,
    narration: b.narration,
    currency: b.currency,
    splitRuleId: ruleId,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
}

// ------------------------------------------------------------------ transactions

export const TRANSACTION_TYPES = ['salary_credit', 'wallet_allocation', 'beneficiary_transfer', 'wallet_to_salary', 'reversal'] as const;
export const TRANSACTION_STATUSES = ['pending', 'retrying', 'success', 'failed', 'reversed'] as const;

export const TransactionDto = z.object({
  id: z.uuid(),
  reference: z.string(),
  type: z.enum(TRANSACTION_TYPES),
  status: z.enum(TRANSACTION_STATUSES),
  amount: Money,
  fee: Money.describe('Fee charged to the user (PaySplit absorbs provider fees in v1, so this is 0)'),
  currency: Currency,
  description: z.string(),
  source: z.string(),
  destination: z.string(),
  category: z.string().nullable(),
  walletId: z.uuid().nullable(),
  beneficiaryId: z.uuid().nullable(),
  executionId: z.uuid().nullable(),
  ruleId: z.uuid().nullable(),
  providerReference: z.string().nullable(),
  failureReason: z.string().nullable(),
  isTest: z.boolean(),
  receiptAvailable: z.boolean(),
  createdAt: Timestamp,
  completedAt: NullableTimestamp,
});
export function toTransactionDto(t: typeof transactions.$inferSelect): z.infer<typeof TransactionDto> {
  return {
    id: t.id,
    reference: t.reference,
    type: t.type as z.infer<typeof TransactionDto>['type'],
    status: t.status as z.infer<typeof TransactionDto>['status'],
    amount: t.amount,
    fee: 0,
    currency: t.currency,
    description: t.description,
    source: t.sourceLabel,
    destination: t.destinationLabel,
    category: t.category,
    walletId: t.walletId,
    beneficiaryId: t.beneficiaryId,
    executionId: t.executionId,
    ruleId: t.ruleId,
    providerReference: t.providerReference,
    failureReason: t.failureReason,
    isTest: t.isTest,
    receiptAvailable: t.status === 'success',
    createdAt: t.createdAt,
    completedAt: t.completedAt,
  };
}

// ------------------------------------------------------------------ split executions

export const AllocationDto = z.object({
  id: z.uuid(),
  position: z.number().int(),
  ruleId: z.uuid().nullable(),
  ruleName: z.string(),
  destinationType: z.enum(['wallet', 'beneficiary']),
  destinationName: z.string(),
  method: z.enum(['fixed', 'percentage']),
  fixedAmount: Money.nullable(),
  percentageBps: z.number().int().nullable(),
  priority: z.number().int(),
  requestedAmount: Money,
  allocatedAmount: Money,
  availableBefore: Money.describe('Funds left when this rule was evaluated'),
  status: z.enum(['success', 'pending', 'failed', 'skipped']),
  skipReason: z.string().nullable(),
  skipMessage: z.string().nullable(),
  transactionId: z.uuid().nullable(),
});
export function toAllocationDto(a: typeof splitAllocations.$inferSelect): z.infer<typeof AllocationDto> {
  const s = a.ruleSnapshot;
  return {
    id: a.id,
    position: a.position,
    ruleId: a.ruleId,
    ruleName: s.name,
    destinationType: s.destinationType,
    destinationName: s.destinationName,
    method: s.method,
    fixedAmount: s.fixedAmount,
    percentageBps: s.percentageBps,
    priority: s.priority,
    requestedAmount: a.requestedAmount,
    allocatedAmount: a.allocatedAmount,
    availableBefore: a.availableBefore,
    status: a.status as z.infer<typeof AllocationDto>['status'],
    skipReason: a.skipReason,
    skipMessage: skipMessage(a.skipReason),
    transactionId: a.transactionId,
  };
}

export const ExecutionDto = z.object({
  id: z.uuid(),
  reference: z.string(),
  trigger: z.enum(['automatic', 'manual', 'admin_test']),
  payCycle: z.string(),
  salaryReceiptId: z.uuid(),
  salaryAmount: Money,
  availableAmount: Money,
  totalToWallets: Money,
  totalToBeneficiaries: Money,
  remainingAmount: Money,
  status: z.enum(['pending', 'successful', 'partially_completed', 'failed']),
  createdAt: Timestamp,
  completedAt: NullableTimestamp,
});
export function toExecutionDto(e: typeof splitExecutions.$inferSelect): z.infer<typeof ExecutionDto> {
  return {
    id: e.id,
    reference: e.reference,
    trigger: e.trigger as z.infer<typeof ExecutionDto>['trigger'],
    payCycle: e.payCycle,
    salaryReceiptId: e.salaryReceiptId,
    salaryAmount: e.salaryAmount,
    availableAmount: e.availableAmount,
    totalToWallets: e.totalToWallets,
    totalToBeneficiaries: e.totalToBeneficiaries,
    remainingAmount: e.remainingAmount,
    status: e.status as z.infer<typeof ExecutionDto>['status'],
    createdAt: e.createdAt,
    completedAt: e.completedAt,
  };
}
export const ExecutionDetailDto = ExecutionDto.extend({ allocations: z.array(AllocationDto) });

// ------------------------------------------------------------------ notifications

export const NotificationDto = z.object({
  id: z.uuid(),
  type: z.string(),
  title: z.string(),
  body: z.string(),
  data: z.record(z.string(), z.unknown()),
  read: z.boolean(),
  createdAt: Timestamp,
});
export function toNotificationDto(n: typeof notifications.$inferSelect): z.infer<typeof NotificationDto> {
  return { id: n.id, type: n.type, title: n.title, body: n.body, data: n.data, read: Boolean(n.readAt), createdAt: n.createdAt };
}
