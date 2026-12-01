import type { RepeatListQuery } from './repeats.types.js';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  farmerOf,
  farmerRead,
  farmerWrite,
  rateLimit,
  staffOf,
  staffRead,
} from '../../middleware/guards.js';

import { repeatsDocs as D } from './repeats.docs.js';
import * as V from './repeats.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('repeatsService');

interface Id {
  Params: { id: string };
}
interface Cycle {
  Params: { id: string; cycleNo: number };
}

/** Farmer `/vet`: auto-repeat (C-20a). */
export const repeatsRoutes: FastifyPluginAsync = async (app) => {
  app.get<Id>(
    '/repeats/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.get) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).get(farmerOf(req), req.params.id)),
  );
  app.post<Cycle>(
    '/repeats/:id/cycles/:cycleNo/skip',
    { schema: { ...V.cycleSchema, ...routeDocs(D.skip) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).skip(farmerOf(req), req.params.id, req.params.cycleNo)),
  );
  app.patch<Cycle & { Body: { addressId: string } }>(
    '/repeats/:id/cycles/:cycleNo/address',
    { schema: { ...V.addressSchema, ...routeDocs(D.address) }, preHandler: farmerWrite },
    async (req) =>
      ok(
        await svc(req).setAddress(
          farmerOf(req),
          req.params.id,
          req.params.cycleNo,
          req.body.addressId,
        ),
      ),
  );
  app.post<Cycle & { Body: { addressId?: string } }>(
    '/repeats/:id/cycles/:cycleNo/pay',
    {
      schema: { ...V.paySchema, ...routeDocs(D.pay) },
      preHandler: [...farmerWrite, rateLimit('repeat-pay', 20, 60)],
    },
    async (req) =>
      ok(await svc(req).pay(farmerOf(req), req.params.id, req.params.cycleNo, req.body.addressId)),
  );
  app.post<Id>(
    '/repeats/:id/clinical-review',
    { schema: { ...V.idSchema, ...routeDocs(D.clinicalReview) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).clinicalReview(farmerOf(req), req.params.id)),
  );
  app.post<Id>(
    '/repeats/:id/cancel-remaining',
    { schema: { ...V.idSchema, ...routeDocs(D.cancelRemaining) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).cancelRemaining(farmerOf(req), req.params.id)),
  );
};

/** Admin `/admin/vet`: auto-repeat plans. */
export const repeatsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: RepeatListQuery }>(
    '/repeats',
    {
      schema: { ...V.adminListSchema, ...routeDocs(D.adminList) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => paginated(await svc(req).adminList(staffOf(req), req.query)),
  );
};
