import { approvalSlaDocs } from '@farmx/common/metrics';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { type FeedQuery, feedPage, feedPosition, feedQuery } from '@farmx/common/feeds';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { RouteDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { AUTH_ADMIN, IDS, ok as okDoc } from '../../docs/shared.js';
import { admin, adminWrite, internalGuard } from '../../middleware/guards.js';
import { ID, PAGE, REASON, idParams } from '../../middleware/http.js';
import { actorOf } from '../audit/index.js';
import type { DecisionInput, RefundListQuery } from './refunds.types.js';

export const ADMIN_REFUNDS_TAG = 'Admin Refunds';

const STATUSES = [
  'CREATED',
  'PENDING_APPROVAL',
  'APPROVED',
  'PROCESSING',
  'RETRYING',
  'PROCESSED',
  'FAILED_FINAL',
  'CLOSED',
] as const;

const refundSchema = Joi.object({
  id: Joi.string().guid(),
  refundNo: Joi.string().example('RF-261121-7C1E2B9A'),
  paymentId: Joi.string().guid(),
  orderId: Joi.string().guid(),
  sourceRef: Joi.string().example('reject:0193a5f2-…').description('order-service decision key'),
  amountPaise: Joi.number().integer(),
  amount: Joi.string().example('8960.00'),
  reason: Joi.string(),
  isSystem: Joi.boolean(),
  status: Joi.string()
    .valid(...STATUSES)
    .description(
      'APPROVED → PROCESSING (gateway accepted) → PROCESSED; RETRYING with backoff 1 m … 24 h; FAILED_FINAL needs a person (retry); CLOSED = refused for good and paid back another way by its owner (ads: into the ad wallet), never retried',
    ),
  requestedBy: Joi.string().guid().allow(null),
  approvedBy: Joi.string().guid().allow(null),
  providerRefundId: Joi.string().allow(null),
  arn: Joi.string().allow(null).description('Bank reference once processed'),
  attempts: Joi.number().integer(),
  nextRetryAt: Joi.date().iso().allow(null),
  lastError: Joi.string().allow(null),
  initiatedAt: Joi.date().iso().allow(null),
  expectedBy: Joi.date().iso().allow(null),
  processedAt: Joi.date().iso().allow(null),
  createdAt: Joi.date().iso(),
}).meta({ className: 'Refund' });

const DOCS = {
  list: {
    tag: ADMIN_REFUNDS_TAG,
    summary: 'List refunds',
    description:
      'Newest first. Filters: `status` (e.g. FAILED_FINAL, PENDING_APPROVAL), `orderId`.',
    auth: AUTH_ADMIN,
    permission: 'payments.view',
    success: { status: 200, description: 'A page of refunds', data: refundSchema, paginated: true },
    errors: [422],
  },
  stats: {
    tag: ADMIN_REFUNDS_TAG,
    summary: 'Refund totals for a date range',
    description:
      'Refunds created between two India days (both inclusive, at most 92 days apart): count and amount per status.',
    auth: AUTH_ADMIN,
    permission: 'payments.view',
    success: {
      status: 200,
      description: 'Totals',
      data: Joi.object({
        from: Joi.string(),
        to: Joi.string(),
        total: Joi.number().integer(),
        byStatus: Joi.object().pattern(
          Joi.string(),
          Joi.object({ count: Joi.number().integer(), amountPaise: Joi.number().integer() }),
        ),
      }),
    },
    errors: [422],
  },
  get: {
    tag: ADMIN_REFUNDS_TAG,
    summary: 'Get a refund',
    auth: AUTH_ADMIN,
    permission: 'payments.view',
    success: { status: 200, description: 'Refund', data: refundSchema },
    errors: [404, 422],
  },
  approve: {
    tag: ADMIN_REFUNDS_TAG,
    summary: 'Approve a large manual refund',
    description:
      'Only PENDING_APPROVAL refunds (manual decisions above the approval threshold). **Segregation of duties:** the approver must not be the person who requested it (403). `reason` required; audited.',
    auth: AUTH_ADMIN,
    permission: 'refunds.approve',
    rateLimit: '60 writes per user per minute',
    requestExample: { reason: 'Verified the return QC report RT-26-00418' },
    success: {
      status: 200,
      description: 'Approved (sent to the gateway within seconds)',
      data: refundSchema,
      example: okDoc({ id: IDS.refund, status: 'APPROVED' }),
    },
    errors: [404, 409, 422],
  },
  retry: {
    tag: ADMIN_REFUNDS_TAG,
    summary: 'Retry a failed refund',
    description:
      'FAILED_FINAL → RETRYING. The same refund (same `sourceRef`) is sent again; if the gateway already has it, it is adopted, so money is never refunded twice. `reason` required; audited.',
    auth: AUTH_ADMIN,
    permission: 'refunds.initiate',
    rateLimit: '60 writes per user per minute',
    requestExample: { reason: 'Bank outage resolved; retrying' },
    success: { status: 200, description: 'Queued for retry', data: refundSchema },
    errors: [404, 409, 422],
  },
} satisfies Record<string, RouteDocs>;

const decision = { ...idParams, body: Joi.object({ reason: REASON.required() }) };
const statsSchema = { querystring: statsQuery() };
const listSchema = {
  querystring: Joi.object({ ...PAGE, status: Joi.string().valid(...STATUSES), orderId: ID }),
};

interface IdParams {
  id: string;
}
const svc = (req: FastifyRequest) => req.diScope.resolve('refundsService');

/** Mounted at `/admin/refunds` (gateway: `/v1/admin/refunds`). Staff only. */
export const refundsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: RefundListQuery }>(
    '/',
    { schema: { ...listSchema, ...routeDocs(DOCS.list) }, preHandler: admin('payments.view') },
    async (req) => paginated(await svc(req).list(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/stats',
    { schema: { ...statsSchema, ...routeDocs(DOCS.stats) }, preHandler: admin('payments.view') },
    async (req) => ok(await svc(req).stats(req.query)),
  );
  const sla = (queue: string, rule: string) =>
    routeDocs(
      approvalSlaDocs({
        tag: ADMIN_REFUNDS_TAG,
        queue,
        permission: 'payments.view',
        auth: AUTH_ADMIN,
        rule,
      }),
    );
  app.get<{ Querystring: StatsRange }>(
    '/sla',
    {
      schema: {
        querystring: statsQuery(),
        ...sla(
          'refunds to approve',
          'Entry = a manual refund above the approval limit is raised; decision = approved. SLA one working day.',
        ),
      },
      preHandler: admin('payments.view'),
    },
    async (req) => ok(await svc(req).approvalSla(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/failed/sla',
    {
      schema: {
        querystring: statsQuery(),
        ...sla(
          'failed refunds',
          'Entry = the gateway gave up (FAILED_FINAL); decision = retried or closed. SLA one working day.',
        ),
      },
      preHandler: admin('payments.view'),
    },
    async (req) => ok(await svc(req).failedSla(req.query)),
  );
  app.get<{ Params: IdParams }>(
    '/:id',
    { schema: { ...idParams, ...routeDocs(DOCS.get) }, preHandler: admin('payments.view') },
    async (req) => ok(await svc(req).get(req.params.id)),
  );
  app.post<{ Params: IdParams; Body: DecisionInput }>(
    '/:id/approve',
    {
      schema: { ...decision, ...routeDocs(DOCS.approve) },
      preHandler: adminWrite('refunds.approve'),
    },
    async (req) => ok(await svc(req).approve(actorOf(req), req.params.id, req.body)),
  );
  app.post<{ Params: IdParams; Body: DecisionInput }>(
    '/:id/retry',
    {
      schema: { ...decision, ...routeDocs(DOCS.retry) },
      preHandler: adminWrite('refunds.initiate'),
    },
    async (req) => ok(await svc(req).retry(actorOf(req), req.params.id, req.body)),
  );
};

/**
 * Mounted at `/internal/refunds` (service token; never routed by the gateway; not in Swagger).
 * D-73 ads-service: close a refund the gateway refused for good before paying it into the ad
 * wallet (a closed refund is never retried, so the money moves once).
 */
export const refundsInternalRoutes: FastifyPluginAsync = async (app) => {
  const guard = internalGuard(app);
  if (guard === null) return;
  // D-84 accounting-service: refunds that reached the buyer, in change order.
  app.get<{ Querystring: FeedQuery }>(
    '/accounting',
    { schema: { hide: true, querystring: feedQuery }, onRequest: [guard] },
    async (req) =>
      ok(
        feedPage(
          await req.diScope
            .resolve('refundsRepository')
            .processed(feedPosition(req.query.after), req.query.limit),
        ),
      ),
  );
  app.post<{ Params: IdParams; Body: { reason: string } }>(
    '/:id/close',
    {
      schema: { hide: true, ...idParams, body: Joi.object({ reason: REASON.required() }) },
      onRequest: [guard],
    },
    async (req) => ok(await svc(req).close(req.params.id, req.body.reason)),
  );
};
