import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { rateLimit } from '../../middleware/guards.js';
import { DELIVERY_DOCS } from './delivery.docs.js';
import { checkQuery } from './delivery.validation.js';

/** Public `/delivery/check` (D-80). */
export const deliveryRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { pin: string; variantId?: string } }>(
    '/check',
    {
      schema: { ...checkQuery, ...routeDocs(DELIVERY_DOCS.check) },
      preHandler: [rateLimit('delivery-check', 60, 60)],
    },
    async (req) =>
      ok(await req.diScope.resolve('deliveryService').check(req.query.pin, req.query.variantId)),
  );
};
