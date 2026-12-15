import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import type { CreatePromotionInput } from './promotions.types.js';
import { bySourceSchema, sourceStatusSchema, sourceUsageSchema } from './promotions.validation.js';

/**
 * D-79 P8 `/internal/promotions` (service token; never routed by the gateway; not in Swagger):
 * vendor-service creates / pauses / ends the promotion of an approved liquidation programme and
 * reads its units sold. The acting staff user is passed for the audit row.
 */
export const promotionsInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const guard = internalAuth(token);
  const svc = (req: FastifyRequest) => req.diScope.resolve('promotionsService');
  const actor = (req: FastifyRequest, userId: string) => ({
    userId,
    ip: req.ip,
    requestId: req.id,
  });
  app.put<{
    Params: { sourceRef: string };
    Body: { actorUserId: string; activate: boolean; promotion: CreatePromotionInput };
  }>(
    '/by-source/:sourceRef',
    { schema: { hide: true, ...bySourceSchema }, onRequest: [guard], logLevel: 'warn' },
    async (req) =>
      ok(
        await svc(req).upsertBySource(
          actor(req, req.body.actorUserId),
          req.params.sourceRef,
          req.body.promotion,
          req.body.activate,
        ),
      ),
  );
  app.post<{
    Params: { sourceRef: string };
    Body: { actorUserId: string; to: 'ACTIVE' | 'PAUSED' | 'ARCHIVED'; reason: string };
  }>(
    '/by-source/:sourceRef/status',
    { schema: { hide: true, ...sourceStatusSchema }, onRequest: [guard], logLevel: 'warn' },
    async (req) =>
      ok(
        await svc(req).statusBySource(actor(req, req.body.actorUserId), req.params.sourceRef, {
          to: req.body.to,
          reason: req.body.reason,
        }),
      ),
  );
  app.post<{ Body: { sourceRefs: string[] } }>(
    '/usage',
    { schema: { hide: true, ...sourceUsageSchema }, onRequest: [guard], logLevel: 'warn' },
    async (req) => ok(await svc(req).usageBySource(req.body.sourceRefs)),
  );
};
