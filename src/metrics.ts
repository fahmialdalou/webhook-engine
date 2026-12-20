import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

export function createApiMetrics(getQueueCounts: () => Promise<Record<string, number>>) {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const ingested = new Counter({
    name: 'webhook_events_ingested_total',
    help: 'Inbound events by result',
    labelNames: ['result'] as const,
    registers: [registry],
  });
  new Gauge({
    name: 'webhook_queue_jobs',
    help: 'Delivery queue jobs by state',
    labelNames: ['state'] as const,
    registers: [registry],
    async collect() {
      try {
        const counts = await getQueueCounts();
        for (const [state, value] of Object.entries(counts)) this.set({ state }, value);
      } catch {
        // Queue counts are best effort; Redis being down must not break the metrics endpoint.
      }
    },
  });
  return { registry, ingested };
}

export type ApiMetrics = ReturnType<typeof createApiMetrics>;

export function createWorkerMetrics() {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const attempts = new Counter({
    name: 'webhook_delivery_attempts_total',
    help: 'Delivery attempts by decision',
    labelNames: ['decision'] as const,
    registers: [registry],
  });
  const duration = new Histogram({
    name: 'webhook_delivery_duration_seconds',
    help: 'Outbound request duration',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry],
  });
  return { registry, attempts, duration };
}

export type WorkerMetrics = ReturnType<typeof createWorkerMetrics>;
