import type { WithdrawalListQuery } from './withdrawals.service.js';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  doctorWrite,
  farmerOf,
  farmerRead,
  farmerWrite,
  rateLimit,
  staffOf,
  globalRead,
} from '../../middleware/guards.js';

import { withdrawalsDocs as D } from './withdrawals.docs.js';
import * as V from './withdrawals.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('withdrawalsService');

interface Dose {
  Params: { id: string };
  Body: { date?: string };
}

/** Farmer `/vet`: withdrawal tracker (C-20b) + the public safe-dates page. */
export const withdrawalsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { farmId: string } }>(
    '/withdrawals',
    { schema: { ...V.listSchema, ...routeDocs(D.list) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).list(farmerOf(req), req.query.farmId)),
  );
  app.post<Dose>(
    '/withdrawals/:id/start',
    { schema: { ...V.doseSchema, ...routeDocs(D.start) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).start(farmerOf(req), req.params.id, req.body.date)),
  );
  app.post<Dose>(
    '/withdrawals/:id/doses',
    { schema: { ...V.doseSchema, ...routeDocs(D.logDose) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).logDose(farmerOf(req), req.params.id, req.body.date)),
  );
  app.post<{ Body: { farmId: string; courseIds: string[] } }>(
    '/withdrawals/share',
    {
      schema: { ...V.shareSchema, ...routeDocs(D.share) },
      preHandler: [...farmerWrite, rateLimit('safe-dates-share', 20, 60)],
    },
    async (req) => ok(await svc(req).share(farmerOf(req), req.body)),
  );
  app.get<{ Params: { token: string } }>(
    '/public/safe-dates/:token',
    {
      schema: { ...V.tokenSchema, ...routeDocs(D.publicSafeDates) },
      preHandler: [rateLimit('safe-dates-public', 60, 60)],
    },
    async (req) => ok(await svc(req).publicSafeDates(req.params.token)),
  );
};

/** Doctor `/vet/doctor`: residue clearance. */
export const withdrawalsDoctorRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Params: { id: string }; Body: { note: string } }>(
    '/withdrawals/:id/clearance',
    { schema: { ...V.clearanceSchema, ...routeDocs(D.clearance) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).clearance(staffOf(req), req.params.id, req.body.note)),
  );
};

/** Admin `/admin/vet`: safe-to-sell dates of every farm (GLOBAL grant: a course has no vet). */
export const withdrawalsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: WithdrawalListQuery }>(
    '/withdrawals',
    {
      schema: { ...V.adminListSchema, ...routeDocs(D.adminList) },
      preHandler: globalRead('vets.view'),
    },
    async (req) => paginated(await svc(req).adminList(req.query)),
  );
};
