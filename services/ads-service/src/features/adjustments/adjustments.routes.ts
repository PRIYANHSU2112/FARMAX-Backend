import { approvalSlaDocs } from '@farmx/common/metrics';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, adminWrite } from '../../middleware/guards.js';
import { requireIdempotencyKey, sendIdempotent } from '../../middleware/idempotency.js';
import { staffActorOf } from '../audit/index.js';
import { ADJUSTMENT_DOCS } from './adjustments.docs.js';
import type { AdjustmentListQuery } from './adjustments.repository.js';
import type { CreateAdjustmentInput, DecideInput } from './adjustments.service.js';
import {
  adjustmentIdSchema,
  approveSchema,
  cancelSchema,
  createAdjustmentSchema,
  listAdjustmentsSchema,
  markPaidSchema,
  rejectSchema,
} from './adjustments.validation.js';

interface Id {
  Params: { id: string };
}
const svc = (req: FastifyRequest) => req.diScope.resolve('adjustmentsService');
const money = (permission: string) => [...adminWrite(permission), requireIdempotencyKey];

/** Mounted at `/admin/ads/adjustments` (gateway `/v1/admin/ads/adjustments`): Credits & Refunds. */
export const adjustmentsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: AdjustmentListQuery }>(
    '/',
    {
      schema: { ...listAdjustmentsSchema, ...routeDocs(ADJUSTMENT_DOCS.list) },
      preHandler: admin('ads.view'),
    },
    async (req) => paginated(await svc(req).list(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/sla',
    {
      schema: {
        querystring: statsQuery(),
        ...routeDocs(
          approvalSlaDocs({
            tag: ADJUSTMENT_DOCS.list.tag,
            queue: 'ad credits and refunds',
            permission: 'ads.view',
            auth: ADJUSTMENT_DOCS.list.auth,
            rule: 'Entry = Ad Ops or the system raises a credit or refund; decision = another person approves or rejects it. SLA one working day.',
          }),
        ),
      },
      preHandler: admin('ads.view'),
    },
    async (req) => ok(await svc(req).approvalSla(req.query)),
  );
  app.get<Id>(
    '/:id',
    {
      schema: { ...adjustmentIdSchema, ...routeDocs(ADJUSTMENT_DOCS.get) },
      preHandler: admin('ads.view'),
    },
    async (req) => ok(await svc(req).get(req.params.id)),
  );
  app.post<{ Body: CreateAdjustmentInput }>(
    '/',
    {
      schema: { ...createAdjustmentSchema, ...routeDocs(ADJUSTMENT_DOCS.create) },
      preHandler: money('ads.adjust'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'adjustment.create', 201, () =>
        svc(req).create(staffActorOf(req), req.body),
      ),
  );
  app.post<Id & { Body: DecideInput }>(
    '/:id/approve',
    {
      schema: { ...approveSchema, ...routeDocs(ADJUSTMENT_DOCS.approve) },
      preHandler: money('ads.adjust_approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'adjustment.approve', 200, () =>
        svc(req).approve(staffActorOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: DecideInput & { note: string } }>(
    '/:id/reject',
    {
      schema: { ...rejectSchema, ...routeDocs(ADJUSTMENT_DOCS.reject) },
      preHandler: money('ads.adjust_approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'adjustment.reject', 200, () =>
        svc(req).reject(staffActorOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: { expectedVersion: number; utr: string } }>(
    '/:id/mark-paid',
    {
      schema: { ...markPaidSchema, ...routeDocs(ADJUSTMENT_DOCS.markPaid) },
      preHandler: money('ads.adjust_approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'adjustment.mark-paid', 200, () =>
        svc(req).markPaid(staffActorOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: { expectedVersion: number; reason: string } }>(
    '/:id/cancel',
    {
      schema: { ...cancelSchema, ...routeDocs(ADJUSTMENT_DOCS.cancel) },
      // Either money permission; which one a cancel needs depends on the request's status.
      preHandler: money('ads.view'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'adjustment.cancel', 200, async () => {
        const actor = staffActorOf(req);
        const access = req.diScope.resolve('accessClient');
        const [adjust, approve] = await Promise.all([
          access.hasPermission(actor.userId, 'ads.adjust'),
          access.hasPermission(actor.userId, 'ads.adjust_approve'),
        ]);
        return svc(req).cancel(actor, req.params.id, req.body, { adjust, approve });
      }),
  );
};
