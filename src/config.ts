import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1');

const emptyToUndefined = (v: unknown) => (v === '' ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().optional());

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),
  CORS_ORIGINS: z.string().default(''),
  LOG_LEVEL: z.string().default('info'),

  DATABASE_URL: optionalString,
  PGLITE_DIR: z.string().default('.data/pglite'),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  DATA_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'DATA_ENCRYPTION_KEY must be 32 bytes, base64'),
  HASH_PEPPER: z.string().min(16),
  CRON_SECRET: optionalString,

  HEPAID_BASE_URL: z.string().url().default('https://hepaid-be-dev-14573850302.europe-west1.run.app/v1'),
  HEPAID_SECRET_KEY: optionalString,
  HEPAID_WEBHOOK_SECRET: optionalString,

  DOJAH_BASE_URL: z.string().url().default('https://sandbox.dojah.io'),
  DOJAH_APP_ID: optionalString,
  DOJAH_SECRET_KEY: optionalString,
  KYC_ENFORCE_UNIQUE_IDENTITY: bool,

  SMTP_HOST: optionalString,
  SMTP_PORT: z.coerce.number().int().default(587),
  SMTP_SECURE: bool,
  SMTP_USER: optionalString,
  SMTP_PASSWORD: optionalString,
  EMAIL_FROM: z.string().default('PaySplit <noreply@talentnation.ai>'),

  SCHEDULER_ENABLED: bool,
  SCHEDULER_INTERVAL_SECONDS: z.coerce.number().int().min(5).default(30),

  LIMIT_VERIFIED_PER_TRANSFER: z.coerce.number().int().positive().default(500_000_000),
  LIMIT_VERIFIED_DAILY_OUTBOUND: z.coerce.number().int().positive().default(2_000_000_000),

  SENTRY_DSN: optionalString,
});

export type AppConfig = z.infer<typeof EnvSchema>;

export function loadConfig(overrides: Partial<Record<keyof AppConfig, string>> = {}): AppConfig {
  const parsed = EnvSchema.safeParse({ ...process.env, ...overrides });
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
