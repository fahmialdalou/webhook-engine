import { loadEnv } from './config/env.js';
import { buildApp } from './api/app.js';
import { createDb } from './lib/db.js';
import { createLogger } from './lib/logger.js';
import { createRedis } from './lib/redis.js';
import { registerShutdown } from './lib/shutdown.js';
import { createApiMetrics } from './metrics.js';
import { createDeliveryQueue, queueScheduler } from './queue/delivery-queue.js';
import { Redis } from 'ioredis';
import { createSecretBox } from './lib/secret-box.js';

const env = loadEnv();
const logger = createLogger(env, 'api');
const db = createDb(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL);
const rateLimitRedis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 1,
  connectTimeout: 1_000,
  enableOfflineQueue: false,
});
const queue = createDeliveryQueue(env.QUEUE_NAME, env.REDIS_URL);
const metrics = createApiMetrics(() => queue.getJobCounts('waiting', 'active', 'delayed', 'failed'));

redis.on('error', (error) => logger.warn({ err: error }, 'redis connection error'));
rateLimitRedis.on('error', () => undefined);

const app = await buildApp({
  env,
  db,
  secrets: createSecretBox(env.SECRETS_ENCRYPTION_KEYS),
  scheduler: queueScheduler(queue),
  metrics,
  rateLimitRedis,
  pingRedis: async () => {
    await redis.ping();
  },
});

registerShutdown(logger, env.SHUTDOWN_TIMEOUT_MS, [
  { name: 'http', run: () => app.close() },
  { name: 'queue', run: () => queue.close() },
  { name: 'redis', run: () => Promise.all([redis.quit(), rateLimitRedis.quit()]) },
  { name: 'database', run: () => db.$disconnect() },
]);

await app.listen({ host: env.HOST, port: env.PORT });
