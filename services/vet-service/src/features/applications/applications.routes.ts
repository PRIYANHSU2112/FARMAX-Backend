import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { approvalSlaDocs } from '@farmx/common/metrics';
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
import { applicationsDocs as D } from './applications.docs.js';
import type { ApplicationInput, ApplicationStatus, ApproveInput } from './applications.types.js';
import * as V from './applications.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('applicationsService');

interface Id {
  Params: { id: string };
}

/** Farmer app `/vet/applications`: apply as a freelance vet. */
export const applicationsFarmerRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Body: ApplicationInput }>(
    '/applications',
    {
      schema: { ...V.applySchema, ...routeDocs(D.apply) },
      preHandler: [...farmerWrite, rateLimit('vet-apply', 5, 3600)],
    },
    async (req, reply) => reply.code(201).send(ok(await svc(req).apply(farmerOf(req), req.body))),
  );
  app.get('/applications/me', { schema: routeDocs(D.mine), preHandler: farmerRead }, async (req) =>
    ok(await svc(req).mine(farmerOf(req))),
  );
};

/** Admin `/admin/vet/applications` (GLOBAL grants: freelance vets). */
export const applicationsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { status?: ApplicationStatus; cursor?: string; limit: number } }>(
    '/applications',
    {
      schema: { ...V.listApplicationsSchema, ...routeDocs(D.list) },
      preHandler: globalRead('vets.view'),
    },
    async (req) => paginated(await svc(req).list(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/applications/sla',
    {
      schema: {
        querystring: statsQuery(),
        ...routeDocs(
          approvalSlaDocs({
            tag: D.list.tag,
            queue: 'vet applications',
            permission: 'vets.view',
            auth: D.list.auth,
            rule: 'Entry = a freelance vet applies; decision = approved or rejected. SLA one working day.',
          }),
        ),
      },
      preHandler: globalRead('vets.view'),
    },
    async (req) => ok(await svc(req).reviewSla(req.query)),
  );
  app.get<Id>(
    '/applications/:id',
    {
      schema: { ...V.applicationIdSchema, ...routeDocs(D.get) },
      preHandler: globalRead('vets.view'),
    },
    async (req) => ok(await svc(req).get(req.params.id)),
  );
  app.post<Id & { Body: ApproveInput }>(
    '/applications/:id/approve',
    {
      schema: { ...V.approveSchema, ...routeDocs(D.approve) },
      preHandler: globalWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).approve(staffOf(req), req.params.id, req.body)),
  );
  app.post<Id & { Body: { reason: string } }>(
    '/applications/:id/reject',
    {
      schema: { ...V.rejectSchema, ...routeDocs(D.reject) },
      preHandler: globalWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).reject(staffOf(req), req.params.id, req.body.reason)),
  );
};
