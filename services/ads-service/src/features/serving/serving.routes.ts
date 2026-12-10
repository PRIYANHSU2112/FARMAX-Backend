import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { customer } from '../../middleware/guards.js';
import { SERVING_DOCS } from './serving.docs.js';
import type { ServeQuery } from './serving.service.js';
import { serveSchema } from './serving.validation.js';

/** `/ads/serve` (gateway `/v1/ads/serve`): the app, and user-service home with the caller's token. */
export const servingRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: ServeQuery }>(
    '/serve',
    {
      schema: { ...serveSchema, ...routeDocs(SERVING_DOCS.serve) },
      // A screen asks once per open; 240 a minute per user covers fast scrolling.
      preHandler: customer('ads-serve', 240),
    },
    async (req) =>
      ok(await req.diScope.resolve('servingService').serve(req.user?.id ?? '', req.query)),
  );
};
