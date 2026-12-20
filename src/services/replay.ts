import type { Db } from '../lib/db.js';
import { conflict, notFound } from '../lib/errors.js';
import type { DeliveryScheduler } from '../queue/delivery-queue.js';

type Deps = { db: Db; scheduler: DeliveryScheduler };

export async function replayDelivery(deps: Deps, deliveryId: string): Promise<{ attempt: number }> {
  const delivery = await deps.db.delivery.findUnique({ where: { id: deliveryId } });
  if (!delivery) throw notFound('Delivery');
  if (delivery.status !== 'DEAD' && delivery.status !== 'SUCCEEDED') {
    throw conflict(`Delivery is ${delivery.status.toLowerCase()} and cannot be replayed until it finishes`);
  }

  const reset = await deps.db.delivery.updateMany({
    where: { id: deliveryId, attemptCount: delivery.attemptCount, status: delivery.status },
    data: {
      status: 'PENDING',
      attemptsBeforeReplay: delivery.attemptCount,
      replayCount: { increment: 1 },
      nextAttemptAt: new Date(),
      completedAt: null,
      lastError: null,
    },
  });
  if (reset.count === 0) throw conflict('Delivery changed concurrently; retry the request');

  const attempt = delivery.attemptCount + 1;
  await deps.scheduler.schedule(deliveryId, attempt, 0);
  return { attempt };
}

export async function replayDeadLetters(
  deps: Deps,
  filter: { endpointId?: string | undefined; eventId?: string | undefined; limit: number },
): Promise<{ replayed: string[]; skipped: string[] }> {
  const dead = await deps.db.delivery.findMany({
    where: {
      status: 'DEAD',
      ...(filter.endpointId && { endpointId: filter.endpointId }),
      ...(filter.eventId && { eventId: filter.eventId }),
    },
    orderBy: { createdAt: 'asc' },
    take: filter.limit,
    select: { id: true },
  });

  const replayed: string[] = [];
  const skipped: string[] = [];
  for (const { id } of dead) {
    try {
      await replayDelivery(deps, id);
      replayed.push(id);
    } catch {
      skipped.push(id);
    }
  }
  return { replayed, skipped };
}
