import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { BlockedTargetError, validateTargetUrl } from '../../domain/ssrf.js';
import { generateSecret } from '../../domain/signature.js';
import { isUniqueViolation } from '../../lib/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { withoutUndefined } from '../../lib/objects.js';
import { replayDeadLetters, replayDelivery } from '../../services/replay.js';
import type { AppDeps } from '../app.js';
import {
  deliveryDetailSchema,
  deliverySchema,
  deliveryStatus,
  endpointInput,
  endpointPatch,
  endpointSchema,
  endpointWithSecretSchema,
  errorResponse,
  eventDetailSchema,
  eventSchema,
  idParams,
  page,
  pageQuery,
  paginate,
  sourceSchema,
  sourceWithSecretSchema,
  toAttempt,
  toDelivery,
  toEndpoint,
  toEvent,
  toSource,
} from '../schemas.js';

const security = [{ adminKey: [] }];
const errors = { 400: errorResponse, 401: errorResponse, 404: errorResponse, 409: errorResponse };

export const adminRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps }) => {
  const { db, env, secrets } = deps;
  const outboundPolicy = {
    allowHttp: env.OUTBOUND_ALLOW_HTTP,
    allowedPrivateHosts: env.OUTBOUND_ALLOWED_PRIVATE_HOSTS,
  };

  const assertUrlAllowed = (url: string) => {
    try {
      validateTargetUrl(url, outboundPolicy);
    } catch (error) {
      if (error instanceof BlockedTargetError) throw badRequest(`Endpoint URL rejected: ${error.message}`);
      throw error;
    }
  };

  const assertBackoff = (base: number | undefined, max: number | undefined) => {
    if (base !== undefined && max !== undefined && base > max) {
      throw badRequest('backoffBaseMs must not exceed backoffMaxMs');
    }
  };

  // Sources

  app.post(
    '/sources',
    {
      schema: {
        tags: ['sources'],
        security,
        summary: 'Register an inbound source and receive its signing secret',
        body: z.object({ name: z.string().min(1).max(100) }),
        response: { 201: sourceWithSecretSchema, ...errors },
      },
    },
    async (request, reply) => {
      try {
        const id = crypto.randomUUID();
        const signingSecret = generateSecret();
        const source = await db.source.create({
          data: { id, name: request.body.name, signingSecret: secrets.encrypt(signingSecret, { table: 'source', id }) },
        });
        return await reply.status(201).send({ ...toSource(source), signingSecret });
      } catch (error) {
        if (isUniqueViolation(error)) throw conflict('A source with this name already exists');
        throw error;
      }
    },
  );

  app.get(
    '/sources',
    { schema: { tags: ['sources'], security, response: { 200: z.object({ data: z.array(sourceSchema) }) } } },
    async () => ({ data: (await db.source.findMany({ orderBy: { createdAt: 'asc' } })).map(toSource) }),
  );

  // Endpoints

  app.post(
    '/endpoints',
    {
      schema: {
        tags: ['endpoints'],
        security,
        summary: 'Register an outbound endpoint',
        body: endpointInput,
        response: { 201: endpointWithSecretSchema, ...errors },
      },
    },
    async (request, reply) => {
      const { description, ...input } = request.body;
      assertUrlAllowed(input.url);
      assertBackoff(input.backoffBaseMs, input.backoffMaxMs);
      const id = crypto.randomUUID();
      const signingSecret = generateSecret();
      const endpoint = await db.endpoint.create({
        data: {
          ...withoutUndefined(input),
          id,
          url: input.url,
          eventTypes: input.eventTypes,
          description: description ?? null,
          signingSecret: secrets.encrypt(signingSecret, { table: 'endpoint', id }),
        },
      });
      return reply.status(201).send({ ...toEndpoint(endpoint), signingSecret });
    },
  );

  app.get(
    '/endpoints',
    { schema: { tags: ['endpoints'], security, response: { 200: z.object({ data: z.array(endpointSchema) }) } } },
    async () => ({ data: (await db.endpoint.findMany({ orderBy: { createdAt: 'asc' } })).map(toEndpoint) }),
  );

  app.get(
    '/endpoints/:id',
    { schema: { tags: ['endpoints'], security, params: idParams, response: { 200: endpointSchema, ...errors } } },
    async (request) => {
      const endpoint = await db.endpoint.findUnique({ where: { id: request.params.id } });
      if (!endpoint) throw notFound('Endpoint');
      return toEndpoint(endpoint);
    },
  );

  app.patch(
    '/endpoints/:id',
    {
      schema: {
        tags: ['endpoints'],
        security,
        summary: 'Update an endpoint; set enabled=false to stop deliveries immediately',
        params: idParams,
        body: endpointPatch,
        response: { 200: endpointSchema, ...errors },
      },
    },
    async (request) => {
      const existing = await db.endpoint.findUnique({ where: { id: request.params.id } });
      if (!existing) throw notFound('Endpoint');
      const { description, ...patch } = request.body;
      if (patch.url) assertUrlAllowed(patch.url);
      assertBackoff(patch.backoffBaseMs ?? existing.backoffBaseMs, patch.backoffMaxMs ?? existing.backoffMaxMs);
      const endpoint = await db.endpoint.update({
        where: { id: existing.id },
        data: { ...withoutUndefined(patch), ...(description !== undefined && { description }) },
      });
      return toEndpoint(endpoint);
    },
  );

  // Events

  app.get(
    '/events',
    {
      schema: {
        tags: ['events'],
        security,
        querystring: pageQuery.extend({ type: z.string().optional() }),
        response: { 200: page(eventSchema) },
      },
    },
    async (request) => {
      const { limit, cursor, type } = request.query;
      const rows = await db.event.findMany({
        where: type ? { type } : {},
        orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      });
      const result = paginate(rows, limit);
      return { data: result.data.map(toEvent), nextCursor: result.nextCursor };
    },
  );

  app.get(
    '/events/:id',
    { schema: { tags: ['events'], security, params: idParams, response: { 200: eventDetailSchema, ...errors } } },
    async (request) => {
      const event = await db.event.findUnique({
        where: { id: request.params.id },
        include: { deliveries: { orderBy: { createdAt: 'asc' } } },
      });
      if (!event) throw notFound('Event');
      return { ...toEvent(event), deliveries: event.deliveries.map(toDelivery) };
    },
  );

  app.post(
    '/events/:id/replay',
    {
      schema: {
        tags: ['events'],
        security,
        summary: 'Replay every dead delivery of an event',
        params: idParams,
        response: { 200: z.object({ replayed: z.array(z.uuid()), skipped: z.array(z.uuid()) }), ...errors },
      },
    },
    async (request) => {
      const event = await db.event.findUnique({ where: { id: request.params.id }, select: { id: true } });
      if (!event) throw notFound('Event');
      return replayDeadLetters(deps, { eventId: event.id, limit: 1_000 });
    },
  );

  // Deliveries and dead letters

  app.get(
    '/deliveries',
    {
      schema: {
        tags: ['deliveries'],
        security,
        summary: 'List deliveries; status=DEAD lists the dead-letter queue',
        querystring: pageQuery.extend({ status: deliveryStatus.optional(), endpointId: z.uuid().optional() }),
        response: { 200: page(deliverySchema) },
      },
    },
    async (request) => {
      const { limit, cursor, status, endpointId } = request.query;
      const rows = await db.delivery.findMany({
        where: { ...(status && { status }), ...(endpointId && { endpointId }) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      });
      const result = paginate(rows, limit);
      return { data: result.data.map(toDelivery), nextCursor: result.nextCursor };
    },
  );

  app.get(
    '/deliveries/:id',
    {
      schema: {
        tags: ['deliveries'],
        security,
        summary: 'Delivery with its full attempt history',
        params: idParams,
        response: { 200: deliveryDetailSchema, ...errors },
      },
    },
    async (request) => {
      const delivery = await db.delivery.findUnique({
        where: { id: request.params.id },
        include: { attempts: { orderBy: { attemptNumber: 'asc' } } },
      });
      if (!delivery) throw notFound('Delivery');
      return { ...toDelivery(delivery), attempts: delivery.attempts.map(toAttempt) };
    },
  );

  app.post(
    '/deliveries/:id/replay',
    {
      schema: {
        tags: ['deliveries'],
        security,
        summary: 'Replay a dead or succeeded delivery with a fresh attempt budget',
        params: idParams,
        response: { 202: z.object({ deliveryId: z.uuid(), attempt: z.number().int() }), ...errors },
      },
    },
    async (request, reply) => {
      const { attempt } = await replayDelivery(deps, request.params.id);
      return reply.status(202).send({ deliveryId: request.params.id, attempt });
    },
  );

  app.post(
    '/dead-letters/replay',
    {
      schema: {
        tags: ['deliveries'],
        security,
        summary: 'Bulk replay of dead deliveries, oldest first',
        body: z.object({ endpointId: z.uuid().optional(), limit: z.number().int().min(1).max(1_000).default(100) }),
        response: { 200: z.object({ replayed: z.array(z.uuid()), skipped: z.array(z.uuid()) }) },
      },
    },
    async (request) => replayDeadLetters(deps, { endpointId: request.body.endpointId, limit: request.body.limit }),
  );
};
