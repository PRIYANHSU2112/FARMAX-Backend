import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

const idParams = { hide: true, params: Joi.object({ id: Joi.string().guid().required() }) };

/**
 * vendor-service reads (D-77 P8; service token, never routed by the gateway, not in Swagger):
 * `GET /internal/wms/title-events/:id` (event + SKU facts, money in integer paise strings) for
 * payable pricing, `GET /internal/wms/vendors/:id` (name, GSTIN) for statements,
 * `GET /internal/wms/vendors/:id/scorecard?from&to` (D-79 P4 monthly vendor scorecard rollup).
 */
export const consignmentInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const opts = { schema: idParams, onRequest: [internalAuth(token)], logLevel: 'warn' as const };
  app.get('/title-events/:id', opts, async (req) =>
    ok(await req.diScope.resolve('consignmentService').internalTitle((req.params as { id: string }).id)),
  );
  app.get('/vendors/:id', opts, async (req) =>
    ok(await req.diScope.resolve('consignmentService').internalVendor((req.params as { id: string }).id)),
  );
  app.get<{ Params: { id: string }; Querystring: { from: string; to: string } }>(
    '/vendors/:id/scorecard',
    {
      schema: {
        ...idParams,
        querystring: Joi.object({
          from: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
          to: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
        }),
      },
      onRequest: [internalAuth(token)],
      logLevel: 'warn' as const,
    },
    async (req) => ok(await req.diScope.resolve('receivingReports').vendorScorecard(req.params.id, req.query.from, req.query.to)),
  );
};
