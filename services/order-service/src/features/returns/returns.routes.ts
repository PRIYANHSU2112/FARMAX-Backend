import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, rateLimit } from '../../middleware/guards.js';
import { idempotencyKeyOf } from '../../middleware/http.js';
import { actorOf } from '../audit/index.js';
import { CNR_DOCS, RETURN_DOCS } from './returns.docs.js';
import type {
  CnrCreateInput,
  CnrListQuery,
  LineQty,
  ReturnCreateInput,
  ReturnListQuery,
} from './returns.types.js';
import {
  cnrApproveSchema,
  cnrCreateSchema,
  cnrListSchema,
  cnrReasonSchema,
  cnrVersionSchema,
  noQuerySchema,
  returnApproveSchema,
  returnCloseSchema,
  returnCreateSchema,
  returnIdSchema,
  returnListSchema,
  returnReasonSchema,
  returnSettleSchema,
} from './returns.validation.js';

interface Id {
  id: string;
}
interface Versioned {
  expectedVersion: number;
}
interface WithReason extends Versioned {
  reason: string;
}

const returns = (req: FastifyRequest) => req.diScope.resolve('returnsService');
const requests = (req: FastifyRequest) => req.diScope.resolve('creditNoteRequestsService');
const WRITE = rateLimit('returns-write', 60, 60);
const guard = (key: string) => [...admin(key), WRITE];

/** `/admin/orders/returns` (W17 order side). */
export const returnsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/kpis',
    { schema: { ...noQuerySchema, ...routeDocs(RETURN_DOCS.kpis) }, preHandler: admin('returns.view') },
    async (req) => ok(await returns(req).kpis()),
  );
  app.get<{ Querystring: ReturnListQuery }>(
    '/',
    { schema: { ...returnListSchema, ...routeDocs(RETURN_DOCS.list) }, preHandler: admin('returns.view') },
    async (req) => paginated(await returns(req).list(req.query)),
  );
  app.get<{ Params: Id }>(
    '/:id',
    { schema: { ...returnIdSchema, ...routeDocs(RETURN_DOCS.detail) }, preHandler: admin('returns.view') },
    async (req) => ok(await returns(req).get(req.params.id)),
  );
  app.post<{ Body: ReturnCreateInput }>(
    '/',
    { schema: { ...returnCreateSchema, ...routeDocs(RETURN_DOCS.create) }, preHandler: guard('returns.manage') },
    async (req, reply) =>
      reply.code(201).send(ok(await returns(req).create(actorOf(req), req.body, idempotencyKeyOf(req)))),
  );
  app.post<{ Params: Id; Body: Versioned & { integrityNote?: string; note?: string } }>(
    '/:id/approve',
    { schema: { ...returnApproveSchema, ...routeDocs(RETURN_DOCS.approve) }, preHandler: guard('returns.approve') },
    async (req) => ok(await returns(req).approve(actorOf(req), req.params.id, req.body)),
  );
  app.post<{ Params: Id; Body: WithReason }>(
    '/:id/reject',
    { schema: { ...returnReasonSchema, ...routeDocs(RETURN_DOCS.reject) }, preHandler: guard('returns.approve') },
    async (req) => ok(await returns(req).close(actorOf(req), req.params.id, 'REJECTED', req.body)),
  );
  app.post<{ Params: Id; Body: WithReason }>(
    '/:id/cancel',
    { schema: { ...returnReasonSchema, ...routeDocs(RETURN_DOCS.cancel) }, preHandler: guard('returns.manage') },
    async (req) => ok(await returns(req).close(actorOf(req), req.params.id, 'CANCELLED', req.body)),
  );
  app.post<{ Params: Id; Body: WithReason & { mode: 'REFUND' | 'CREDIT_ONLY'; lines: LineQty[] } }>(
    '/:id/settle',
    { schema: { ...returnSettleSchema, ...routeDocs(RETURN_DOCS.settle) }, preHandler: guard('returns.manage') },
    async (req) => ok(await returns(req).settle(actorOf(req), req.params.id, req.body)),
  );
  app.post<{ Params: Id; Body: Versioned & { reason?: string } }>(
    '/:id/close',
    { schema: { ...returnCloseSchema, ...routeDocs(RETURN_DOCS.close) }, preHandler: guard('returns.manage') },
    async (req) => ok(await returns(req).finish(actorOf(req), req.params.id, req.body)),
  );
};

/** `/admin/invoices/credit-note-requests` (W17.09 = W20.04). */
export const creditNoteRequestRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: CnrListQuery }>(
    '/',
    { schema: { ...cnrListSchema, ...routeDocs(CNR_DOCS.list) }, preHandler: admin('invoices.view') },
    async (req) => paginated(await requests(req).list(req.query)),
  );
  app.get<{ Params: Id }>(
    '/:id',
    { schema: { ...returnIdSchema, ...routeDocs(CNR_DOCS.detail) }, preHandler: admin('invoices.view') },
    async (req) => ok(await requests(req).get(req.params.id)),
  );
  app.post<{ Body: CnrCreateInput }>(
    '/',
    { schema: { ...cnrCreateSchema, ...routeDocs(CNR_DOCS.create) }, preHandler: guard('invoices.manage') },
    async (req, reply) =>
      reply.code(201).send(ok(await requests(req).create(actorOf(req), req.body, idempotencyKeyOf(req)))),
  );
  app.post<{ Params: Id; Body: Versioned }>(
    '/:id/submit',
    { schema: { ...cnrVersionSchema, ...routeDocs(CNR_DOCS.submit) }, preHandler: guard('invoices.manage') },
    async (req) => ok(await requests(req).submit(actorOf(req), req.params.id, req.body.expectedVersion)),
  );
  app.post<{ Params: Id; Body: Versioned & { note?: string } }>(
    '/:id/approve',
    { schema: { ...cnrApproveSchema, ...routeDocs(CNR_DOCS.approve) }, preHandler: guard('invoices.approve') },
    async (req) => {
      idempotencyKeyOf(req);
      return ok(await requests(req).approve(actorOf(req), req.params.id, req.body));
    },
  );
  app.post<{ Params: Id; Body: WithReason }>(
    '/:id/reject',
    { schema: { ...cnrReasonSchema, ...routeDocs(CNR_DOCS.reject) }, preHandler: guard('invoices.approve') },
    async (req) => ok(await requests(req).close(actorOf(req), req.params.id, 'REJECTED', req.body)),
  );
  app.post<{ Params: Id; Body: WithReason }>(
    '/:id/cancel',
    { schema: { ...cnrReasonSchema, ...routeDocs(CNR_DOCS.cancel) }, preHandler: guard('invoices.manage') },
    async (req) => ok(await requests(req).close(actorOf(req), req.params.id, 'CANCELLED', req.body)),
  );
};
