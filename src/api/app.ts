import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { Redis } from 'ioredis';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { Env } from '../config/env.js';
import type { Db } from '../lib/db.js';
import { AppError } from '../lib/errors.js';
import { loggerOptions } from '../lib/logger.js';
import type { ApiMetrics } from '../metrics.js';
import type { DeliveryScheduler } from '../queue/delivery-queue.js';
import { adminAuth } from './auth.js';
import { adminRoutes } from './routes/admin.js';
import { healthRoutes } from './routes/health.js';
import { ingestRoutes } from './routes/ingest.js';
import type { SecretBox } from '../lib/secret-box.js';

export type AppDeps = {
  env: Env;
  db: Db;
  secrets: SecretBox;
  scheduler: DeliveryScheduler;
  metrics: ApiMetrics;
  rateLimitRedis?: Redis;
  pingRedis: () => Promise<void>;
};

export type App = FastifyInstance;

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: loggerOptions(deps.env),
    genReqId: (request) => {
      const header = request.headers['x-request-id'];
      return typeof header === 'string' && /^[\w-]{1,64}$/.test(header) ? header : crypto.randomUUID();
    },
    trustProxy: true,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({ error: { code: error.code, message: error.message } });
    }
    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.status(400).send({
        error: { code: 'validation_failed', message: 'Request validation failed', details: error.validation },
      });
    }
    const statusCode = typeof error === 'object' && error && 'statusCode' in error ? Number(error.statusCode) : 500;
    if (statusCode >= 400 && statusCode < 500) {
      const message = error instanceof Error ? error.message : 'Bad request';
      const code = statusCode === 429 ? 'rate_limited' : 'bad_request';
      return reply.status(statusCode).send({ error: { code, message } });
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'internal_error', message: 'Internal server error' } });
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.status(404).send({ error: { code: 'not_found', message: 'Route not found' } }),
  );

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'webhook-engine',
        version: '0.1.0',
        description: 'Webhook ingestion and delivery API.',
      },
      components: {
        securitySchemes: { adminKey: { type: 'http', scheme: 'bearer' } },
      },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  await app.register(rateLimit, {
    global: false,
    ...(deps.rateLimitRedis && { redis: deps.rateLimitRedis }),
    // If Redis is unavailable, accept traffic rather than reject everything: ingestion durability
    // depends on PostgreSQL, and losing rate limiting briefly is the lesser failure.
    skipOnError: true,
    nameSpace: 'webhook-engine-rl:',
  });

  await app.register(healthRoutes, { deps });
  await app.register(ingestRoutes, { deps, prefix: '/v1' });
  await app.register(
    async (admin) => {
      admin.addHook('onRequest', adminAuth(deps.env.ADMIN_API_KEY));
      await admin.register(adminRoutes, { deps });
    },
    { prefix: '/v1' },
  );

  return app;
}
