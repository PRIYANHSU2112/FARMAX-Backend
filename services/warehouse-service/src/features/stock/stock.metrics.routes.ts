import { istMonth, monthQuery } from '@farmx/common/metrics';
import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { audRead } from '../../middleware/guards.js';
import { STOCK_METRICS_DOCS as D } from './stock.metrics.docs.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('stockMetrics');
const range = { querystring: statsQuery() };

/** D-76 admin metrics (`/admin/wms/metrics/*`): aggregates only, each under its section's GLOBAL key. */
export const stockMetricsRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/stock-risk',
    {
      schema: { ...range, ...routeDocs(D.stockRisk) },
      preHandler: audRead('admin', 'inventory.view'),
    },
    async (req) => ok(await svc(req).stockRisk(req.query as StatsRange)),
  );
  app.get(
    '/write-off',
    {
      schema: { ...range, ...routeDocs(D.writeOff) },
      preHandler: audRead('admin', 'reports.view'),
    },
    async (req) => ok(await svc(req).writeOff(req.query as StatsRange)),
  );
  app.get(
    '/vendors',
    {
      schema: { querystring: monthQuery(), ...routeDocs(D.vendors) },
      preHandler: audRead('admin', 'vendors.view'),
    },
    async (req) =>
      ok(await svc(req).vendors((req.query as { month?: string }).month ?? istMonth())),
  );
  app.get(
    '/depth',
    { schema: routeDocs(D.depth), preHandler: audRead('admin', 'catalogue.view') },
    async (req) => ok(await svc(req).depth()),
  );
};
