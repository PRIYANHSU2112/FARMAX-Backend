import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import type { ConsultMode } from '../../adapters/modes.js';
import { farmerOf, farmerRead, farmerWrite } from '../../middleware/guards.js';
import { directoryDocs as D } from './directory.docs.js';
import type { ListFilters } from './directory.rules.js';
import * as V from './directory.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('directoryService');

interface Id {
  Params: { id: string };
}

/** Farmer app `/vet`: home, options, vet list / details / slots, favourites (C-21a, C-21b). */
export const directoryRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { farmId: string } }>(
    '/home',
    { schema: { ...V.homeSchema, ...routeDocs(D.home) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).home(farmerOf(req), req.query.farmId)),
  );
  app.get('/options', { schema: routeDocs(D.options), preHandler: farmerRead }, async (req) =>
    ok(await svc(req).options()),
  );
  app.get<{ Querystring: ListFilters & { farmId: string; cursor?: string; limit: number } }>(
    '/vets',
    { schema: { ...V.listSchema, ...routeDocs(D.list) }, preHandler: farmerRead },
    async (req) => paginated(await svc(req).list(farmerOf(req), req.query)),
  );
  app.get<Id>(
    '/vets/:id',
    { schema: { ...V.vetIdSchema, ...routeDocs(D.detail) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).detail(farmerOf(req), req.params.id)),
  );
  app.get<Id & { Querystring: { from?: string; days: number; mode?: ConsultMode } }>(
    '/vets/:id/slots',
    { schema: { ...V.slotsSchema, ...routeDocs(D.slots) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).slots(req.params.id, req.query)),
  );
  app.put<Id>(
    '/vets/:id/favorite',
    { schema: { ...V.vetIdSchema, ...routeDocs(D.addFavorite) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).addFavorite(farmerOf(req), req.params.id)),
  );
  app.delete<Id>(
    '/vets/:id/favorite',
    { schema: { ...V.vetIdSchema, ...routeDocs(D.removeFavorite) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).removeFavorite(farmerOf(req), req.params.id)),
  );
  app.get(
    '/me/favorites',
    { schema: routeDocs(D.favorites), preHandler: farmerRead },
    async (req) => ok(await svc(req).favorites(farmerOf(req))),
  );
};
