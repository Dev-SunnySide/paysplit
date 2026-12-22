import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { AppConfig } from './config.js';
import type { AppContext } from './context.js';
import type { Db } from './db/client.js';
import { BackgroundTasks } from './lib/background.js';
import { FieldCipher } from './lib/crypto.js';
import { AppError } from './lib/errors.js';
import type { EmailSender } from './providers/email.js';
import { LogEmailSender } from './providers/email.js';
import { VerificationRouter } from './providers/kyc/router.js';
import type { PaymentProvider } from './providers/payments/types.js';
import { ProviderError } from './providers/provider-error.js';
import { registerRoutes } from './routes/index.js';

export type AppDeps = {
  config: AppConfig;
  db: Db;
  payments: PaymentProvider | null;
  verification: VerificationRouter;
  email?: EmailSender;
  now?: () => Date;
  logger?: boolean;
};

export type App = FastifyInstance & { withTypeProvider: () => FastifyInstance };

export async function buildApp(deps: AppDeps): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  const app = Fastify({
    logger:
      deps.logger === false
        ? false
        : {
            level: deps.config.LOG_LEVEL,
            // Never log credentials, tokens or identity data.
            redact: {
              paths: [
                'req.headers.authorization',
                'req.headers.cookie',
                'req.headers["hepaid-signature"]',
                '*.password',
                '*.newPassword',
                '*.currentPassword',
                '*.refreshToken',
                '*.idNumber',
                '*.selfieImage',
              ],
              censor: '[redacted]',
            },
          },
    trustProxy: true,
    bodyLimit: 1024 * 1024,
    genReqId: () => crypto.randomUUID(),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const ctx: AppContext = {
    config: deps.config,
    db: deps.db,
    log: app.log,
    payments: deps.payments,
    verification: deps.verification,
    email: deps.email ?? new LogEmailSender(app.log),
    cipher: new FieldCipher(deps.config.DATA_ENCRYPTION_KEY),
    background: new BackgroundTasks(app.log),
    now: deps.now ?? (() => new Date()),
  };

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, {
    origin: deps.config.CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
    credentials: false,
  });
  await app.register(rateLimit, {
    global: true,
    max: 300,
    timeWindow: '1 minute',
    errorResponseBuilder: (_req, context) => ({
      statusCode: 429,
      error: { code: 'rate_limited', message: `Too many requests. Retry in ${Math.ceil(context.ttl / 1000)}s.` },
    }),
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'PaySplit API',
        version: '1.0.0',
        description: [
          'PaySplit routes a confirmed salary into Wallets and Beneficiaries using rules the user defines.',
          '',
          '**Conventions**',
          '- All amounts are integers in minor units (kobo for NGN). `60000000` = ₦600,000.00.',
          '- Percentages are basis points: `1000` = 10.00%.',
          '- Errors always use `{ "error": { "code", "message", "details?" } }`.',
          '- Authenticate with `Authorization: Bearer <accessToken>` (15 min). Renew with `POST /v1/auth/refresh`.',
          '- Money-moving POSTs require an `Idempotency-Key` header.',
        ].join('\n'),
      },
      servers: [{ url: deps.config.PUBLIC_BASE_URL }],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Customer access token' },
          adminBearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Admin access token' },
        },
      },
      tags: [
        { name: 'Auth', description: 'Registration, email verification, sessions, password reset' },
        { name: 'Profile', description: 'Profile, salary date, preferences, limits, data export' },
        { name: 'KYC', description: 'Identity verification (BVN/NIN) and liveness' },
        { name: 'Salary account', description: 'Dedicated collection account that receives salary' },
        { name: 'Banks', description: 'Bank list and account name lookup' },
        { name: 'Wallets', description: 'Internal purpose-based wallets' },
        { name: 'Beneficiaries', description: 'External payout recipients' },
        { name: 'Split rules', description: 'Allocation instructions' },
        { name: 'Splits', description: 'Split executions and Run Now' },
        { name: 'Transactions', description: 'History, receipts and statements' },
        { name: 'Dashboard', description: 'Overview' },
        { name: 'Notifications', description: 'In-app notifications' },
        { name: 'Admin', description: 'Admin dashboard API (separate credentials)' },
        { name: 'Webhooks', description: 'Provider callbacks' },
        { name: 'System', description: 'Health and scheduler' },
      ],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(400).send({
        error: {
          code: 'validation_failed',
          message: 'Request validation failed',
          details: {
            issues: err.validation.map((v) => ({ path: v.instancePath || (v.params as { issue?: { path?: PropertyKey[] } } | undefined)?.issue?.path?.map(String).join('.'), message: v.message })),
          },
        },
      });
    }
    if (err instanceof ProviderError) {
      req.log.warn({ provider: err.provider, kind: err.kind, code: err.code }, 'provider error');
      if (err.kind === 'transient') {
        return reply.status(503).send({ error: { code: 'provider_unavailable', message: 'A provider is temporarily unavailable. Please try again shortly.' } });
      }
      return reply.status(422).send({ error: { code: 'provider_rejected', message: err.message, details: { providerCode: err.code } } });
    }
    if (err.statusCode === 429) {
      return reply.status(429).send({ error: { code: 'rate_limited', message: err.message } });
    }
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: { code: err.code?.toLowerCase() ?? 'bad_request', message: err.message } });
    }
    if (isResponseSerializationError(err)) req.log.error({ err, issues: err.cause.issues }, 'response serialization failed');
    else req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'internal_error', message: 'Something went wrong. It has been logged.' } });
  });

  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send({ error: { code: 'route_not_found', message: `No route for ${req.method} ${req.url.split('?')[0]}` } }),
  );

  await registerRoutes(app, ctx);
  return { app, ctx };
}
