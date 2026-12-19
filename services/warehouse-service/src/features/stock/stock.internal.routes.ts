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
    async (req) =>
      ok(await req.diScope.resolve('quarantineRepository').batchStock(req.params.batchId)),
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

  // ── D-79 vendor master for vendor-service (sagas, backfill) ──
  const guard = [internalAuth(token)];
  const ven = () => app.diContainer.resolve('stockVendors');
  const ACTOR = Joi.string().guid().allow(null).default(null);
  app.get<{ Querystring: { cursor?: string; limit: number } }>(
    '/vendors',
    {
      schema: {
        hide: true,
        querystring: Joi.object({
          cursor: Joi.string().guid(),
          limit: Joi.number().integer().min(1).max(500).default(200),
        }),
      },
      onRequest: guard,
    },
    async (req) => {
      const p = await ven().page(req.query.cursor, req.query.limit);
      return { success: true, data: p.items, meta: { nextCursor: p.nextCursor, limit: p.limit } };
    },
  );
  app.put<{
    Params: { key: string };
    Body: {
      name: string;
      gstin: string | null;
      phone: string | null;
      email: string | null;
      actorUserId: string | null;
    };
  }>(
    '/vendors/by-source/:key',
    {
      schema: {
        hide: true,
        params: Joi.object({
          key: Joi.string()
            .pattern(/^(app|adv):[0-9a-f-]{36}$/)
            .required(),
        }),
        body: Joi.object({
          name: Joi.string().trim().min(2).max(120).required(),
          gstin: Joi.string().trim().uppercase().max(15).allow(null).default(null),
          phone: Joi.string().trim().max(16).allow(null).default(null),
          email: Joi.string().trim().max(254).allow(null).default(null),
          actorUserId: ACTOR,
        }),
      },
      onRequest: guard,
    },
    async (req) => ok(await ven().upsertBySource(req.params.key, req.body)),
  );
  app.post<{ Params: { id: string }; Body: { sourceKey: string; actorUserId: string | null } }>(
    '/vendors/:id/deactivate',
    {
      schema: {
        hide: true,
        params: Joi.object({ id: Joi.string().guid().required() }),
        body: Joi.object({ sourceKey: Joi.string().max(60).required(), actorUserId: ACTOR }),
      },
      onRequest: guard,
    },
    async (req) =>
      ok(await ven().deactivateBySource(req.params.id, req.body.sourceKey, req.body.actorUserId)),
  );
  app.post<{ Body: { vendorIds: string[] } }>(
    '/vendors/supply-resend',
    {
      schema: {
        hide: true,
        body: Joi.object({
          vendorIds: Joi.array().items(Joi.string().guid()).min(1).max(500).required(),
        }),
      },
      onRequest: guard,
    },
    async (req) => ok(await ven().resendSupply(req.body.vendorIds)),
  );
};
