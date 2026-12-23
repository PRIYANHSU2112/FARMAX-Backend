import { type FeedQuery, feedPage, feedPosition, feedQuery } from '@farmx/common/feeds';
import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

/**
 * D-84 accounting-service reads (service token, never routed by the gateway, not in Swagger):
 * feeds in change order (shipments that left, vendor master), the warehouses with their GSTIN, and the
 * month-end list with "Run now".
 */
export const accountingInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const onRequest = [internalAuth(token)];
  const repo = (req: FastifyRequest) => req.diScope.resolve('accountingRepository');
  const feed = (
    path: string,
    read: (req: FastifyRequest, q: FeedQuery) => Promise<{ id: string; updatedAt: Date }[]>,
  ) =>
    app.get<{ Querystring: FeedQuery }>(
      `/${path}`,
      { schema: { hide: true, querystring: feedQuery }, onRequest, logLevel: 'warn' },
      async (req) => ok(feedPage(await read(req, req.query))),
    );

  feed('dispatches', (req, q) => repo(req).dispatches(feedPosition(q.after), q.limit));
  feed('vendors', (req, q) => repo(req).vendorMaster(feedPosition(q.after), q.limit));
  app.get<{ Querystring: { ids?: string } }>(
    '/vendor-skus',
    {
      schema: { hide: true, querystring: Joi.object({ ids: Joi.string().max(4_000) }) },
      onRequest,
      logLevel: 'warn',
    },
    async (req) => ok(await repo(req).vendorSkus(req.query.ids?.split(','))),
  );
  app.get('/warehouses', { schema: { hide: true }, onRequest, logLevel: 'warn' }, async (req) =>
    ok(
      (await req.diScope.resolve('warehousesService').visible('ALL')).map((w) => ({
        id: w.id,
        code: w.code,
        name: w.name,
        gstin: w.gstin,
        stateCode: w.stateCode,
      })),
    ),
  );
  app.get('/month-end', { schema: { hide: true }, onRequest, logLevel: 'warn' }, async (req) =>
    ok(await req.diScope.resolve('fulfilmentMonthEnd').pending()),
  );
  app.post<{ Body: { warehouseId?: string } }>(
    '/month-end/run',
    {
      schema: { hide: true, body: Joi.object({ warehouseId: Joi.string().guid() }).default({}) },
      onRequest,
    },
    async (req) =>
      ok(await req.diScope.resolve('fulfilmentMonthEnd').run(new Date(), req.body.warehouseId)),
  );
};
