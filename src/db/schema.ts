import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// Money is always an integer number of minor units (kobo for NGN).
// mode 'number' is safe: we validate every amount with Number.isSafeInteger.
const money = (name: string) => bigint(name, { mode: 'number' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const id = () => uuid('id').primaryKey().defaultRandom();
const createdAt = () => ts('created_at').notNull().defaultNow();
const updatedAt = () => ts('updated_at').notNull().defaultNow();

// ---------------------------------------------------------------- identity

export const users = pgTable(
  'users',
  {
    id: id(),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    emailVerifiedAt: ts('email_verified_at'),
    country: text('country'),
    phone: text('phone'),
    timezone: text('timezone').notNull().default('Africa/Lagos'),
    currency: text('currency').notNull().default('NGN'),
    expectedSalaryDay: integer('expected_salary_day'),
    expectedSalaryAmount: money('expected_salary_amount'),
    kycStatus: text('kyc_status').notNull().default('not_started'),
    notificationPrefs: jsonb('notification_prefs').$type<Record<string, boolean>>().notNull().default({}),
    tokenVersion: integer('token_version').notNull().default(0),
    status: text('status').notNull().default('active'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('users_email_uq').on(t.email),
    check('users_salary_day_ck', sql`${t.expectedSalaryDay} is null or ${t.expectedSalaryDay} between 1 and 31`),
  ],
);

export const admins = pgTable(
  'admins',
  {
    id: id(),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    email: text('email').notNull(),
    phone: text('phone'),
    passwordHash: text('password_hash').notNull(),
    tokenVersion: integer('token_version').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('admins_email_uq').on(t.email)],
);

/** Refresh-token sessions for users and admins. Only a hash of the token is stored. */
export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    subjectType: text('subject_type').notNull(), // user | admin
    subjectId: uuid('subject_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    familyId: uuid('family_id').notNull(),
    userAgent: text('user_agent'),
    ip: text('ip'),
    expiresAt: ts('expires_at').notNull(),
    revokedAt: ts('revoked_at'),
    rotatedAt: ts('rotated_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('sessions_token_uq').on(t.tokenHash), index('sessions_subject_idx').on(t.subjectType, t.subjectId)],
);

/** One-time codes/tokens: email verification codes and password reset tokens. */
export const oneTimeTokens = pgTable(
  'one_time_tokens',
  {
    id: id(),
    purpose: text('purpose').notNull(), // email_verification | password_reset
    subjectType: text('subject_type').notNull(),
    subjectId: uuid('subject_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: ts('expires_at').notNull(),
    consumedAt: ts('consumed_at'),
    createdAt: createdAt(),
  },
  (t) => [index('ott_subject_idx').on(t.purpose, t.subjectType, t.subjectId), index('ott_hash_idx').on(t.tokenHash)],
);

export const kycVerifications = pgTable(
  'kyc_verifications',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    country: text('country').notNull(),
    provider: text('provider').notNull(),
    idType: text('id_type'), // BVN | NIN
    idNumberEnc: text('id_number_enc'),
    idNumberHash: text('id_number_hash'),
    idNumberLast4: text('id_number_last4'),
    identityStatus: text('identity_status').notNull().default('not_started'), // not_started | passed | failed
    livenessStatus: text('liveness_status').notNull().default('not_started'), // not_started | passed | failed
    status: text('status').notNull().default('not_started'),
    identityAttempts: integer('identity_attempts').notNull().default(0),
    livenessAttempts: integer('liveness_attempts').notNull().default(0),
    failureReason: text('failure_reason'),
    providerData: jsonb('provider_data').$type<Record<string, unknown>>().notNull().default({}),
    approvedAt: ts('approved_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('kyc_user_uq').on(t.userId), index('kyc_id_hash_idx').on(t.idNumberHash)],
);

// ---------------------------------------------------------------- money: ledger

/**
 * Ledger accounts. User money lives in credit-normal liability accounts
 * (salary, wallet, payout_clearing). The provider's settlement balance is a
 * debit-normal asset (provider_cash); fees PaySplit absorbs are a debit-normal expense.
 */
export const ledgerAccounts = pgTable(
  'ledger_accounts',
  {
    id: id(),
    userId: uuid('user_id').references(() => users.id),
    walletId: uuid('wallet_id'),
    kind: text('kind').notNull(), // salary | wallet | payout_clearing | provider_cash | fee_expense
    normalSide: text('normal_side').notNull(), // debit | credit
    currency: text('currency').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('ledger_user_kind_uq')
      .on(t.userId, t.kind, t.currency)
      .where(sql`${t.walletId} is null and ${t.userId} is not null`),
    uniqueIndex('ledger_wallet_uq').on(t.walletId).where(sql`${t.walletId} is not null`),
    uniqueIndex('ledger_system_uq').on(t.kind, t.currency).where(sql`${t.userId} is null`),
  ],
);

export const journalEntries = pgTable(
  'journal_entries',
  {
    id: id(),
    reference: text('reference').notNull(),
    kind: text('kind').notNull(),
    description: text('description').notNull(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('journal_reference_uq').on(t.reference)],
);

export const ledgerPostings = pgTable(
  'ledger_postings',
  {
    id: id(),
    entryId: uuid('entry_id')
      .notNull()
      .references(() => journalEntries.id),
    accountId: uuid('account_id')
      .notNull()
      .references(() => ledgerAccounts.id),
    direction: text('direction').notNull(), // debit | credit
    amount: money('amount').notNull(),
    currency: text('currency').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('postings_account_idx').on(t.accountId, t.createdAt),
    index('postings_entry_idx').on(t.entryId),
    check('postings_amount_ck', sql`${t.amount} > 0`),
    check('postings_direction_ck', sql`${t.direction} in ('debit','credit')`),
  ],
);

// ---------------------------------------------------------------- destinations

export const wallets = pgTable(
  'wallets',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    category: text('category').notNull(),
    targetAmount: money('target_amount'),
    description: text('description'),
    currency: text('currency').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [index('wallets_user_idx').on(t.userId)],
);

export const beneficiaries = pgTable(
  'beneficiaries',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    category: text('category').notNull(),
    bankCode: text('bank_code').notNull(),
    bankName: text('bank_name').notNull(),
    accountNumber: text('account_number').notNull(),
    accountName: text('account_name').notNull(),
    narration: text('narration'),
    currency: text('currency').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [index('beneficiaries_user_idx').on(t.userId)],
);

export const collectionAccounts = pgTable(
  'collection_accounts',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    provider: text('provider').notNull(),
    providerReference: text('provider_reference').notNull(),
    status: text('status').notNull(), // pending | active | failed
    accountNumber: text('account_number'),
    accountName: text('account_name'),
    bankName: text('bank_name'),
    bankCode: text('bank_code'),
    currency: text('currency').notNull(),
    failureReason: text('failure_reason'),
    attempts: integer('attempts').notNull().default(0),
    lastReconciledAt: ts('last_reconciled_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('collection_user_uq').on(t.userId), uniqueIndex('collection_ref_uq').on(t.providerReference)],
);

// ---------------------------------------------------------------- split rules & executions

export const splitRules = pgTable(
  'split_rules',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    name: text('name').notNull(),
    destinationType: text('destination_type').notNull(), // wallet | beneficiary
    walletId: uuid('wallet_id').references(() => wallets.id),
    beneficiaryId: uuid('beneficiary_id').references(() => beneficiaries.id),
    method: text('method').notNull(), // fixed | percentage
    fixedAmount: money('fixed_amount'),
    percentageBps: integer('percentage_bps'), // basis points: 1000 = 10.00%
    priority: integer('priority').notNull(),
    status: text('status').notNull().default('draft'), // draft | active | paused
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    index('rules_user_idx').on(t.userId),
    // One live rule per destination (FR-14).
    uniqueIndex('rules_wallet_uq').on(t.walletId).where(sql`${t.deletedAt} is null and ${t.walletId} is not null`),
    uniqueIndex('rules_beneficiary_uq')
      .on(t.beneficiaryId)
      .where(sql`${t.deletedAt} is null and ${t.beneficiaryId} is not null`),
    check('rules_priority_ck', sql`${t.priority} between 1 and 10`),
    check(
      'rules_destination_ck',
      sql`(${t.destinationType} = 'wallet' and ${t.walletId} is not null and ${t.beneficiaryId} is null)
       or (${t.destinationType} = 'beneficiary' and ${t.beneficiaryId} is not null and ${t.walletId} is null)`,
    ),
    check(
      'rules_method_ck',
      sql`(${t.method} = 'fixed' and ${t.fixedAmount} > 0 and ${t.percentageBps} is null)
       or (${t.method} = 'percentage' and ${t.percentageBps} between 1 and 10000 and ${t.fixedAmount} is null)`,
    ),
  ],
);

export const salaryReceipts = pgTable(
  'salary_receipts',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    collectionAccountId: uuid('collection_account_id').references(() => collectionAccounts.id),
    provider: text('provider').notNull(),
    providerReference: text('provider_reference').notNull(),
    amount: money('amount').notNull(),
    fee: money('fee').notNull().default(0),
    currency: text('currency').notNull(),
    sender: jsonb('sender').$type<Record<string, unknown> | null>(),
    isTest: boolean('is_test').notNull().default(false),
    source: text('source').notNull(), // virtual_account | admin_test_payin
    payCycle: text('pay_cycle').notNull(), // YYYY-MM in the user's timezone
    transactionId: uuid('transaction_id'),
    receivedAt: ts('received_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('salary_provider_ref_uq').on(t.provider, t.providerReference),
    index('salary_user_idx').on(t.userId, t.receivedAt),
  ],
);

export const splitExecutions = pgTable(
  'split_executions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    reference: text('reference').notNull(),
    salaryReceiptId: uuid('salary_receipt_id')
      .notNull()
      .references(() => salaryReceipts.id),
    trigger: text('trigger').notNull(), // automatic | manual | admin_test
    payCycle: text('pay_cycle').notNull(),
    salaryAmount: money('salary_amount').notNull(),
    availableAmount: money('available_amount').notNull(),
    totalToWallets: money('total_to_wallets').notNull().default(0),
    totalToBeneficiaries: money('total_to_beneficiaries').notNull().default(0),
    totalSkipped: money('total_skipped').notNull().default(0),
    remainingAmount: money('remaining_amount').notNull(),
    status: text('status').notNull(), // pending | successful | partially_completed | failed
    initiatedByAdminId: uuid('initiated_by_admin_id'),
    createdAt: createdAt(),
    completedAt: ts('completed_at'),
  },
  (t) => [
    uniqueIndex('executions_reference_uq').on(t.reference),
    // A salary payment is split at most once, whatever triggered it.
    uniqueIndex('executions_receipt_uq').on(t.salaryReceiptId),
    // At most one automatic execution per user per pay cycle.
    uniqueIndex('executions_auto_cycle_uq')
      .on(t.userId, t.payCycle)
      .where(sql`${t.trigger} = 'automatic'`),
    index('executions_user_idx').on(t.userId, t.createdAt),
  ],
);

export const splitAllocations = pgTable(
  'split_allocations',
  {
    id: id(),
    executionId: uuid('execution_id')
      .notNull()
      .references(() => splitExecutions.id),
    ruleId: uuid('rule_id').references(() => splitRules.id),
    position: integer('position').notNull(),
    ruleSnapshot: jsonb('rule_snapshot').$type<RuleSnapshot>().notNull(),
    destinationType: text('destination_type').notNull(),
    walletId: uuid('wallet_id'),
    beneficiaryId: uuid('beneficiary_id'),
    requestedAmount: money('requested_amount').notNull(),
    allocatedAmount: money('allocated_amount').notNull().default(0),
    availableBefore: money('available_before').notNull(),
    status: text('status').notNull(), // success | pending | failed | skipped
    skipReason: text('skip_reason'),
    transactionId: uuid('transaction_id'),
    transferId: uuid('transfer_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('allocations_execution_idx').on(t.executionId), index('allocations_rule_idx').on(t.ruleId)],
);

export type RuleSnapshot = {
  name: string;
  destinationType: 'wallet' | 'beneficiary';
  destinationName: string;
  destinationCategory: string;
  method: 'fixed' | 'percentage';
  fixedAmount: number | null;
  percentageBps: number | null;
  priority: number;
};

export const transfers = pgTable(
  'transfers',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    beneficiaryId: uuid('beneficiary_id').references(() => beneficiaries.id),
    allocationId: uuid('allocation_id'),
    reference: text('reference').notNull(), // also the provider idempotency key
    provider: text('provider').notNull(),
    amount: money('amount').notNull(),
    fee: money('fee').notNull().default(0),
    currency: text('currency').notNull(),
    recipient: jsonb('recipient').$type<{ bankCode: string; bankName: string; accountNumber: string; accountName: string }>().notNull(),
    narration: text('narration').notNull(),
    // queued -> submitting -> pending -> success | failed ; success -> reversed ; submitting -> unknown -> (reconcile)
    status: text('status').notNull(),
    providerStatus: text('provider_status'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at'),
    lastAttemptAt: ts('last_attempt_at'),
    failureReason: text('failure_reason'),
    transactionId: uuid('transaction_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    completedAt: ts('completed_at'),
  },
  (t) => [
    uniqueIndex('transfers_reference_uq').on(t.reference),
    index('transfers_status_idx').on(t.status, t.nextAttemptAt),
    index('transfers_user_idx').on(t.userId),
  ],
);

/** User-facing financial transaction records (FR-22). Balances come from the ledger, not from here. */
export const transactions = pgTable(
  'transactions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    reference: text('reference').notNull(),
    type: text('type').notNull(), // salary_credit | wallet_allocation | beneficiary_transfer | wallet_to_salary | reversal
    status: text('status').notNull(), // pending | retrying | success | failed | reversed
    amount: money('amount').notNull(),
    fee: money('fee').notNull().default(0),
    currency: text('currency').notNull(),
    description: text('description').notNull(),
    sourceLabel: text('source_label').notNull(),
    destinationLabel: text('destination_label').notNull(),
    category: text('category'),
    walletId: uuid('wallet_id'),
    beneficiaryId: uuid('beneficiary_id'),
    salaryReceiptId: uuid('salary_receipt_id'),
    executionId: uuid('execution_id'),
    ruleId: uuid('rule_id'),
    transferId: uuid('transfer_id'),
    relatedTransactionId: uuid('related_transaction_id'),
    providerReference: text('provider_reference'),
    failureReason: text('failure_reason'),
    isTest: boolean('is_test').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    completedAt: ts('completed_at'),
  },
  (t) => [
    uniqueIndex('transactions_reference_uq').on(t.reference),
    index('transactions_user_idx').on(t.userId, t.createdAt),
    index('transactions_wallet_idx').on(t.walletId),
    index('transactions_beneficiary_idx').on(t.beneficiaryId),
  ],
);

// ---------------------------------------------------------------- integration & infra

export const webhookEvents = pgTable(
  'webhook_events',
  {
    id: id(),
    provider: text('provider').notNull(),
    eventId: text('event_id').notNull(),
    eventType: text('event_type').notNull(),
    payload: jsonb('payload').notNull(),
    receivedAt: ts('received_at').notNull().defaultNow(),
    processedAt: ts('processed_at'),
    error: text('error'),
  },
  (t) => [uniqueIndex('webhook_provider_event_uq').on(t.provider, t.eventId)],
);

/** Client-supplied Idempotency-Key replay store for money-moving user endpoints. */
export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: id(),
    scope: text('scope').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('idem_scope_key_uq').on(t.scope, t.key)],
);

export const adminPayins = pgTable(
  'admin_payins',
  {
    id: id(),
    reference: text('reference').notNull(),
    adminId: uuid('admin_id')
      .notNull()
      .references(() => admins.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    amount: money('amount').notNull(),
    currency: text('currency').notNull(),
    status: text('status').notNull(), // initiated | confirmed | failed
    checkoutUrl: text('checkout_url'),
    providerStatus: text('provider_status'),
    salaryReceiptId: uuid('salary_receipt_id'),
    failureReason: text('failure_reason'),
    createdAt: createdAt(),
    confirmedAt: ts('confirmed_at'),
  },
  (t) => [uniqueIndex('admin_payins_reference_uq').on(t.reference), index('admin_payins_user_idx').on(t.userId)],
);

export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    type: text('type').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
    dedupeKey: text('dedupe_key'),
    readAt: ts('read_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('notifications_user_idx').on(t.userId, t.createdAt),
    uniqueIndex('notifications_dedupe_uq').on(t.dedupeKey).where(sql`${t.dedupeKey} is not null`),
  ],
);

export const emailOutbox = pgTable(
  'email_outbox',
  {
    id: id(),
    dedupeKey: text('dedupe_key').notNull(),
    toAddress: text('to_address').notNull(),
    subject: text('subject').notNull(),
    textBody: text('text_body').notNull(),
    htmlBody: text('html_body'),
    status: text('status').notNull().default('pending'), // pending | sent | failed
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at').notNull().defaultNow(),
    lastError: text('last_error'),
    createdAt: createdAt(),
    sentAt: ts('sent_at'),
  },
  (t) => [uniqueIndex('email_dedupe_uq').on(t.dedupeKey), index('email_status_idx').on(t.status, t.nextAttemptAt)],
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: id(),
    actorType: text('actor_type').notNull(), // user | admin | system | provider
    actorId: text('actor_id'),
    action: text('action').notNull(),
    targetType: text('target_type'),
    targetId: text('target_id'),
    ip: text('ip'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index('audit_actor_idx').on(t.actorType, t.actorId, t.createdAt), index('audit_target_idx').on(t.targetType, t.targetId)],
);

/** Idempotency for periodic jobs (e.g. one reminder email per user per day). */
export const jobRuns = pgTable(
  'job_runs',
  {
    id: id(),
    job: text('job').notNull(),
    runKey: text('run_key').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('job_runs_uq').on(t.job, t.runKey)],
);

export const reconciliationIssues = pgTable(
  'reconciliation_issues',
  {
    id: id(),
    kind: text('kind').notNull(),
    subjectType: text('subject_type').notNull(),
    subjectId: text('subject_id').notNull(),
    details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
    resolvedAt: ts('resolved_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('recon_issue_uq').on(t.kind, t.subjectType, t.subjectId).where(sql`${t.resolvedAt} is null`)],
);
