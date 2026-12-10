import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { globalRead } from '../../middleware/guards.js';
import { METRICS_DOCS as D } from './metrics.docs.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('metricsService');
const range = { querystring: statsQuery() };

/** D-76 admin metrics (`/admin/logistics/metrics/*`): aggregates only, GLOBAL keys. */
export const metricsRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/cold-chain',
    { schema: { ...range, ...routeDocs(D.coldChain) }, preHandler: globalRead('cold_chain.view') },
    async (req) => ok(await svc(req).coldChain(req.query as StatsRange)),
  );
  app.get(
    '/delivery-cost',
    { schema: { ...range, ...routeDocs(D.deliveryCost) }, preHandler: globalRead('reports.view') },
    async (req) => ok(await svc(req).deliveryCost(req.query as StatsRange)),
  );
};
