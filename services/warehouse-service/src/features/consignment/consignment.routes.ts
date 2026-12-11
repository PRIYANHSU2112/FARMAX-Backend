import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf } from '../../middleware/guards.js';
import { type Paging, pageBody } from '../../middleware/paging.js';
import { consignmentDocs } from './consignment.docs.js';
import type { OwnershipRuleInput } from './consignment.service.js';
import * as V from './consignment.validation.js';

type Q = Record<string, string | number | boolean | undefined>;
const q = (req: FastifyRequest) => req.query as Q;
const id = (req: FastifyRequest) => (req.params as { id: string }).id;
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- typed view of the validated body
const b = <T>(req: FastifyRequest) => req.body as T;
const svc = (req: FastifyRequest) => req.diScope.resolve('consignmentService');
const paging = (req: FastifyRequest): Paging => ({
  limit: Number(q(req).limit ?? 20),
  ...(q(req).cursor === undefined ? {} : { cursor: String(q(req).cursor) }),
});
const str = (req: FastifyRequest, k: string) => (q(req)[k] === undefined ? {} : { [k]: String(q(req)[k]) });

/** D-77 W19.01–.03 / .06 vendor stock: ownership rules, title events, returns due. Decisions on the admin panel. */
export const consignmentRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = consignmentDocs(aud);
    const r = (key: string) => audRead(aud, key);
    const w = (key: string) => audWrite(aud, key);

    app.get('/vendors/ownership-rules', { schema: { ...V.rulesQuery, ...routeDocs(D.rules) }, preHandler: r('vendors.view') }, async (req) =>
      pageBody(await svc(req).rules({ ...str(req, 'vendorId'), ...str(req, 'variantId'), ...str(req, 'status') }, paging(req))),
    );
    app.get('/vendors/ownership-rules/:id', { schema: { ...V.ruleIdParams, ...routeDocs(D.rule) }, preHandler: r('vendors.view') }, async (req) =>
      ok(await svc(req).rule(id(req))),
    );
    app.post('/vendors/ownership-rules', { schema: { ...V.ruleCreateSchema, ...routeDocs(D.ruleCreate) }, preHandler: w('vendors.manage') }, async (req, reply) =>
      reply.code(201).send(ok(await svc(req).createRule(callerOf(req), b<OwnershipRuleInput>(req)))),
    );
    app.patch('/vendors/ownership-rules/:id', { schema: { ...V.rulePatchSchema, ...routeDocs(D.rulePatch) }, preHandler: w('vendors.manage') }, async (req) =>
      ok(await svc(req).updateRule(callerOf(req), id(req), b<Partial<OwnershipRuleInput> & { expectedVersion: number }>(req))),
    );
    app.post('/vendors/ownership-rules/:id/submit', { schema: { ...V.ruleSubmitSchema, ...routeDocs(D.ruleSubmit) }, preHandler: w('vendors.manage') }, async (req) =>
      ok(await svc(req).submitRule(callerOf(req), id(req), b<{ expectedVersion: number }>(req).expectedVersion)),
    );

    app.get('/vendors/title-events', { schema: { ...V.titleEventsQuery, ...routeDocs(D.titleEvents) }, preHandler: r('inventory.view') }, async (req) =>
      pageBody(
        await svc(req).titleEvents(
          callerOf(req),
          {
            ...str(req, 'vendorId'),
            ...str(req, 'warehouseId'),
            ...str(req, 'kind'),
            ...str(req, 'from'),
            ...str(req, 'to'),
            ...(q(req).reviewed === undefined ? {} : { reviewed: q(req).reviewed === true }),
          },
          paging(req),
        ),
      ),
    );
    app.get('/vendors/title-events/timeline', { schema: { ...V.timelineQuery, ...routeDocs(D.timeline) }, preHandler: r('inventory.view') }, async (req) =>
      ok(await svc(req).timeline(callerOf(req), { ...str(req, 'shipmentId'), ...str(req, 'batchId') })),
    );
    app.post('/vendors/title-events/:id/review', { schema: { ...V.titleReviewSchema, ...routeDocs(D.titleReview) }, preHandler: w('vendors.manage') }, async (req) =>
      ok(await svc(req).reviewTitle(callerOf(req), id(req), b<{ remarks: string }>(req).remarks)),
    );
    app.get('/vendors/sor-returns-due', { schema: { ...V.sorDueQuery, ...routeDocs(D.sorDue) }, preHandler: r('inventory.view') }, async (req) =>
      pageBody(
        await svc(req).sorDue(
          callerOf(req),
          { ...str(req, 'vendorId'), ...str(req, 'warehouseId'), dueWithin: Number(q(req).dueWithin ?? 30) },
          paging(req),
        ),
      ),
    );
    app.post('/stock/ownership/reviews', { schema: { ...V.ownershipReviewSchema, ...routeDocs(D.ownershipReview) }, preHandler: w('vendors.manage') }, async (req, reply) =>
      reply.code(201).send(ok(await svc(req).ownershipReview(callerOf(req), b<{ warehouseId?: string; remarks: string }>(req)))),
    );

    if (aud !== 'admin') return;
    app.post('/vendors/ownership-rules/:id/approve', { schema: { ...V.ruleApproveSchema, ...routeDocs(D.ruleApprove) }, preHandler: w('vendors.approve') }, async (req) =>
      ok(await svc(req).approveRule(callerOf(req), id(req), b<{ expectedVersion: number; note?: string | null }>(req))),
    );
    app.post('/vendors/ownership-rules/:id/reject', { schema: { ...V.ruleRejectSchema, ...routeDocs(D.ruleReject) }, preHandler: w('vendors.approve') }, async (req) =>
      ok(await svc(req).rejectRule(callerOf(req), id(req), b<{ expectedVersion: number; reason: string }>(req))),
    );
  };
