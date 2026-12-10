import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { rateLimit, vendor, vendorOf } from '../../middleware/guards.js';
import { AUDIENCE_DOCS } from './audiences.docs.js';
import type { EstimateInput } from './audiences.service.js';
import { estimateSchema } from './audiences.validation.js';

/** Mounted at `/vendor/ads`: territories, audience estimate, recent audiences. */
export const audiencesVendorRoutes: FastifyPluginAsync = async (app) => {
  const view = vendor('vendor_ads.view');
  app.get(
    '/territories',
    { schema: routeDocs(AUDIENCE_DOCS.territories), preHandler: view },
    async (req) => ok(await req.diScope.resolve('audiencesService').territories()),
  );
  app.post<{ Body: EstimateInput }>(
    '/audience/estimate',
    {
      schema: { ...estimateSchema, ...routeDocs(AUDIENCE_DOCS.estimate) },
      // Every slider move asks; 120 a minute per user keeps farm-service safe.
      preHandler: [...view, rateLimit('audience-estimate', 120, 60)],
    },
    async (req) =>
      ok(await req.diScope.resolve('audiencesService').estimate(vendorOf(req), req.body)),
  );
  app.get(
    '/audiences/recent',
    { schema: routeDocs(AUDIENCE_DOCS.recent), preHandler: view },
    async (req) => ok(await req.diScope.resolve('audiencesService').recent(vendorOf(req))),
  );
};
