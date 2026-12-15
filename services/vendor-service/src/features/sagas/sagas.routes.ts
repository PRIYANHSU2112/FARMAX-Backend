import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, docOf } from '../../docs/shared.js';
import { admin, adminWrite, callerOf } from '../../middleware/guards.js';
import { ID, PAGE, REASON, idParams } from '../../middleware/http.js';
import { pageOf } from '../../shared/helpers.js';

const id = Joi.string().guid();
const step = Joi.object({ step: Joi.number().integer(), name: Joi.string(), status: Joi.string().valid('PENDING', 'DONE', 'FAILED', 'UNDONE', 'SKIPPED'), attempts: Joi.number().integer(), lastError: Joi.string().allow(null), result: Joi.object().allow(null), doneAt: Joi.date().iso().allow(null) });
export const sagaSchema = Joi.object({
  id,
  kind: Joi.string().valid('APPLICATION', 'ADVERTISER_LINK', 'INVITE'),
  sourceId: id,
  runNo: Joi.number().integer(),
  status: Joi.string().valid('RUNNING', 'DONE', 'NEEDS_ATTENTION', 'ROLLED_BACK'),
  vendorId: id.allow(null),
  input: Joi.object(),
  startedBy: id.allow(null),
  lastError: Joi.string().allow(null),
  finishedAt: Joi.date().iso().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.date().iso(),
  steps: Joi.array().items(step),
}).meta({ className: 'VendorSaga' });

const doc = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const D = {
  list: doc('Saga queue', 'Approval, advertiser-link and invite runs. NEEDS_ATTENTION = a step failed 5 times or was refused: Retry or Roll back.', 'vendors.onboard', Joi.array().items(sagaSchema), { paginated: true }),
  get: doc('Get a saga', 'With its steps (status, attempts, last error, result).', 'vendors.onboard', sagaSchema, { errors: [404] }),
  retry: doc('Retry a saga', 'NEEDS_ATTENTION → RUNNING; the failed step starts again. Reason audited.', 'vendors.onboard', sagaSchema, { write: true }),
  rollBack: doc(
    'Roll back a saga',
    'Undoes the done steps in reverse — only what this saga created (a picked warehouse vendor is never deactivated; nothing is deleted). An approval goes back to IN_REVIEW. 409 ROLLBACK_FAILED keeps it NEEDS_ATTENTION.',
    'vendors.onboard',
    sagaSchema,
    { write: true },
  ),
};

const svc = (req: FastifyRequest) => req.diScope.resolve('sagasService');

/** `/admin/vendors/sagas`. */
export const sagasAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { status?: string; kind?: string; sourceId?: string; cursor?: string; limit: number } }>(
    '/',
    {
      schema: {
        querystring: Joi.object({ status: Joi.string().valid('RUNNING', 'DONE', 'NEEDS_ATTENTION', 'ROLLED_BACK'), kind: Joi.string().valid('APPLICATION', 'ADVERTISER_LINK', 'INVITE'), sourceId: ID, ...PAGE }),
        ...routeDocs(D.list),
      },
      preHandler: admin('vendors.onboard'),
    },
    async (req) => paginated(pageOf(await svc(req).list(req.query), req.query.limit)),
  );
  app.get<{ Params: { id: string } }>('/:id', { schema: { ...idParams, ...routeDocs(D.get) }, preHandler: admin('vendors.onboard') }, async (req) => ok(await svc(req).get(req.params.id)));
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/:id/retry',
    { schema: { ...idParams, body: Joi.object({ reason: REASON.required() }), ...routeDocs(D.retry) }, preHandler: adminWrite('vendors.onboard') },
    async (req) => ok(await svc(req).retry(callerOf(req), req.params.id, req.body.reason)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/:id/roll-back',
    { schema: { ...idParams, body: Joi.object({ reason: REASON.required() }), ...routeDocs(D.rollBack) }, preHandler: adminWrite('vendors.onboard') },
    async (req) => ok(await svc(req).rollback(callerOf(req), req.params.id, req.body.reason)),
  );
};
