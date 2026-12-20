import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { verify } from '../../domain/signature.js';
import { AppError, badRequest, unauthorized } from '../../lib/errors.js';
import { ingestEvent } from '../../services/ingest.js';
import type { AppDeps } from '../app.js';
import { errorResponse, eventTypePattern } from '../schemas.js';

const envelope = z.object({
  type: z
    .string()
    .regex(eventTypePattern)
    .refine((type) => type !== '*', 'type must not be a wildcard'),
  timestamp: z.iso.datetime({ offset: true }).optional(),
  data: z.record(z.string(), z.unknown()),
});

const ingestResponse = z.object({
  eventId: z.uuid(),
  duplicate: z.boolean(),
  deliveries: z.number().int(),
});

export const ingestRoutes: FastifyPluginAsyncZod<{ deps: AppDeps }> = async (app, { deps }) => {
  const { env, db, secrets } = deps;

  // Signatures are computed over the exact bytes received, so the body must stay raw until verified.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer', bodyLimit: env.INGEST_BODY_LIMIT_BYTES },
    (_request, body, done) => done(null, body),
  );

  app.post(
    '/sources/:sourceId/events',
    {
      schema: {
        tags: ['ingest'],
        summary: 'Receive a signed webhook event',
        description:
          'Verifies the Standard Webhooks signature, stores the event once per (source, webhook-id) and fans it out to subscribed endpoints.',
        params: z.object({ sourceId: z.uuid() }),
        headers: z.object({
          'webhook-id': z.string().min(1).max(255),
          'webhook-timestamp': z.string(),
          'webhook-signature': z.string(),
        }),
        response: { 200: ingestResponse, 202: ingestResponse, 400: errorResponse, 401: errorResponse },
      },
      config: {
        rateLimit: {
          max: env.INGEST_RATE_LIMIT_PER_MINUTE,
          timeWindow: '1 minute',
          // Keyed by source and client IP. The limit runs before signature verification, so keying by
          // source alone would let anyone who knows a source id exhaust the real provider's quota.
          keyGenerator: (request) => `source:${(request.params as { sourceId: string }).sourceId}:${request.ip}`,
        },
      },
    },
    async (request, reply) => {
      const rawBody = request.body;
      if (!Buffer.isBuffer(rawBody)) throw badRequest('Expected an application/json body');

      const source = await db.source.findUnique({ where: { id: request.params.sourceId } });
      // Unknown sources get the same response as bad signatures so source ids cannot be probed.
      if (!source) throw unauthorized('Signature verification failed');

      const verification = verify(
        secrets.decrypt(source.signingSecret, { table: 'source', id: source.id }),
        request.headers,
        rawBody,
        env.SIGNATURE_TOLERANCE_SECONDS,
      );
      if (!verification.ok) {
        deps.metrics.ingested.inc({ result: 'rejected' });
        request.log.warn({ reason: verification.reason, sourceId: source.id }, 'signature rejected');
        throw unauthorized('Signature verification failed');
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody.toString('utf8'));
      } catch {
        throw badRequest('Body is not valid JSON');
      }
      const body = envelope.safeParse(parsed);
      if (!body.success) {
        deps.metrics.ingested.inc({ result: 'rejected' });
        throw new AppError(400, 'invalid_event', z.prettifyError(body.error));
      }

      const result = await ingestEvent(
        { db, scheduler: deps.scheduler, logger: request.log },
        {
          sourceId: source.id,
          externalId: request.headers['webhook-id'],
          type: body.data.type,
          payload: body.data.data as never,
        },
      );

      if (result.duplicate) {
        deps.metrics.ingested.inc({ result: 'duplicate' });
        return reply.status(200).send({ eventId: result.eventId, duplicate: true, deliveries: 0 });
      }
      deps.metrics.ingested.inc({ result: 'accepted' });
      return reply
        .status(202)
        .send({ eventId: result.eventId, duplicate: false, deliveries: result.deliveryIds.length });
    },
  );
};
