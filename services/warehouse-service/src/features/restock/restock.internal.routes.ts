import { internalAuth } from '@farmx/common/middleware';
import { ok, paginated } from '@farmx/common/response';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import type { RequestInput } from './restock.service.js';
import * as V from './restock.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('restockService');

/**
 * D-79 P6 `/internal/wms/vendor-pos/*` for vendor-service (service token; never routed by the
 * gateway, not in Swagger): the PO draft made from an accepted vendor quotation, and the vendor's
 * own POs (vendor-service passes the caller's vendorId; another vendor's PO is 404).
 */
export const restockInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const opts = (schema: object) => ({ schema: { hide: true, ...schema }, onRequest: [internalAuth(token)] });
  app.put<{ Params: { sourceRef: string }; Body: RequestInput & { createdBy: string } }>(
    '/vendor-pos/by-source/:sourceRef',
    opts(V.fromSourceSchema),
    async (req) => {
      const { createdBy, ...input } = req.body;
      return ok(await svc(req).createFromSource(input, req.params.sourceRef, createdBy, req.id));
    },
  );
  app.get<{ Querystring: { vendorId: string; limit: number; cursor?: string; status?: string } }>(
    '/vendor-pos',
    opts(V.vendorPosQuery),
    async (req) => {
      const { vendorId, ...q } = req.query;
      return paginated(await svc(req).vendorPos(vendorId, q));
    },
  );
  app.get<{ Params: { id: string }; Querystring: { vendorId: string } }>(
    '/vendor-pos/:id',
    opts(V.vendorPoQuery),
    async (req) => ok(await svc(req).vendorPo(req.query.vendorId, req.params.id)),
  );
};
