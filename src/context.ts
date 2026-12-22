import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from './config.js';
import type { Db } from './db/client.js';
import type { BackgroundTasks } from './lib/background.js';
import { FieldCipher } from './lib/crypto.js';
import { providerUnavailable } from './lib/errors.js';
import type { EmailSender } from './providers/email.js';
import type { VerificationRouter } from './providers/kyc/router.js';
import type { PaymentProvider } from './providers/payments/types.js';

/** Everything a service needs, passed explicitly (no globals) so tests can swap any dependency. */
export interface AppContext {
  config: AppConfig;
  db: Db;
  log: FastifyBaseLogger;
  payments: PaymentProvider | null;
  verification: VerificationRouter;
  email: EmailSender;
  cipher: FieldCipher;
  background: BackgroundTasks;
  now: () => Date;
}

export function requirePayments(ctx: AppContext): PaymentProvider {
  if (!ctx.payments) throw providerUnavailable('The payment provider is not configured on this server.');
  return ctx.payments;
}
