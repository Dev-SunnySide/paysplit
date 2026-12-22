import { loadConfig } from './config.js';
import { openDatabase, runMigrations } from './db/client.js';
import { SmtpEmailSender, type EmailSender } from './providers/email.js';
import { DojahProvider } from './providers/kyc/dojah.js';
import { VerificationRouter } from './providers/kyc/router.js';
import type { VerificationProvider } from './providers/kyc/types.js';
import { HePaidProvider } from './providers/payments/hepaid.js';
import { buildApp } from './server.js';
import { startScheduler } from './services/scheduler.js';

async function main() {
  const config = loadConfig();
  const handle = await openDatabase({ databaseUrl: config.DATABASE_URL, pgliteDir: config.PGLITE_DIR });
  await runMigrations(handle);

  const payments = config.HEPAID_SECRET_KEY
    ? new HePaidProvider({ baseUrl: config.HEPAID_BASE_URL, secretKey: config.HEPAID_SECRET_KEY, webhookSecret: config.HEPAID_WEBHOOK_SECRET })
    : null;

  const kycAdapters: VerificationProvider[] = [];
  if (config.DOJAH_APP_ID && config.DOJAH_SECRET_KEY) {
    kycAdapters.push(new DojahProvider({ baseUrl: config.DOJAH_BASE_URL, appId: config.DOJAH_APP_ID, secretKey: config.DOJAH_SECRET_KEY }));
  }

  let email: EmailSender | undefined;
  if (config.SMTP_HOST) {
    email = new SmtpEmailSender(
      { host: config.SMTP_HOST, port: config.SMTP_PORT, secure: config.SMTP_SECURE, user: config.SMTP_USER, password: config.SMTP_PASSWORD },
      config.EMAIL_FROM,
    );
  }

  const { app, ctx } = await buildApp({ config, db: handle.db, payments, verification: new VerificationRouter(kycAdapters), email });

  app.log.info(
    {
      driver: handle.driver,
      payments: payments ? payments.name : 'not configured',
      webhookSecret: Boolean(config.HEPAID_WEBHOOK_SECRET),
      kyc: kycAdapters.map((a) => a.name),
      email: ctx.email.name,
      scheduler: config.SCHEDULER_ENABLED,
    },
    'PaySplit starting',
  );

  const stopScheduler = config.SCHEDULER_ENABLED ? startScheduler(ctx, handle.driver) : () => {};

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    stopScheduler();
    try {
      await app.close();
      await ctx.background.drain();
      await handle.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: '0.0.0.0', port: config.PORT });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
