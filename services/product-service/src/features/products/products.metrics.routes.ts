import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { admin, idempotent } from '../../middleware/guards.js';
import { REASON, ifMatch, withVersion } from '../../middleware/http.js';
import { actorOf } from '../audit/index.js';
import { PRODUCT_METRICS_DOCS as D } from './products.metrics.docs.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('productMetrics');
const TARGET = Joi.number().integer().min(0).max(10_000_000).allow(null).required();
const targetsBody = Joi.object({ skuTarget: TARGET, brandTarget: TARGET, reason: REASON });

interface TargetsBody {
  skuTarget: number | null;
  brandTarget: number | null;
  reason: string;
}

/** D-76 catalogue metrics, mounted at `/admin/catalog/metrics` (gateway `/v1/admin/catalog/metrics`). */
export const productsMetricsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: StatsRange }>(
    '/',
    {
      schema: { querystring: statsQuery(), ...routeDocs(D.catalogue) },
      preHandler: admin('catalogue.view'),
    },
    async (req) => ok(await svc(req).catalogue(req.query)),
  );
  app.get(
    '/targets',
    { schema: routeDocs(D.targets), preHandler: admin('catalogue.manage') },
    async (req, reply) => ok(withVersion(reply, await svc(req).targets())),
  );
  app.put<{ Body: TargetsBody }>(
    '/targets',
    {
      schema: { body: targetsBody, ...routeDocs(D.setTargets) },
      preHandler: admin('catalogue.manage'),
    },
    async (req, reply) => {
      const result = await idempotent(req, async () => {
        const view = await svc(req).setTargets(req.body, ifMatch(req), actorOf(req));
        void reply.header('etag', `"${String(view.version)}"`);
        return { status: 200, body: ok(view) };
      });
      return reply.code(result.status).send(result.body);
    },
  );
};
