import { z } from 'zod';

/** Shared request/response schemas. These are the single source for validation AND the OpenAPI document. */

export const Uuid = z.uuid();
export const IdParams = z.object({ id: z.uuid() });

export const Money = z
  .number()
  .int()
  .nonnegative()
  .describe('Integer amount in minor units (kobo for NGN). 100 = ₦1.00');
export const PositiveMoney = z
  .number()
  .int()
  .positive()
  .max(10_000_000_000)
  .describe('Integer amount in minor units (kobo for NGN), > 0');
export const Currency = z.string().length(3).describe('ISO 4217 currency code');
export const Timestamp = z.date().describe('ISO 8601 timestamp');
export const NullableTimestamp = z.date().nullable();

export const ErrorResponse = z
  .object({
    error: z.object({
      code: z.string().describe('Stable machine-readable error code'),
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  })
  .describe('Error envelope used by every non-2xx response');

export const PageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export function paged<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), page: z.number().int(), pageSize: z.number().int(), total: z.number().int() });
}

export const Ok = z.object({ ok: z.literal(true) });

export const IdempotencyHeader = z.object({
  'idempotency-key': z
    .string()
    .min(8)
    .max(200)
    .describe('Unique client-generated key (e.g. a UUID). Replaying the same key returns the original result and never moves money twice.'),
});

export const commonErrors = {
  400: ErrorResponse,
  401: ErrorResponse,
  403: ErrorResponse,
  404: ErrorResponse,
  409: ErrorResponse,
  422: ErrorResponse,
  429: ErrorResponse,
  503: ErrorResponse,
};

export const WALLET_CATEGORIES = ['savings', 'emergency', 'rent', 'bills', 'education', 'travel', 'investment', 'other'] as const;
export const BENEFICIARY_CATEGORIES = ['family', 'personal', 'rent', 'utilities', 'education', 'bills', 'other'] as const;
export const KYC_STATUSES = [
  'not_started',
  'in_progress',
  'pending_review',
  'action_required',
  'approved',
  'rejected',
  'reverification_required',
] as const;
