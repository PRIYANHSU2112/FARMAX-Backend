import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { ID } from '../../middleware/http.js';
import type { UrgentPushInput } from './notifications.urgent.js';

/** D-81 urgent lane: only the apps that ring today. */
const urgentSchema = Joi.object({
  userIds: Joi.array().items(ID.required()).min(1).max(10).unique().required(),
  app: Joi.string().valid('VET', 'CUSTOMER').required(),
  type: Joi.string()
    .pattern(/^[a-z]+(\.[a-z_]+){1,3}$/)
    .max(60)
    .required(),
  data: Joi.object()
    .pattern(/^[A-Za-z][A-Za-z0-9_]{0,39}$/, Joi.string().max(300))
    .max(20)
    .default({}),
  ttlSeconds: Joi.number().integer().min(5).max(300).required(),
  collapseKey: Joi.string()
    .pattern(/^[A-Za-z0-9._-]{1,64}$/)
    .required(),
  idempotencyKey: Joi.string()
    .pattern(/^[A-Za-z0-9._-]{8,100}$/)
    .required(),
});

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
  // D-81: call rings / cancels and new instant requests (vet-service). 202 = queued.
  app.post(
    '/push/urgent',
    {
      schema: { hide: true, body: urgentSchema },
      onRequest: [internalAuth(token)],
      logLevel: 'warn',
    },
    async (req, reply) => {
      const queued = await req.diScope
        .resolve('urgentPushService')
        .enqueue(req.body as UrgentPushInput);
      return reply.code(202).send(ok(queued));
    },
  );
};
