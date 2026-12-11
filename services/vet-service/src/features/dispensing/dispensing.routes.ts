import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { approvalSlaDocs } from '@farmx/common/metrics';
import { internalAuth } from '@farmx/common/middleware';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  farmerOf,
  farmerRead,
  farmerWrite,
  globalRead,
  globalWrite,
  rateLimit,
  staffOf,
} from '../../middleware/guards.js';

import { dispensingDocs as D } from './dispensing.docs.js';
import type { ReserveInput } from './dispensing.types.js';
import * as V from './dispensing.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('dispensingService');

interface Id {
  Params: { id: string };
}

/** Internal `/internal/vet` (order-service checkout; service token; not in Swagger). */
export const dispensingInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const guard = internalAuth(token);
  app.post<{ Body: ReserveInput }>(
    '/rx/reservations',
    { schema: { hide: true, ...V.reserveSchema }, onRequest: [guard] },
    async (req) => ok(await svc(req).reserve(req.body)),
  );
  app.post<{ Params: { checkoutRef: string }; Body: { reason?: string } }>(
    '/rx/reservations/:checkoutRef/release',
    {
      schema: { hide: true, ...V.releaseSchema },
      onRequest: [guard],
    },
    async (req) =>
      ok(await svc(req).release(req.params.checkoutRef, req.body.reason ?? 'RELEASED')),
  );
};

/** Farmer `/vet`: add-to-cart + Rx cart view. */
export const dispensingRoutes: FastifyPluginAsync = async (app) => {
  app.post<Id>(
    '/prescriptions/:id/add-to-cart',
    {
      schema: { ...V.idSchema, ...routeDocs(D.addToCart) },
      preHandler: [...farmerWrite, rateLimit('rx-add-to-cart', 30, 60)],
    },
    async (req) => ok(await svc(req).addToCart(farmerOf(req), req.params.id)),
  );
  app.get<Id>(
    '/prescriptions/:id/cart-view',
    { schema: { ...V.idSchema, ...routeDocs(D.cartView) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).cartView(farmerOf(req), req.params.id)),
  );
};

/** Admin `/admin/vet`: dispense exceptions + substitutions. */
export const dispensingAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { open?: boolean; cursor?: string; limit: number } }>(
    '/dispense-exceptions',
    {
      schema: { ...V.exceptionsSchema, ...routeDocs(D.exceptions) },
      preHandler: globalRead('vets.view'),
    },
    async (req) => paginated(await svc(req).exceptions(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/dispense-exceptions/sla',
    {
      schema: {
        querystring: statsQuery(),
        ...routeDocs(
          approvalSlaDocs({
            tag: D.exceptions.tag,
            queue: 'dispense exceptions',
            permission: 'vets.view',
            auth: D.exceptions.auth,
            rule: 'Entry = a refund or stock step needs a person; decision = resolved. SLA one working day.',
          }),
        ),
      },
      preHandler: globalRead('vets.view'),
    },
    async (req) => ok(await svc(req).exceptionSla(req.query)),
  );
  app.post<Id & { Body: { resolution: string } }>(
    '/dispense-exceptions/:id/resolve',
    {
      schema: { ...V.resolveSchema, ...routeDocs(D.resolve) },
      preHandler: globalWrite('vets.manage'),
    },
    async (req) =>
      ok(await svc(req).resolveException(staffOf(req), req.params.id, req.body.resolution)),
  );
  app.get<{ Querystring: { rxId?: string; cursor?: string; limit: number } }>(
    '/substitutions',
    {
      schema: { ...V.substitutionsSchema, ...routeDocs(D.substitutions) },
      preHandler: globalRead('vets.view'),
    },
    async (req) => paginated(await svc(req).substitutions(req.query)),
  );
};
