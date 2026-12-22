import type { StatsRange } from '@farmx/common/stats';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import type { ConsultMode } from '../../adapters/modes.js';
import {
  doctorRead,
  doctorWrite,
  farmerOf,
  farmerRead,
  farmerWrite,
  rateLimit,
  staffOf,
  staffRead,
  staffWrite,
} from '../../middleware/guards.js';
import { idempotencyKeyOf } from '../../middleware/http.js';
import type { FollowUpInput } from '../clinical/index.js';
import { consultationsDocs as D } from './consultations.docs.js';
import type {
  AdminListQuery,
  DoctorListQuery,
  HoldInput,
  InstantInput,
  MyListQuery,
  PrepareInput,
} from './consultations.types.js';
import * as V from './consultations.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('consultationsService');

interface Id {
  Params: { id: string };
}

/** Farmer app `/vet`: book (holds, prepare, confirm, instant), my consultations, order context. */
export const consultationsRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Body: HoldInput }>(
    '/consultations/holds',
    { schema: { ...V.holdSchema, ...routeDocs(D.hold) }, preHandler: farmerWrite },
    async (req, reply) => {
      const res = await svc(req).hold(farmerOf(req), idempotencyKeyOf(req), req.body);
      reply.code(res.status);
      if (res.replayed) void reply.header('idempotent-replayed', 'true');
      return ok(res.body);
    },
  );
  app.put<Id & { Body: PrepareInput }>(
    '/consultations/:id/prepare',
    { schema: { ...V.prepareSchema, ...routeDocs(D.prepare) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).prepare(farmerOf(req), req.params.id, req.body)),
  );
  app.post<Id & { Body: { feeQuoteVersion: number } }>(
    '/consultations/:id/confirm',
    { schema: { ...V.confirmSchema, ...routeDocs(D.confirm) }, preHandler: farmerWrite },
    async (req) =>
      ok(await svc(req).confirm(farmerOf(req), req.params.id, req.body.feeQuoteVersion)),
  );
  app.post<{ Body: InstantInput }>(
    '/consultations/instant',
    { schema: { ...V.instantSchema, ...routeDocs(D.instant) }, preHandler: farmerWrite },
    async (req, reply) => {
      const res = await svc(req).instant(farmerOf(req), idempotencyKeyOf(req), req.body);
      reply.code(res.status);
      if (res.replayed) void reply.header('idempotent-replayed', 'true');
      return ok(res.body);
    },
  );
  app.get<Id>(
    '/consultations/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.get) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).get(farmerOf(req), req.params.id)),
  );
  app.get<{ Querystring: MyListQuery }>(
    '/me/consultations',
    { schema: { ...V.myListSchema, ...routeDocs(D.listMine) }, preHandler: farmerRead },
    async (req) => paginated(await svc(req).listMine(farmerOf(req), req.query)),
  );
  app.post<Id & { Body: { reason?: string } }>(
    '/consultations/:id/cancel',
    { schema: { ...V.cancelSchema, ...routeDocs(D.cancel) }, preHandler: farmerWrite },
    async (req) =>
      ok(await svc(req).cancel(farmerOf(req), req.params.id, req.body.reason ?? undefined)),
  );
  app.post<Id & { Body: { slotStart: string } }>(
    '/consultations/:id/reschedule',
    { schema: { ...V.rescheduleSchema, ...routeDocs(D.reschedule) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).reschedule(farmerOf(req), req.params.id, req.body.slotStart)),
  );
  app.patch<Id & { Body: { mode: ConsultMode } }>(
    '/consultations/:id/mode',
    { schema: { ...V.modeSchema, ...routeDocs(D.mode) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).changeMode(farmerOf(req), req.params.id, req.body.mode)),
  );
  app.get<{
    Params: { orderId: string };
    Querystring: { farmId: string; variantId?: string; batchNo?: string };
  }>(
    '/orders/:orderId/vet-context',
    { schema: { ...V.vetContextSchema, ...routeDocs(D.vetContext) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).vetContext(farmerOf(req), req.params.orderId, req.query)),
  );
};

/** Doctor panel `/vet/doctor`: the instant queue and my sessions. */
export const consultationsDoctorRoutes: FastifyPluginAsync = async (app) => {
  app.get('/queue', { schema: routeDocs(D.queue), preHandler: doctorRead }, async (req) =>
    ok(await svc(req).queue(staffOf(req))),
  );
  app.post<Id>(
    '/queue/:id/accept',
    { schema: { ...V.idSchema, ...routeDocs(D.accept) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).accept(staffOf(req), req.params.id)),
  );
  app.get<{ Querystring: DoctorListQuery }>(
    '/consultations',
    { schema: { ...V.doctorListSchema, ...routeDocs(D.doctorList) }, preHandler: doctorRead },
    async (req) => paginated(await svc(req).doctorList(staffOf(req), req.query)),
  );
  app.get<Id>(
    '/consultations/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.doctorGet) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).doctorGet(staffOf(req), req.params.id)),
  );
  app.post<Id & { Body: { receipt: string } }>(
    '/consultations/:id/case-files',
    {
      schema: { ...V.caseFileSchema, ...routeDocs(D.caseFile) },
      preHandler: [...doctorWrite, rateLimit('case-file', 30, 60)],
    },
    async (req, reply) =>
      reply
        .code(201)
        .send(ok(await svc(req).addCaseFile(staffOf(req), req.params.id, req.body.receipt))),
  );
  app.post<Id>(
    '/consultations/:id/start',
    { schema: { ...V.idSchema, ...routeDocs(D.start) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).start(staffOf(req), req.params.id)),
  );
  app.post<Id & { Body: { followUps?: FollowUpInput[] } }>(
    '/consultations/:id/complete',
    { schema: { ...V.completeSchema, ...routeDocs(D.complete) }, preHandler: doctorWrite },
    async (req) =>
      ok(await svc(req).complete(staffOf(req), req.params.id, req.body.followUps ?? [])),
  );
  app.post<Id>(
    '/consultations/:id/no-show',
    { schema: { ...V.idSchema, ...routeDocs(D.noShow) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).markFarmerNoShow(staffOf(req), req.params.id)),
  );
};

/** Admin `/admin/vet/consultations`: list, detail, reassign, cancel (scoped by the vet). */
export const consultationsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: AdminListQuery }>(
    '/consultations',
    {
      schema: { ...V.adminListSchema, ...routeDocs(D.adminList) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => paginated(await svc(req).adminList(staffOf(req), req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/consultations/stats',
    {
      schema: { ...V.statsSchema, ...routeDocs(D.adminStats) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => ok(await svc(req).stats(staffOf(req), req.query)),
  );
  app.get<Id>(
    '/consultations/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.adminGet) }, preHandler: staffRead('vets.view') },
    async (req) => ok(await svc(req).adminGet(staffOf(req), req.params.id)),
  );
  app.post<Id & { Body: { vetId: string; reason: string } }>(
    '/consultations/:id/reassign',
    {
      schema: { ...V.reassignSchema, ...routeDocs(D.reassign) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).reassign(staffOf(req), req.params.id, req.body)),
  );
  app.post<Id & { Body: { reason: string } }>(
    '/consultations/:id/cancel',
    {
      schema: { ...V.adminCancelSchema, ...routeDocs(D.adminCancel) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).adminCancel(staffOf(req), req.params.id, req.body.reason)),
  );
};
