import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

/**
 * D-75 W11.13 `/internal/notifications/*` (service token, hidden from Swagger): warehouse-service
 * shows the messages a buyer got about a shipment's order. Text is masked.
 */
export const internalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.get(
    '/by-entity',
    {
      schema: {
        hide: true,
        querystring: Joi.object({
          entityType: Joi.string().trim().max(30).required(),
          entityId: Joi.string().trim().max(64).required(),
        }),
      },
      onRequest: [internalAuth(token)],
      logLevel: 'warn',
    },
    async (req) => {
      const q = req.query as { entityType: string; entityId: string };
      return ok(
        await req.diScope.resolve('notificationsAdminService').byEntity(q.entityType, q.entityId),
      );
    },
  );
};
