import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { StatsRange } from '@farmx/common/stats';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  adminRead,
  historyAccess,
  searchCallerOf,
  searchRead,
  suggestRead,
  userIdOf,
} from '../../middleware/guards.js';
import { SEARCH_DOCS as D } from './search.docs.js';
import type { SearchInput } from './search.service.js';
import * as V from './search.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('searchService');

/** `/search` (gateway `/v1/search`): customer app, admin panel and anonymous visitors. */
export const searchRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: SearchInput }>(
    '/search',
    { schema: { ...V.searchSchema, ...routeDocs(D.search) }, preHandler: searchRead },
    async (req) => ok(await svc(req).search(searchCallerOf(req), req.query)),
  );
  app.get<{ Querystring: { q: string } }>(
    '/search/suggest',
    { schema: { ...V.suggestSchema, ...routeDocs(D.suggest) }, preHandler: suggestRead },
    async (req) => ok(await svc(req).suggest(searchCallerOf(req), req.query)),
  );
  app.get(
    '/search/history',
    { schema: routeDocs(D.history), preHandler: historyAccess },
    async (req) => ok(await svc(req).history(userIdOf(req))),
  );
  app.delete(
    '/search/history',
    { schema: routeDocs(D.clearHistory), preHandler: historyAccess },
    async (req) => ok(await svc(req).clearHistory(userIdOf(req))),
  );
};

/** `/admin/search/analytics` (GLOBAL `search.admin`). */
export const searchAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: StatsRange }>(
    '/analytics',
    {
      schema: { ...V.analyticsSchema, ...routeDocs(D.analytics) },
      preHandler: adminRead('search.admin'),
    },
    async (req) => ok(await svc(req).analytics(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/metrics',
    {
      schema: { ...V.analyticsSchema, ...routeDocs(D.metrics) },
      preHandler: adminRead('catalogue.view'),
    },
    async (req) => ok(await req.diScope.resolve('searchMetrics').liquidity(req.query)),
  );
};
