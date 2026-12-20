import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Worker } from 'bullmq';
import { loadEnv } from './config/env.js';
import { createHttpClient } from './delivery/http-client.js';
import { processDelivery } from './delivery/processor.js';
import { createDb } from './lib/db.js';
import { createLogger } from './lib/logger.js';
import { createRedis } from './lib/redis.js';
import { createSecretBox } from './lib/secret-box.js';
import { registerShutdown } from './lib/shutdown.js';
import { createWorkerMetrics } from './metrics.js';
import { createDeliveryQueue, queueScheduler, type DeliveryJob } from './queue/delivery-queue.js';
import { reconcileOnce } from './services/reconciler.js';

const env = loadEnv();
const logger = createLogger(env, 'worker');
const db = createDb(env.DATABASE_URL);
const queue = createDeliveryQueue(env.QUEUE_NAME, env.REDIS_URL);
const scheduler = queueScheduler(queue);
const metrics = createWorkerMetrics();
const secrets = createSecretBox(env.SECRETS_ENCRYPTION_KEYS);
const http = createHttpClient({
  allowHttp: env.OUTBOUND_ALLOW_HTTP,
  allowedPrivateHosts: env.OUTBOUND_ALLOWED_PRIVATE_HOSTS,
});

const worker = new Worker<DeliveryJob>(
  env.QUEUE_NAME,
  async (job) => {
    const outcome = await processDelivery({ db, secrets, http, scheduler, logger, metrics }, job.data);
    // Another worker (or a stalled earlier run) holds the lease. Failing the job makes BullMQ retry
    // it with backoff until the lease is released or expires, instead of completing it unprocessed.
    if (outcome.result === 'locked') throw new Error('attempt is leased by another worker');
    return outcome;
  },
  { connection: createRedis(env.REDIS_URL), concurrency: env.WORKER_CONCURRENCY },
);

worker.on('failed', (job, error) =>
  logger.error({ err: error, jobId: job?.id, attemptsMade: job?.attemptsMade }, 'job failed'),
);
worker.on('error', (error) => logger.error({ err: error }, 'worker error'));

let reconciling: Promise<void> | undefined;
const reconcileTimer = setInterval(() => {
  if (reconciling) return;
  reconciling = reconcileOnce({ db, scheduler, logger }, env.RECONCILE_GRACE_MS)
    .then(() => undefined)
    .catch((error: unknown) => logger.error({ err: error }, 'reconcile failed'))
    .finally(() => {
      reconciling = undefined;
    });
}, env.RECONCILE_INTERVAL_MS);

const serveMetrics = async (request: IncomingMessage, response: ServerResponse) => {
  if (request.url === '/metrics') {
    response.setHeader('content-type', metrics.registry.contentType);
    response.end(await metrics.registry.metrics());
    return;
  }
  if (request.url === '/health/live') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ status: worker.isRunning() ? 'ok' : 'stopped' }));
    return;
  }
  response.statusCode = 404;
  response.end();
};
const metricsServer = createServer((request, response) => void serveMetrics(request, response));
metricsServer.listen(env.WORKER_METRICS_PORT, env.HOST);

registerShutdown(logger, env.SHUTDOWN_TIMEOUT_MS, [
  {
    name: 'reconciler',
    run: async () => {
      clearInterval(reconcileTimer);
      await reconciling;
    },
  },
  // Worker.close() waits for in-flight deliveries to finish before resolving.
  { name: 'worker', run: () => worker.close() },
  { name: 'queue', run: () => queue.close() },
  { name: 'http-client', run: () => http.close() },
  { name: 'metrics', run: () => new Promise((resolve) => metricsServer.close(resolve)) },
  { name: 'database', run: () => db.$disconnect() },
]);

logger.info({ concurrency: env.WORKER_CONCURRENCY, queue: env.QUEUE_NAME }, 'worker started');
