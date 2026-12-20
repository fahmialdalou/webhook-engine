import { z } from 'zod';
import type { Delivery, DeliveryAttempt, Endpoint, Event, Source } from '../generated/prisma/client.js';

export const idParams = z.object({ id: z.uuid() });

export const eventTypePattern = /^(\*|[a-z0-9][a-z0-9_.-]{0,127})$/;

export const errorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
});

export const sourceSchema = z.object({ id: z.uuid(), name: z.string(), createdAt: z.string() });
export const sourceWithSecretSchema = sourceSchema.extend({ signingSecret: z.string() });

export const endpointSchema = z.object({
  id: z.uuid(),
  url: z.string(),
  description: z.string().nullable(),
  eventTypes: z.array(z.string()),
  enabled: z.boolean(),
  maxAttempts: z.number().int(),
  backoffBaseMs: z.number().int(),
  backoffMaxMs: z.number().int(),
  timeoutMs: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const endpointWithSecretSchema = endpointSchema.extend({ signingSecret: z.string() });

export const endpointInput = z.object({
  url: z.url({ protocol: /^https?$/ }).max(2048),
  description: z.string().max(500).optional(),
  eventTypes: z.array(z.string().regex(eventTypePattern)).min(1).max(100),
  maxAttempts: z.number().int().min(1).max(25).optional(),
  backoffBaseMs: z.number().int().min(100).max(600_000).optional(),
  backoffMaxMs: z.number().int().min(1_000).max(86_400_000).optional(),
  timeoutMs: z.number().int().min(500).max(30_000).optional(),
});
export const endpointPatch = endpointInput.partial().extend({ enabled: z.boolean().optional() });

export const deliveryStatus = z.enum(['PENDING', 'RETRYING', 'SUCCEEDED', 'DEAD']);

export const attemptSchema = z.object({
  attemptNumber: z.number().int(),
  startedAt: z.string(),
  durationMs: z.number().int(),
  statusCode: z.number().int().nullable(),
  error: z.string().nullable(),
  responseBody: z.string().nullable(),
});

export const deliverySchema = z.object({
  id: z.uuid(),
  eventId: z.uuid(),
  endpointId: z.uuid(),
  status: deliveryStatus,
  attemptCount: z.number().int(),
  replayCount: z.number().int(),
  nextAttemptAt: z.string().nullable(),
  lastError: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
});
export const deliveryDetailSchema = deliverySchema.extend({ attempts: z.array(attemptSchema) });

export const eventSchema = z.object({
  id: z.uuid(),
  sourceId: z.uuid(),
  externalId: z.string(),
  type: z.string(),
  payload: z.unknown(),
  receivedAt: z.string(),
});
export const eventDetailSchema = eventSchema.extend({ deliveries: z.array(deliverySchema) });

export const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.uuid().optional(),
});

export const page = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), nextCursor: z.uuid().nullable() });

const iso = (date: Date | null) => (date ? date.toISOString() : null);

export const toSource = (source: Source) => ({
  id: source.id,
  name: source.name,
  createdAt: source.createdAt.toISOString(),
});

export const toEndpoint = (endpoint: Endpoint) => ({
  id: endpoint.id,
  url: endpoint.url,
  description: endpoint.description,
  eventTypes: endpoint.eventTypes,
  enabled: endpoint.enabled,
  maxAttempts: endpoint.maxAttempts,
  backoffBaseMs: endpoint.backoffBaseMs,
  backoffMaxMs: endpoint.backoffMaxMs,
  timeoutMs: endpoint.timeoutMs,
  createdAt: endpoint.createdAt.toISOString(),
  updatedAt: endpoint.updatedAt.toISOString(),
});

export const toDelivery = (delivery: Delivery) => ({
  id: delivery.id,
  eventId: delivery.eventId,
  endpointId: delivery.endpointId,
  status: delivery.status,
  attemptCount: delivery.attemptCount,
  replayCount: delivery.replayCount,
  nextAttemptAt: iso(delivery.nextAttemptAt),
  lastError: delivery.lastError,
  completedAt: iso(delivery.completedAt),
  createdAt: delivery.createdAt.toISOString(),
});

export const toAttempt = (attempt: DeliveryAttempt) => ({
  attemptNumber: attempt.attemptNumber,
  startedAt: attempt.startedAt.toISOString(),
  durationMs: attempt.durationMs,
  statusCode: attempt.statusCode,
  error: attempt.error,
  responseBody: attempt.responseBody,
});

export const toEvent = (event: Event) => ({
  id: event.id,
  sourceId: event.sourceId,
  externalId: event.externalId,
  type: event.type,
  payload: event.payload,
  receivedAt: event.receivedAt.toISOString(),
});

export function paginate<T extends { id: string }>(rows: T[], limit: number) {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  return { data, nextCursor: hasMore ? (data.at(-1)?.id ?? null) : null };
}
