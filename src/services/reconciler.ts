import type { Db } from '../lib/db.js';

type Log = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
import type { DeliveryScheduler } from '../queue/delivery-queue.js';

/**
 * Re-enqueues deliveries whose job never reached Redis (enqueue failure, Redis outage, crash
 * between commit and enqueue). Job ids are deterministic per attempt, so re-enqueueing a job that
 * still exists is a no-op, and the processor's claim step rejects anything already in flight.
 */
export async function reconcileOnce(
  deps: { db: Db; scheduler: DeliveryScheduler; logger: Log },
  graceMs: number,
  batchSize = 500,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - graceMs);
  const overdue = await deps.db.delivery.findMany({
    where: {
      status: { in: ['PENDING', 'RETRYING'] },
      nextAttemptAt: { lt: cutoff },
      OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
    },
    orderBy: { nextAttemptAt: 'asc' },
    take: batchSize,
    select: { id: true, attemptCount: true },
  });

  let scheduled = 0;
  for (const delivery of overdue) {
    try {
      await deps.scheduler.schedule(delivery.id, delivery.attemptCount + 1, 0, { replaceFinished: true });
      scheduled += 1;
    } catch (error) {
      deps.logger.warn({ err: error, deliveryId: delivery.id }, 'reconciler could not enqueue');
      break;
    }
  }
  if (overdue.length > 0) deps.logger.info({ found: overdue.length, scheduled }, 'reconciled overdue deliveries');
  return scheduled;
}
