import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, docOf } from '../../docs/shared.js';
import { admin, adminWrite, callerOf } from '../../middleware/guards.js';
import { EXPECTED_VERSION, ID, PAGE, REASON, idParams } from '../../middleware/http.js';
import { pageOf } from '../../shared/helpers.js';

const KINDS = [
  'DUPLICATE_GSTIN',
  'LICENCE_ENTRY',
  'LICENCE_REENTRY',
  'LICENCE_RENEWAL',
  'REGISTRY_CHECK',
  'AGREEMENT_COUNTERSIGN',
  'AGREEMENT_DECLINED',
  // Only on tasks from before D-84: an invoice no longer holds a payout run.
  'HELD_RUNS',
  'INVOICE_RECOVERY',
  'OTP_CAP_ALERT',
  'ERASURE_FILES',
  'PRODUCT_INFO_REVIEW',
  'CATALOGUE_CORRECTION',
] as const;
const task = Joi.object({
  id: Joi.string().guid(),
  kind: Joi.string(),
  vendorId: Joi.string().guid().allow(null),
  refId: Joi.string().allow(null),
  status: Joi.string().valid('OPEN', 'DONE', 'DISMISSED'),
  title: Joi.string(),
  payload: Joi.object(),
  dueOn: Joi.date().iso().allow(null),
  doneBy: Joi.string().guid().allow(null),
  doneAt: Joi.date().iso().allow(null),
  note: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.date().iso(),
}).meta({ className: 'VendorTask' });

const doc = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const D = {
  list: doc('Vendor tasks', `Staff work items: ${KINDS.join(', ')}. Tasks never act by themselves.`, 'vendors.view', Joi.array().items(task), { paginated: true }),
  close: doc('Close a task', 'DONE (work finished) or DISMISSED, with a note (audited). 409 VERSION_CONFLICT / BAD_STATUS.', 'vendors.update', task, { write: true }),
};
const svc = (req: FastifyRequest) => req.diScope.resolve('tasksService');

/** `/admin/vendors/tasks`. */
export const tasksAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { kind?: string; status?: string; vendorId?: string; cursor?: string; limit: number } }>(
    '/',
    { schema: { querystring: Joi.object({ kind: Joi.string().valid(...KINDS), status: Joi.string().valid('OPEN', 'DONE', 'DISMISSED'), vendorId: ID, ...PAGE }), ...routeDocs(D.list) }, preHandler: admin('vendors.view') },
    async (req) => paginated(pageOf(await svc(req).list(req.query), req.query.limit)),
  );
  app.post<{ Params: { id: string }; Body: { status: 'DONE' | 'DISMISSED'; version: number; note: string } }>(
    '/:id/close',
    { schema: { ...idParams, body: Joi.object({ status: Joi.string().valid('DONE', 'DISMISSED').required(), version: EXPECTED_VERSION, note: REASON.required() }), ...routeDocs(D.close) }, preHandler: adminWrite('vendors.update') },
    async (req) => ok(await svc(req).close(callerOf(req), req.params.id, req.body)),
  );
};
