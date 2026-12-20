import type { Logger } from 'pino';
import type { Db } from '../lib/db.js';
import type { SecretBox } from '../lib/secret-box.js';
import { nextDelayMs } from '../domain/backoff.js';
import { decide, describe } from '../domain/retry.js';
import { sign } from '../domain/signature.js';
import type { DeliveryJob, DeliveryScheduler } from '../queue/delivery-queue.js';
import type { WorkerMetrics } from '../metrics.js';
import type { DeliveryHttpClient } from './http-client.js';

export type ProcessorDeps = {
  db: Db;
  secrets: SecretBox;
  http: DeliveryHttpClient;
  scheduler: DeliveryScheduler;
  logger: Logger;
  metrics?: WorkerMetrics;
  now?: () => Date;
  random?: () => number;
};

export type ProcessResult =
  | { result: 'missing' | 'already_final' | 'stale' | 'locked' }
  | { result: 'succeeded' | 'dead' }
  | { result: 'retry_scheduled'; delayMs: number };

const LOCK_MARGIN_MS = 5_000;

export function buildPayload(event: { id: string; type: string; receivedAt: Date; payload: unknown }): string {
  return JSON.stringify({
    id: event.id,
    type: event.type,
    timestamp: event.receivedAt.toISOString(),
    data: event.payload,
  });
}

export async function processDelivery(deps: ProcessorDeps, job: DeliveryJob): Promise<ProcessResult> {
  const { db, http, scheduler, metrics } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.logger.child({ deliveryId: job.deliveryId, attempt: job.attempt });

  const delivery = await db.delivery.findUnique({
    where: { id: job.deliveryId },
    include: { endpoint: true, event: true },
  });
  if (!delivery) return { result: 'missing' };
  if (delivery.status === 'SUCCEEDED' || delivery.status === 'DEAD') return { result: 'already_final' };
  if (delivery.attemptCount + 1 !== job.attempt) return { result: 'stale' };

  const { endpoint, event } = delivery;
  const startedAt = now();

  // Claim the attempt. The attemptCount predicate makes the claim specific to this attempt,
  // and the lease prevents a duplicate job for the same attempt from sending concurrently.
  const claimed = await db.delivery.updateMany({
    where: {
      id: delivery.id,
      attemptCount: job.attempt - 1,
      status: { in: ['PENDING', 'RETRYING'] },
      OR: [{ lockedUntil: null }, { lockedUntil: { lt: startedAt } }],
    },
    data: { lockedUntil: new Date(startedAt.getTime() + endpoint.timeoutMs + LOCK_MARGIN_MS) },
  });
  if (claimed.count === 0) return { result: 'locked' };

  const runClaimedAttempt = async (): Promise<ProcessResult> => {
    if (!endpoint.enabled) {
      // Recorded as a consumed attempt so that a later replay schedules a new attempt number,
      // and therefore a new job id, instead of colliding with this one.
      await db.$transaction([
        db.deliveryAttempt.create({
          data: {
            deliveryId: delivery.id,
            attemptNumber: job.attempt,
            startedAt,
            durationMs: 0,
            error: 'endpoint disabled',
          },
        }),
        db.delivery.update({
          where: { id: delivery.id },
          data: {
            status: 'DEAD',
            attemptCount: job.attempt,
            lockedUntil: null,
            lastError: 'endpoint disabled',
            completedAt: now(),
            nextAttemptAt: null,
          },
        }),
      ]);
      metrics?.attempts.inc({ decision: 'dead' });
      log.warn('endpoint disabled, delivery moved to dead letters');
      return { result: 'dead' };
    }

    const body = buildPayload(event);
    const { outcome, durationMs, responseBody } = await http.send({
      url: endpoint.url,
      headers: sign(
        deps.secrets.decrypt(endpoint.signingSecret, { table: 'endpoint', id: endpoint.id }),
        event.id,
        body,
        startedAt,
      ),
      body,
      timeoutMs: endpoint.timeoutMs,
    });
    metrics?.duration.observe(durationMs / 1000);

    const attemptsInRun = job.attempt - delivery.attemptsBeforeReplay;
    const decision = decide(outcome, attemptsInRun, endpoint.maxAttempts);
    const finishedAt = now();
    const delayMs =
      decision.action === 'retry'
        ? nextDelayMs(
            attemptsInRun,
            { baseMs: endpoint.backoffBaseMs, maxMs: endpoint.backoffMaxMs },
            outcome.kind === 'http_error' ? outcome.retryAfterMs : undefined,
            deps.random,
          )
        : 0;

    const statusCode = outcome.kind === 'success' || outcome.kind === 'http_error' ? outcome.statusCode : null;
    const error = outcome.kind === 'success' ? null : describe(outcome);

    await db.$transaction([
      db.deliveryAttempt.create({
        data: {
          deliveryId: delivery.id,
          attemptNumber: job.attempt,
          startedAt,
          durationMs,
          statusCode,
          error,
          responseBody: responseBody ?? null,
        },
      }),
      db.delivery.update({
        where: { id: delivery.id },
        data: {
          attemptCount: job.attempt,
          lockedUntil: null,
          lastError: decision.action === 'dead' ? decision.reason : error,
          ...(decision.action === 'succeed' && { status: 'SUCCEEDED', completedAt: finishedAt, nextAttemptAt: null }),
          ...(decision.action === 'dead' && { status: 'DEAD', completedAt: finishedAt, nextAttemptAt: null }),
          ...(decision.action === 'retry' && {
            status: 'RETRYING',
            nextAttemptAt: new Date(finishedAt.getTime() + delayMs),
          }),
        },
      }),
    ]);

    switch (decision.action) {
      case 'succeed':
        metrics?.attempts.inc({ decision: 'success' });
        log.info({ statusCode, durationMs }, 'delivery succeeded');
        return { result: 'succeeded' };
      case 'dead':
        metrics?.attempts.inc({ decision: 'dead' });
        log.warn({ reason: decision.reason }, 'delivery moved to dead letters');
        return { result: 'dead' };
      case 'retry':
        metrics?.attempts.inc({ decision: 'retry' });
        try {
          await scheduler.schedule(delivery.id, job.attempt + 1, delayMs);
        } catch (scheduleError) {
          // The delivery row already records nextAttemptAt, so the reconciler will re-enqueue it.
          log.error({ err: scheduleError }, 'failed to schedule retry; reconciler will recover it');
        }
        log.info({ delayMs, error }, 'delivery retry scheduled');
        return { result: 'retry_scheduled', delayMs };
    }
  };

  try {
    return await runClaimedAttempt();
  } catch (error) {
    // Release the lease so a retry of this job can claim the attempt again instead of
    // finding it locked until the lease expires.
    await db.delivery
      .updateMany({ where: { id: delivery.id, attemptCount: job.attempt - 1 }, data: { lockedUntil: null } })
      .catch((releaseError: unknown) => log.error({ err: releaseError }, 'failed to release lease'));
    throw error;
  }
}
