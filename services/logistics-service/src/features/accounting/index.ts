// Public API of the accounting feature (D-84: what accounting-service reads from logistics-service).
import { type FeedQuery, feedPage, feedPosition, feedQuery } from '@farmx/common/feeds';
import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import { defineModule } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

/** Mounted at `/internal/logistics/accounting` (service token; never routed by the gateway; not in Swagger). */
const accountingInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.get<{ Querystring: FeedQuery }>(
    '/statements',
    {
      schema: { hide: true, querystring: feedQuery },
      onRequest: [internalAuth(token)],
      logLevel: 'warn',
    },
    async (req) =>
      ok(
        feedPage(
          await req.diScope
            .resolve('statementsService')
            .accountingFeed(feedPosition(req.query.after), req.query.limit),
        ),
      ),
  );
  app.get(
    '/balances',
    { schema: { hide: true }, onRequest: [internalAuth(token)], logLevel: 'warn' },
    async (req) =>
      ok(
        (await req.diScope.resolve('statementsRepository').balances()).map((b) => ({
          driverId: b.driverId,
          duePaise: Number(b.duePaise),
        })),
      ),
  );
};

export const accountingInternalModule = defineModule({
  name: 'accounting-internal',
  prefix: '/internal/logistics/accounting',
  routes: accountingInternalRoutes,
});
