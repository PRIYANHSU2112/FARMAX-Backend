import { approvalSlaDocs } from '@farmx/common/metrics';
import Joi from 'joi';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, adminWrite } from '../../middleware/guards.js';
import { requireIdempotencyKey, sendIdempotent } from '../../middleware/idempotency.js';
import { staffActorOf } from '../audit/index.js';
import type { Gate } from '../bookings/index.js';
import { REVIEW_DOCS } from './reviews.docs.js';
import type { Decision, DecisionInput } from './reviews.service.js';
import { decisionSchema, queueSchema, reviewIdSchema } from './reviews.validation.js';

interface Id {
  Params: { id: string };
}
const svc = (req: FastifyRequest) => req.diScope.resolve('reviewsService');

const ROUTES: { path: Decision; docs: keyof typeof REVIEW_DOCS; preHandler: unknown[] }[] = [
  { path: 'authorize', docs: 'authorize', preHandler: adminWrite('ads.authorize') },
  // Any gate: the service checks the permission of the gate the booking is at.
  {
    path: 'reject',
    docs: 'reject',
    preHandler: [...adminWrite('ads.view'), requireIdempotencyKey],
  },
  { path: 'approve-content', docs: 'approveContent', preHandler: adminWrite('ads.validate') },
  { path: 'return', docs: 'return', preHandler: adminWrite('ads.validate') },
  { path: 'send-to-clinical', docs: 'sendToClinical', preHandler: adminWrite('ads.validate') },
  {
    path: 'clinical-approve',
    docs: 'clinicalApprove',
    preHandler: adminWrite('ads.clinical_review'),
  },
  {
    path: 'clinical-return',
    docs: 'clinicalReturn',
    preHandler: adminWrite('ads.clinical_review'),
  },
];

/** Mounted at `/admin/ads` (gateway `/v1/admin/ads`): review queue and decisions. */
export const reviewsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { gate: Gate; cursor?: string; limit: number } }>(
    '/review-queue',
    { schema: { ...queueSchema, ...routeDocs(REVIEW_DOCS.queue) }, preHandler: admin('ads.view') },
    async (req) => {
      const { gate, ...page } = req.query;
      const { items, nextCursor, counts } = await svc(req).queue(staffActorOf(req), gate, page);
      const body = paginated({ items, nextCursor, limit: page.limit });
      return { ...body, meta: { ...body.meta, counts } };
    },
  );
  app.get<{ Querystring: StatsRange & { gate: Gate } }>(
    '/review-queue/sla',
    {
      schema: {
        querystring: statsQuery({
          gate: Joi.string().valid('AUTHORIZATION', 'VALIDATION', 'CLINICAL').required(),
        }),
        ...routeDocs(
          approvalSlaDocs({
            tag: REVIEW_DOCS.queue.tag,
            queue: 'ad review gate (`gate`)',
            permission: 'ads.view',
            auth: REVIEW_DOCS.queue.auth,
            rule: 'One gate: AUTHORIZATION, VALIDATION or CLINICAL. Entry = the booking reaches the gate; decision = it leaves it (passed, returned, rejected, released or cancelled). SLA = the gate minutes and review calendar of the rate card in force (no card: 4 h / 9 h / 9 h).',
          }),
        ),
      },
      preHandler: admin('ads.view'),
    },
    async (req) => {
      const { gate, ...range } = req.query;
      return ok(await svc(req).gateSla(gate, range));
    },
  );
  app.get<Id>(
    '/bookings/:id/review',
    {
      schema: { ...reviewIdSchema, ...routeDocs(REVIEW_DOCS.view) },
      preHandler: admin('ads.view'),
    },
    async (req) => ok(await svc(req).view(staffActorOf(req), req.params.id)),
  );
  for (const route of ROUTES)
    app.post<Id & { Body: DecisionInput }>(
      `/bookings/:id/${route.path}`,
      {
        schema: { ...decisionSchema, ...routeDocs(REVIEW_DOCS[route.docs]) },
        preHandler: route.preHandler as ReturnType<typeof adminWrite>,
      },
      (req, reply) =>
        sendIdempotent(req, reply, `booking.${route.path}`, 200, () =>
          svc(req).decide(staffActorOf(req), req.params.id, route.path, req.body),
        ),
    );
};
