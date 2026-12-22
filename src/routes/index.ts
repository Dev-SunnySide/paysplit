import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { ErrorResponse } from '../http/schemas.js';
import { sha256, safeEqualHex } from '../lib/crypto.js';
import { badRequest, notFound, unauthorized } from '../lib/errors.js';
import { handlePaymentWebhook } from '../services/payment-events.js';
import { runSchedulerTick } from '../services/scheduler.js';
import { adminRoutes } from './admin.js';
import { authRoutes } from './auth.js';
import { beneficiaryRoutes } from './beneficiaries.js';
import { kycRoutes } from './kyc.js';
import { meRoutes } from './me.js';
import { splitRuleRoutes } from './split-rules.js';
import { splitRoutes } from './splits.js';
import { transactionRoutes } from './transactions.js';
import { walletRoutes } from './wallets.js';

export async function registerRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  await app.register(systemRoutes(ctx));
  await app.register(
    async (v1) => {
      await v1.register(webhookRoutes(ctx));
      await authRoutes(v1, ctx);
      await meRoutes(v1, ctx);
      await kycRoutes(v1, ctx);
      await walletRoutes(v1, ctx);
      await beneficiaryRoutes(v1, ctx);
      await splitRuleRoutes(v1, ctx);
      await splitRoutes(v1, ctx);
      await transactionRoutes(v1, ctx);
      await adminRoutes(v1, ctx);
      payinCallbackRoute(v1);
    },
    { prefix: '/v1' },
  );
}

/**
 * Provider webhooks. Signatures are computed over the exact bytes sent, so this plugin (and only
 * this plugin) parses JSON bodies as a raw Buffer. Encapsulation keeps every other route on the
 * normal JSON parser.
 */
function webhookRoutes(ctx: AppContext) {
  return async (app: FastifyInstance) => {
    app.removeContentTypeParser('application/json');
    app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));
    const r = app.withTypeProvider<ZodTypeProvider>();
    r.post(
      '/webhooks/hepaid',
      {
        config: { rateLimit: false },
        schema: {
          tags: ['Webhooks'],
          summary: 'HePaid webhook receiver',
          description:
            'Receives `virtual_account.credited`, `payment.*` and `transfer.*` events. The `HePaid-Signature` header ' +
            '(`t=<unix>,v1=<hex HMAC-SHA256 of "{t}.{rawBody}">`) is verified with the webhook secret; unsigned, stale or ' +
            'tampered requests get 401. Duplicate deliveries are acknowledged and ignored. A processing error returns 500 so HePaid redelivers.',
          response: { 200: z.object({ received: z.literal(true), status: z.string() }), 401: ErrorResponse, 400: ErrorResponse },
        },
      },
      async (req) => {
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw badRequest('invalid_body', 'Expected a JSON body');
        const res = await handlePaymentWebhook(ctx, req.body, req.headers);
        req.log.info({ eventId: res.eventId, status: res.status }, 'webhook handled');
        return { received: true as const, status: res.status };
      },
    );
  };
}

function payinCallbackRoute(app: FastifyInstance) {
  app.withTypeProvider<ZodTypeProvider>().get(
    '/payins/callback',
    {
      schema: {
        tags: ['Webhooks'],
        summary: 'Checkout return page for admin test pay-ins',
        description: 'Where the HePaid checkout sends the browser after payment. The pay-in is confirmed by webhook or by POST /v1/admin/payins/{id}/verify, never by this redirect.',
        querystring: z.object({}).catchall(z.string()),
        response: { 200: z.object({ message: z.string() }) },
      },
    },
    async () => ({ message: 'Payment submitted. PaySplit confirms it with HePaid before crediting the salary account; you can close this page.' }),
  );
}

function systemRoutes(ctx: AppContext) {
  return async (app: FastifyInstance) => {
    const r = app.withTypeProvider<ZodTypeProvider>();
    r.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'));

    r.get(
      '/health',
      {
        config: { rateLimit: false },
        schema: { tags: ['System'], summary: 'Liveness probe', response: { 200: z.object({ status: z.literal('ok'), time: z.string() }) } },
      },
      async () => ({ status: 'ok' as const, time: ctx.now().toISOString() }),
    );

    r.get(
      '/ready',
      {
        config: { rateLimit: false },
        schema: {
          tags: ['System'],
          summary: 'Readiness probe (database and provider configuration)',
          response: {
            200: z.object({ status: z.literal('ready'), database: z.literal('ok'), payments: z.boolean(), verification: z.array(z.string()), email: z.string() }),
            503: ErrorResponse,
          },
        },
      },
      async (_req, reply) => {
        try {
          await ctx.db.execute(sql`select 1`);
        } catch {
          return reply.status(503).send({ error: { code: 'database_unavailable', message: 'Database is not reachable' } });
        }
        return {
          status: 'ready' as const,
          database: 'ok' as const,
          payments: Boolean(ctx.payments),
          verification: ctx.verification.supportedCountries(),
          email: ctx.email.name,
        };
      },
    );

    r.post(
      '/internal/cron/tick',
      {
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
        schema: {
          tags: ['System'],
          summary: 'Run one scheduler tick (for an external cron on hosts that sleep)',
          description: 'Requires the `X-Cron-Secret` header to equal CRON_SECRET. Every job in the tick is idempotent.',
          headers: z.object({ 'x-cron-secret': z.string().optional() }),
          response: { 200: z.object({ ok: z.literal(true), jobs: z.record(z.string(), z.number()) }), 401: ErrorResponse, 404: ErrorResponse },
        },
      },
      async (req) => {
        const expected = ctx.config.CRON_SECRET;
        if (!expected) throw notFound('Route');
        const given = req.headers['x-cron-secret'];
        // Compare digests so the comparison is constant-time regardless of input length.
        if (typeof given !== 'string' || !safeEqualHex(sha256(given), sha256(expected))) throw unauthorized('Invalid cron secret', 'invalid_cron_secret');
        return { ok: true as const, jobs: await runSchedulerTick(ctx) };
      },
    );
  };
}
