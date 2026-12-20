import type { Db } from '../lib/db.js';

type Log = { info: (obj: object, msg: string) => void; warn: (obj: object, msg: string) => void };
import { isUniqueViolation } from '../lib/db.js';
import type { DeliveryScheduler } from '../queue/delivery-queue.js';
import type { Prisma } from '../generated/prisma/client.js';

export type IngestInput = {
  sourceId: string;
  externalId: string;
  type: string;
  payload: Prisma.InputJsonValue;
};

export type IngestResult =
  | { duplicate: true; eventId: string }
  | { duplicate: false; eventId: string; deliveryIds: string[]; enqueueFailures: number };

export async function ingestEvent(
  deps: { db: Db; scheduler: DeliveryScheduler; logger: Log },
  input: IngestInput,
): Promise<IngestResult> {
  const { db, scheduler, logger } = deps;
  let created: { eventId: string; deliveryIds: string[] };

  try {
    created = await db.$transaction(async (tx) => {
      const event = await tx.event.create({
        data: { sourceId: input.sourceId, externalId: input.externalId, type: input.type, payload: input.payload },
      });
      const endpoints = await tx.endpoint.findMany({
        where: { enabled: true, OR: [{ eventTypes: { has: input.type } }, { eventTypes: { has: '*' } }] },
        select: { id: true },
      });
      const deliveries = await tx.delivery.createManyAndReturn({
        data: endpoints.map((endpoint) => ({
          eventId: event.id,
          endpointId: endpoint.id,
          nextAttemptAt: new Date(),
        })),
        select: { id: true },
      });
      return { eventId: event.id, deliveryIds: deliveries.map((delivery) => delivery.id) };
    });
  } catch (error) {
    // The (sourceId, externalId) unique constraint is the idempotency guarantee. It holds even
    // when two identical requests race, which an application-level "check then insert" would not.
    if (!isUniqueViolation(error)) throw error;
    const existing = await db.event.findUniqueOrThrow({
      where: { sourceId_externalId: { sourceId: input.sourceId, externalId: input.externalId } },
      select: { id: true },
    });
    return { duplicate: true, eventId: existing.id };
  }

  let enqueueFailures = 0;
  await Promise.all(
    created.deliveryIds.map(async (deliveryId) => {
      try {
        await scheduler.schedule(deliveryId, 1, 0);
      } catch (error) {
        enqueueFailures += 1;
        logger.warn({ err: error, deliveryId }, 'enqueue failed; reconciler will retry');
      }
    }),
  );

  return { duplicate: false, ...created, enqueueFailures };
}
