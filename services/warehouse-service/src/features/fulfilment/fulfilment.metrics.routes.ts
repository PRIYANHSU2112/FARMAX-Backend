import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { audRead } from '../../middleware/guards.js';
import { FULFILMENT_METRICS_DOCS as D } from './fulfilment.metrics.docs.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('fulfilmentMetrics');
const range = { querystring: statsQuery() };

/** D-76 admin metrics (`/admin/wms/metrics/*`): aggregates only, GLOBAL `reports.view`. */
export const fulfilmentMetricsRoutes: FastifyPluginAsync = async (app) => {
  const r = audRead('admin', 'reports.view');
  app.get(
    '/fulfilment',
    { schema: { ...range, ...routeDocs(D.fulfilment) }, preHandler: r },
    async (req) => ok(await svc(req).fulfilment(req.query as StatsRange)),
  );
  app.get(
    '/delivery-cost',
    { schema: { ...range, ...routeDocs(D.deliveryCost) }, preHandler: r },
    async (req) => ok(await svc(req).deliveryCost(req.query as StatsRange)),
  );
  app.get('/nodes', { schema: { ...range, ...routeDocs(D.nodes) }, preHandler: r }, async (req) =>
    ok(await svc(req).nodes(req.query as StatsRange)),
  );
  app.get(
    '/coa',
    {
      schema: { ...range, ...routeDocs(D.coa) },
      preHandler: audRead('admin', 'traceability.coa_view'),
    },
    async (req) => ok(await svc(req).coa(req.query as StatsRange)),
  );
};
