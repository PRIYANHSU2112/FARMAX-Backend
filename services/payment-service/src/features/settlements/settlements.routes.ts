import { type FeedQuery, feedPage, feedPosition, feedQuery } from '@farmx/common/feeds';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { internalGuard } from '../../middleware/guards.js';

/** A month of settlements at a time: one call to the gateway per day. */
const MAX_RANGE_MS = 31 * 86_400_000;
/** The report as base64: a file of 5 MB. */
const MAX_CONTENT = 7_000_000;

const LIMIT = Joi.number().integer().min(1).max(200).default(50);
const pullBody = Joi.object<{ from: Date; to: Date }>({
  from: Joi.date().iso().required(),
  to: Joi.date().iso().greater(Joi.ref('from')).required(),
})
  .custom((value: { from: Date; to: Date }, helpers) =>
    value.to.getTime() - value.from.getTime() > MAX_RANGE_MS
      ? helpers.message({ custom: 'At most 31 days at a time' })
      : value,
  )
  .required();
const waitingQuery = Joi.object({
  type: Joi.string().valid('payment', 'refund').default('payment'),
  after: feedQuery.extract('after'),
  limit: LIMIT,
});

/**
 * Mounted at `/internal/payments/settlements` (service token; never routed by the gateway; not in
 * Swagger). Read by accounting-service, which shows and audits what finance does here.
 */
export const settlementsInternalRoutes: FastifyPluginAsync = async (app) => {
  const guard = internalGuard(app);
  if (guard === null) return;
  const svc = (req: FastifyRequest) => req.diScope.resolve('settlementsService');
  const opts = (schema: object = {}) => ({ schema: { hide: true, ...schema }, onRequest: [guard] });

  app.get<{ Querystring: FeedQuery }>(
    '/accounting',
    opts({ querystring: feedQuery }),
    async (req) =>
      ok(
        feedPage(
          await req.diScope
            .resolve('settlementsRepository')
            .feed(feedPosition(req.query.after), req.query.limit),
        ),
      ),
  );
  app.get('/summary', opts(), async (req) => ok(await svc(req).summary()));
  app.get('/attention', opts(), async (req) => ok(await svc(req).attention()));
  app.get<{ Querystring: { type: 'payment' | 'refund'; after?: string; limit: number } }>(
    '/waiting',
    opts({ querystring: waitingQuery }),
    async (req) => ok(await svc(req).waiting(req.query.type, req.query.after, req.query.limit)),
  );
  app.get<{ Params: { id: string }; Querystring: { after?: string; limit: number } }>(
    '/:id/lines',
    opts({
      params: Joi.object({ id: Joi.string().guid().required() }),
      querystring: Joi.object({ after: Joi.string().guid(), limit: LIMIT }),
    }),
    async (req) => ok(await svc(req).lines(req.params.id, req.query.after, req.query.limit)),
  );
  app.post<{ Body: { from: Date; to: Date } }>('/pull', opts({ body: pullBody }), async (req) =>
    ok(await svc(req).pullSoon(req.body)),
  );
  app.post<{ Body: { content: string } }>(
    '/import',
    {
      ...opts({ body: Joi.object({ content: Joi.string().base64().max(MAX_CONTENT).required() }) }),
      bodyLimit: MAX_CONTENT + 1_024,
    },
    async (req) => ok(await svc(req).import(Buffer.from(req.body.content, 'base64'))),
  );
};
