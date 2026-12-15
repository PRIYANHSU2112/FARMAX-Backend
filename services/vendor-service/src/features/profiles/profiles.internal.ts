import { NotFoundError } from '@farmx/common/errors';
import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

/**
 * `/internal/vendor-profiles` (never routed by the gateway). D-79 P9: owner services without a
 * vendor copy (call-service) ask whether a grant's vendor exists and is ACTIVE (403
 * VENDOR_NOT_LINKED / VENDOR_INACTIVE instead of an empty list).
 */
export const profilesInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.get<{ Params: { id: string } }>(
    '/:id/scope',
    { schema: { hide: true, params: Joi.object({ id: Joi.string().guid().required() }) }, onRequest: [internalAuth(token)], logLevel: 'warn' },
    async (req) => {
      const row = await req.diScope.resolve('profilesRepository').scope(req.params.id);
      if (row === null) throw new NotFoundError('Vendor');
      return ok(row);
    },
  );
};
