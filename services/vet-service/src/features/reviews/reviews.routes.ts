import type { StatsRange } from '@farmx/common/stats';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  doctorRead,
  farmerOf,
  farmerRead,
  farmerWrite,
  rateLimit,
  staffOf,
  staffRead,
  staffWrite,
} from '../../middleware/guards.js';

import { reviewsDocs as D } from './reviews.docs.js';
import * as V from './reviews.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('reviewsService');

interface Id {
  Params: { id: string };
}
interface Page {
  cursor?: string;
  limit: number;
}

/** Farmer `/vet`: rate a consultation; a vet's reviews. */
export const reviewsRoutes: FastifyPluginAsync = async (app) => {
  app.post<Id & { Body: { rating: number; tags?: string[]; comment?: string; public?: boolean } }>(
    '/consultations/:id/review',
    {
      schema: { ...V.createSchema, ...routeDocs(D.create) },
      preHandler: [...farmerWrite, rateLimit('review', 10, 60)],
    },
    async (req, reply) => {
      reply.code(201);
      return ok(await svc(req).create(farmerOf(req), req.params.id, req.body));
    },
  );
  app.get<Id & { Querystring: Page }>(
    '/vets/:id/reviews',
    { schema: { ...V.vetReviewsSchema, ...routeDocs(D.ofVet) }, preHandler: farmerRead },
    async (req) => paginated(await svc(req).ofVet(req.params.id, req.query)),
  );
};

/** Doctor `/vet/doctor`: my reviews. */
export const reviewsDoctorRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: Page }>(
    '/me/reviews',
    { schema: { ...V.mineSchema, ...routeDocs(D.mine) }, preHandler: doctorRead },
    async (req) => paginated(await svc(req).mine(staffOf(req), req.query)),
  );
};

/** Admin `/admin/vet`: moderation. */
export const reviewsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: Page & { vetId?: string; hidden?: boolean } }>(
    '/reviews',
    {
      schema: { ...V.adminListSchema, ...routeDocs(D.adminList) },
      preHandler: staffRead('vets.manage'),
    },
    async (req) => paginated(await svc(req).adminList(staffOf(req), req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/reviews/stats',
    {
      schema: { ...V.statsSchema, ...routeDocs(D.adminStats) },
      preHandler: staffRead('vets.manage'),
    },
    async (req) => ok(await svc(req).stats(staffOf(req), req.query)),
  );
  app.post<Id & { Body: { reason: string } }>(
    '/reviews/:id/hide',
    { schema: { ...V.hideSchema, ...routeDocs(D.hide) }, preHandler: staffWrite('vets.manage') },
    async (req) => ok(await svc(req).hide(staffOf(req), req.params.id, req.body.reason)),
  );
  app.post<Id>(
    '/reviews/:id/unhide',
    { schema: { ...V.idSchema, ...routeDocs(D.unhide) }, preHandler: staffWrite('vets.manage') },
    async (req) => ok(await svc(req).unhide(staffOf(req), req.params.id)),
  );
};
