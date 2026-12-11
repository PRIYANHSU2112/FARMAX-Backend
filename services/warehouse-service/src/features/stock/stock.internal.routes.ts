import { NotFoundError } from '@farmx/common/errors';
import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import type { StockSearchDocsQuery } from './stock.search.repository.js';

/**
 * D-60 `/internal/wms/*` (service-to-service, never routed by the gateway): the shared token is
 * checked in onRequest, before validation. No routes when INTERNAL_SERVICE_TOKEN is unset.
 *   GET /units/:qrCode/trace  → quality-service QR scan (batch, unit n of m, receipt, shipment)
 *   GET /batches/:batchId/stock → quality-service recall trace (D-77 W14.06: per warehouse + in transit)
 */
export const stockInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.get<{ Params: { qrCode: string } }>(
    '/units/:qrCode/trace',
    {
      schema: {
        hide: true,
        params: Joi.object({
          qrCode: Joi.string()
            .trim()
            .pattern(/^[A-Za-z0-9_.:-]{4,64}$/)
            .required(),
        }),
      },
      onRequest: [internalAuth(token)],
    },
    async (req) => {
      const trace = await req.diScope.resolve('stockQuality').unitTrace(req.params.qrCode);
      if (trace === null) throw new NotFoundError('Unit');
      return ok(trace);
    },
  );
  app.get<{ Params: { batchId: string } }>(
    '/batches/:batchId/stock',
    {
      schema: { hide: true, params: Joi.object({ batchId: Joi.string().uuid().required() }) },
      onRequest: [internalAuth(token)],
    },
    async (req) => ok(await req.diScope.resolve('quarantineRepository').batchStock(req.params.batchId)),
  );
  // D-66 search-service hydration: stock totals per warehouse × variant (`<wh>:<variant>` ids).
  const KEY = Joi.string().pattern(/^[0-9a-fA-F-]{36}:[0-9a-fA-F-]{36}$/);
  app.get<{ Querystring: StockSearchDocsQuery }>(
    '/stock/search-docs',
    {
      schema: {
        hide: true,
        querystring: Joi.object({
          kind: Joi.string().valid('stock').required(),
          ids: Joi.array().items(KEY.required()).single().min(1).max(100),
          after: KEY,
          limit: Joi.number().integer().min(1).max(200).default(200),
        }).oxor('ids', 'after'),
      },
      onRequest: [internalAuth(token)],
    },
    async (req) => ok(await req.diScope.resolve('stockSearchRepository').page(req.query)),
  );
};
