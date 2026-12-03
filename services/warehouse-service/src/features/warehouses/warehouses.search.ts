import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import { defineModule } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import type { WarehouseSearchDocsQuery } from './warehouses.search.repository.js';

const ID = Joi.string().guid({ version: ['uuidv7', 'uuidv4'] });

/** D-66 internal: search-service hydration (`ids` ≤ 100, or reindex paging with `after`). */
const searchDocsSchema = {
  querystring: Joi.object({
    kind: Joi.string().valid('warehouse').required(),
    ids: Joi.array().items(ID.required()).single().min(1).max(100),
    after: ID,
    limit: Joi.number().integer().min(1).max(200).default(200),
  }).oxor('ids', 'after'),
};

/**
 * `/internal/wms/warehouses/search-docs` (service token checked in onRequest; never routed by the
 * gateway; not in Swagger). No routes when INTERNAL_SERVICE_TOKEN is unset.
 */
const routes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.get<{ Querystring: WarehouseSearchDocsQuery }>(
    '/search-docs',
    { schema: { hide: true, ...searchDocsSchema }, onRequest: [internalAuth(token)] },
    async (req) => ok(await req.diScope.resolve('warehousesSearchRepository').page(req.query)),
  );
};

export const warehousesInternalModule = defineModule({
  name: 'warehouses-internal',
  prefix: '/internal/wms/warehouses',
  routes,
});
