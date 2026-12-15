import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, AUTH_VENDOR, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';
import { admin, adminWrite, callerOf, vendor, vendorCallerOf } from '../../middleware/guards.js';
import { ID, PAGE, REASON } from '../../middleware/http.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('scorecardService');
const MONTH = Joi.string().pattern(/^\d{4}-(0[1-9]|1[0-2])$/).messages({ 'string.pattern.base': 'must be YYYY-MM' });
const GRADE = Joi.string().valid('A', 'B', 'C', 'D');

const staff = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);
const measure = Joi.object({
  key: Joi.string(),
  label: Joi.string(),
  value: Joi.number().allow(null).description('null = nothing to measure that month'),
  target: Joi.number(),
  unit: Joi.string(),
  higherIsBetter: Joi.boolean(),
});
const D = {
  list: staff('Vendor scorecards', 'One month (YYYY-MM): score, grade and the 7 measures per vendor.', 'vendors.view', Joi.object({ vendorId: Joi.string(), month: Joi.string(), score: Joi.number().allow(null), grade: GRADE.allow(null), measures: Joi.array().items(measure), computedAt: Joi.date() }), { paginated: true }),
  rerun: staff('Re-run the scorecard', 'Recompute one month for one vendor (or all ACTIVE vendors). The monthly job does this on the 1st for the previous month.', 'vendors.manage', Joi.object({ vendors: Joi.number(), score: Joi.number().allow(null), grade: GRADE.allow(null) }), { write: true }),
  vendor: vdoc(
    'Scorecard (#108)',
    'The latest month: 7 measures with target and a six-month trend (oldest first; null = no data), score 0–100, grade A–D and recommended actions. `period` null until the first monthly rollup.',
    'vendor_portal.view',
    Joi.object({
      period: Joi.string().allow(null).example('Nov 2026'),
      month: Joi.string().allow(null),
      grade: GRADE.allow(null),
      score: Joi.number().allow(null),
      measures: Joi.array().items(measure.keys({ trend: Joi.array().items(Joi.number().allow(null)) })),
      actions: Joi.array().items(Joi.object({ actionId: Joi.string(), measure: Joi.string(), action: Joi.string(), impact: Joi.string(), link: Joi.string().allow(null) })),
    }),
    { errors: [403] },
  ),
};

/** Mounted at `/admin/vendors/scorecards`. */
export const scorecardAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { month: string; grade?: string; cursor?: string; limit: number } }>(
    '/',
    { schema: { querystring: Joi.object({ month: MONTH.required(), grade: GRADE, ...PAGE, cursor: ID }), ...routeDocs(D.list) }, preHandler: admin('vendors.view') },
    async (req) => paginated(await svc(req).list(req.query)),
  );
  app.post<{ Body: { month: string; vendorId?: string; reason: string } }>(
    '/rerun',
    { schema: { body: Joi.object({ month: MONTH.required(), vendorId: ID, reason: REASON.required() }), ...routeDocs(D.rerun) }, preHandler: adminWrite('vendors.manage') },
    async (req) => ok(await svc(req).rerun(callerOf(req), req.body)),
  );
};

/** Mounted at `/vendor/scorecard`. */
export const scorecardVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { schema: routeDocs(D.vendor), preHandler: vendor('vendor_portal.view') }, async (req) => ok(await svc(req).vendorScorecard(vendorCallerOf(req))));
};
