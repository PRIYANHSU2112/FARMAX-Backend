import { ok, paginated } from '@farmx/common/response';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin } from '../../middleware/guards.js';
import type { InsightFilter } from '../bookings/index.js';
import { INSIGHT_DOCS } from './insights.docs.js';
import type { Range } from './insights.service.js';
import { healthSchema, rangeSchema, resultsSchema } from './insights.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('insightsService');
const view = admin('ads.view');

/** Mounted at `/admin/ads` (gateway `/v1/admin/ads`). Staff. */
export const insightsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: Range }>(
    '/bookings/stats',
    { schema: { ...rangeSchema, ...routeDocs(INSIGHT_DOCS.bookingStats) }, preHandler: view },
    async (req) => ok(await svc(req).bookingStats(req.query)),
  );
  app.get<{ Querystring: Range }>(
    '/wallets/stats',
    { schema: { ...rangeSchema, ...routeDocs(INSIGHT_DOCS.walletStats) }, preHandler: view },
    async (req) => ok(await svc(req).walletStats(req.query)),
  );
  app.get<{
    Querystring: Range & {
      advertiserId?: string;
      placementCode?: string;
      cursor?: string;
      limit: number;
    };
  }>(
    '/results',
    { schema: { ...resultsSchema, ...routeDocs(INSIGHT_DOCS.results) }, preHandler: view },
    async (req) => paginated(await svc(req).results(req.query)),
  );
  app.get<{ Querystring: Range }>(
    '/insights/revenue',
    { schema: { ...rangeSchema, ...routeDocs(INSIGHT_DOCS.revenue) }, preHandler: view },
    async (req) => ok(await svc(req).revenue(req.query)),
  );
  app.get<{ Querystring: Range & InsightFilter }>(
    '/insights/health',
    { schema: { ...healthSchema, ...routeDocs(INSIGHT_DOCS.health) }, preHandler: view },
    async (req) => ok(await svc(req).health(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/metrics',
    { schema: { querystring: statsQuery(), ...routeDocs(INSIGHT_DOCS.metrics) }, preHandler: view },
    async (req) => ok(await svc(req).metrics(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/metrics/revenue',
    {
      schema: { querystring: statsQuery(), ...routeDocs(INSIGHT_DOCS.netRevenue) },
      preHandler: admin('reports.view'),
    },
    async (req) => ok(await svc(req).netRevenue(req.query)),
  );
};
