import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { customer } from '../../middleware/guards.js';
import { TRACKING_DOCS } from './tracking.docs.js';
import type { AdEventInput } from './tracking.service.js';
import { eventsSchema } from './tracking.validation.js';

/** Mounted at `/ads` (gateway `/v1/ads`): app ad events. */
export const trackingRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Body: { events: AdEventInput[] } }>(
    '/events',
    {
      schema: { ...eventsSchema, ...routeDocs(TRACKING_DOCS.events) },
      // Batched by the app (≤ 50 per call); 120 calls a minute per user is far above normal.
      preHandler: customer('ads-events', 120),
    },
    async (req) =>
      ok(await req.diScope.resolve('trackingService').ingest(req.user?.id ?? '', req.body.events)),
  );
};
