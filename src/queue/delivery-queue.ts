import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

export type DeliveryJob = { deliveryId: string; attempt: number };

export interface DeliveryScheduler {
  /**
   * Enqueues one attempt. Job ids are deterministic, so scheduling the same attempt twice is a no-op.
   * With replaceFinished, a job for the same attempt that already completed or failed is removed first,
   * because BullMQ silently ignores an add whose id still exists. The processor's checks make
   * re-running a finished attempt safe.
   */
  schedule(
    deliveryId: string,
    attempt: number,
    delayMs: number,
    options?: { replaceFinished?: boolean },
  ): Promise<void>;
}

export function deliveryJobId(deliveryId: string, attempt: number): string {
  return `${deliveryId}_${attempt}`;
}

export function createDeliveryQueue(name: string, redisUrl: string): Queue<DeliveryJob> {
  // Producers fail fast when Redis is unavailable instead of buffering commands forever;
  // anything not enqueued is picked up later by the reconciler from PostgreSQL.
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
  return new Queue<DeliveryJob>(name, {
    connection,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: { age: 3_600, count: 10_000 },
      removeOnFail: { age: 7 * 24 * 3_600 },
    },
  });
}

export function queueScheduler(queue: Queue<DeliveryJob>, timeoutMs = 2_000): DeliveryScheduler {
  return {
    async schedule(deliveryId, attempt, delayMs, options) {
      const jobId = deliveryJobId(deliveryId, attempt);
      const enqueue = async () => {
        if (options?.replaceFinished) {
          const existing = await queue.getJob(jobId);
          if (existing && ((await existing.isFailed()) || (await existing.isCompleted()))) await existing.remove();
        }
        await queue.add('deliver', { deliveryId, attempt }, { jobId, delay: Math.max(0, delayMs) });
      };
      const add = enqueue();
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('enqueue timed out')), timeoutMs);
      });
      try {
        await Promise.race([add, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
