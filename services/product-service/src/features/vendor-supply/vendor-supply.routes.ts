import { internalAuth } from '@farmx/common/middleware';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import { toPage } from '@farmx/database';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { admin } from '../../middleware/guards.js';
import { ID, PAGE } from '../../middleware/http.js';
import { actorOf } from '../audit/index.js';
import { LISTING_DOCS as D } from './vendor-supply.docs.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('vendorSupplyService');
const NOTE = Joi.string().trim().min(3).max(500).required();

/** Mounted at `/admin/catalog/listing-suspensions` (gateway `/v1/admin/catalog/listing-suspensions`). */
export const listingSuspensionRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { variantId?: string; reason?: string; open?: boolean; cursor?: string; limit: number } }>(
    '/',
    {
      schema: {
        querystring: Joi.object({ variantId: ID, reason: Joi.string().valid('LICENCE_UNCOVERED', 'STAFF'), open: Joi.boolean(), ...PAGE }),
        ...routeDocs(D.list),
      },
      preHandler: admin('catalogue.view'),
    },
    async (req) => paginated(toPage(await svc(req).list(req.query), req.query.limit)),
  );
  app.post<{ Body: { variantId: string; ref: string; note: string } }>(
    '/',
    {
      schema: { body: Joi.object({ variantId: ID.required(), ref: Joi.string().trim().min(2).max(64).required(), note: NOTE }), ...routeDocs(D.suspend) },
      preHandler: admin('catalogue.publish'),
    },
    async (req, reply) => reply.code(201).send(ok(await svc(req).suspend(actorOf(req), req.body))),
  );
  app.post<{ Params: { id: string }; Body: { note: string } }>(
    '/:id/lift',
    { schema: { params: Joi.object({ id: ID.required() }), body: Joi.object({ note: NOTE }), ...routeDocs(D.lift) }, preHandler: admin('catalogue.publish') },
    async (req) => ok(await svc(req).lift(actorOf(req), req.params.id, req.body.note)),
  );
};

/**
 * D-79 P4, mounted at `/internal/products/vendor-supply` (vendor-service licence centre #109; service
 * token, never routed by the gateway, hidden from docs).
 *   GET /:vendorId/dependents?categoryIds=…   listings, at risk and suspended per category
 */
export const vendorSupplyInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.get<{ Params: { vendorId: string }; Querystring: { categoryIds: string[] } }>(
    '/:vendorId/dependents',
    {
      schema: {
        hide: true,
        params: Joi.object({ vendorId: Joi.string().guid().required() }),
        querystring: Joi.object({ categoryIds: Joi.array().items(Joi.string().guid().required()).single().min(1).max(100).required() }),
      },
      onRequest: [internalAuth(token)],
      logLevel: 'warn',
    },
    async (req) => ok(await req.diScope.resolve('vendorSupplyService').dependents(req.params.vendorId, req.query.categoryIds)),
  );
  // D-79 P5 vendor catalogue check (#48–56): vendor-service owns the checks; product facts come from here.
  const ids = { vendorId: Joi.string().guid().required(), variantId: Joi.string().guid().required() };
  const internal = { onRequest: [internalAuth(token)], logLevel: 'warn' as const };
  app.get<{ Params: { vendorId: string } }>('/:vendorId/items', { schema: { hide: true, params: Joi.object({ vendorId: ids.vendorId }) }, ...internal }, async (req) =>
    ok(await req.diScope.resolve('vendorSupplyService').items(req.params.vendorId)),
  );
  app.get<{ Params: { vendorId: string; variantId: string } }>('/:vendorId/items/:variantId', { schema: { hide: true, params: Joi.object(ids) }, ...internal }, async (req) =>
    ok(await req.diScope.resolve('vendorSupplyService').item(req.params.vendorId, req.params.variantId)),
  );
  app.get<{ Params: { vendorId: string; variantId: string } }>('/:vendorId/items/:variantId/history', { schema: { hide: true, params: Joi.object(ids) }, ...internal }, async (req) =>
    ok(await req.diScope.resolve('vendorSupplyService').history(req.params.vendorId, req.params.variantId)),
  );
};
