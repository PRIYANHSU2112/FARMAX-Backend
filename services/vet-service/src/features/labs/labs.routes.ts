import type { StatsRange } from '@farmx/common/stats';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  doctorRead,
  doctorWrite,
  farmerOf,
  farmerRead,
  farmerWrite,
  globalRead,
  globalWrite,
  rateLimit,
  staffOf,
} from '../../middleware/guards.js';
import { idempotencyKeyOf, ifMatchOf } from '../../middleware/http.js';

import { labsDocs as D } from './labs.docs.js';
import type { ResultInput } from './labs.rules.js';
import type {
  AdminLabMove,
  LabBookingInput,
  LabBookingStatus,
  LabRequestInput,
  LabTestInput,
} from './labs.types.js';
import * as V from './labs.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('labsService');
const catalog = (req: FastifyRequest) => req.diScope.resolve('labsCatalog');
const ops = (req: FastifyRequest) => req.diScope.resolve('labsOperations');

interface Id {
  Params: { id: string };
}
interface Page {
  cursor?: string;
  limit: number;
}

/** Farmer `/vet`: lab tests (catalog, slots, book, My tests, details, PDF, cancel, consent). */
export const labsRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/labs/categories',
    { schema: { ...routeDocs(D.categories) }, preHandler: farmerRead },
    async (req) => ok(await catalog(req).categories()),
  );
  app.get<{ Querystring: Page & { category?: string; q?: string } }>(
    '/labs/catalog',
    { schema: { ...V.catalogSchema, ...routeDocs(D.catalog) }, preHandler: farmerRead },
    async (req) => paginated(await catalog(req).catalog(req.query)),
  );
  app.get<Id>(
    '/labs/tests/:id',
    { schema: { ...V.testIdSchema, ...routeDocs(D.test) }, preHandler: farmerRead },
    async (req) => ok(await catalog(req).test(req.params.id)),
  );
  app.get<{ Querystring: { farmId: string; from?: string; testIds?: string } }>(
    '/labs/pickup-slots',
    { schema: { ...V.slotsSchema, ...routeDocs(D.slots) }, preHandler: farmerRead },
    async (req) =>
      ok(
        await catalog(req).pickupSlots(farmerOf(req), {
          farmId: req.query.farmId,
          ...(req.query.from === undefined ? {} : { from: req.query.from }),
          ...(req.query.testIds === undefined ? {} : { testIds: req.query.testIds.split(',') }),
        }),
      ),
  );
  app.post<{ Body: LabBookingInput }>(
    '/labs/bookings',
    {
      schema: { ...V.bookSchema, ...routeDocs(D.book) },
      preHandler: [...farmerWrite, rateLimit('lab-book', 20, 60)],
    },
    async (req, reply) => {
      const res = await svc(req).book(farmerOf(req), idempotencyKeyOf(req), req.body);
      reply.code(201);
      if (res.replayed) void reply.header('idempotent-replayed', 'true');
      return ok(res);
    },
  );
  app.get<{ Querystring: Page & { farmId: string; category?: string } }>(
    '/labs/bookings',
    { schema: { ...V.myBookingsSchema, ...routeDocs(D.myTests) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).list(farmerOf(req), req.query)),
  );
  app.get<Id>(
    '/labs/bookings/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.detail) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).detail(farmerOf(req), req.params.id)),
  );
  app.get<Id>(
    '/labs/bookings/:id/report.pdf',
    { schema: { ...V.idSchema, ...routeDocs(D.report) }, preHandler: farmerRead },
    async (req, reply) => {
      const out = await svc(req).reportPdf(farmerOf(req), req.params.id);
      return reply
        .header('content-type', 'application/pdf')
        .header('content-disposition', `inline; filename="${out.fileName}"`)
        .header('etag', out.etag)
        .header('cache-control', 'private, max-age=300')
        .send(out.pdf);
    },
  );
  app.post<Id>(
    '/labs/bookings/:id/pay',
    { schema: { ...V.idSchema, ...routeDocs(D.pay) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).pay(farmerOf(req), req.params.id)),
  );
  app.post<Id>(
    '/labs/bookings/:id/cancel',
    { schema: { ...V.idSchema, ...routeDocs(D.cancel) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).cancel(farmerOf(req), req.params.id)),
  );
  app.post<Id & { Body: { decision: 'APPROVE' | 'DECLINE' } }>(
    '/labs/bookings/:id/consent',
    { schema: { ...V.consentSchema, ...routeDocs(D.consent) }, preHandler: farmerWrite },
    async (req) => ok(await svc(req).consent(farmerOf(req), req.params.id, req.body.decision)),
  );
};

/** Doctor `/vet/doctor`: lab requests for patients. */
export const labsDoctorRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: Page & { category?: string; q?: string } }>(
    '/labs/catalog',
    { schema: { ...V.catalogSchema, ...routeDocs(D.doctorCatalog) }, preHandler: doctorRead },
    async (req) => paginated(await catalog(req).catalog(req.query)),
  );
  app.get<{ Querystring: { farmId: string; from?: string } }>(
    '/labs/pickup-slots',
    { schema: { ...V.doctorSlotsSchema, ...routeDocs(D.doctorSlots) }, preHandler: doctorRead },
    async (req) =>
      ok(await catalog(req).pickupSlotsForVet(staffOf(req), req.query.farmId, req.query.from)),
  );
  app.post<{ Body: LabRequestInput }>(
    '/labs/requests',
    { schema: { ...V.requestSchema, ...routeDocs(D.request) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).request(staffOf(req), req.body)),
  );
  app.post<{ Params: { id: string } }>(
    '/labs/requests/:id/seen',
    { schema: { ...V.idSchema, ...routeDocs(D.seen) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).markSeen(staffOf(req), req.params.id)),
  );
};

/** Admin `/admin/vet`: labs, categories, tests, pickup slots, bookings, results. */
export const labsAdminRoutes: FastifyPluginAsync = async (app) => {
  const read = globalRead('vets.labs');
  const write = globalWrite('vets.labs');
  app.get('/labs', { schema: { ...routeDocs(D.labs) }, preHandler: read }, async (req) =>
    ok(await catalog(req).adminLabs()),
  );
  app.post<{ Body: { name: string; address: string; nodeIds?: string[] } }>(
    '/labs',
    { schema: { ...V.labSchema, ...routeDocs(D.createLab) }, preHandler: write },
    async (req, reply) => {
      reply.code(201);
      return ok(await catalog(req).createLab(staffOf(req), req.body));
    },
  );
  app.patch<
    Id & { Body: { name?: string; address?: string; nodeIds?: string[]; active?: boolean } }
  >(
    '/labs/:id',
    { schema: { ...V.labPatchSchema, ...routeDocs(D.updateLab) }, preHandler: write },
    async (req) =>
      ok(await catalog(req).updateLab(staffOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
  app.get(
    '/lab-categories',
    { schema: { ...routeDocs(D.categoriesAdmin) }, preHandler: read },
    async (req) => ok(await catalog(req).adminCategories()),
  );
  app.post<{ Body: { code: string; name: string; sortOrder?: number } }>(
    '/lab-categories',
    { schema: { ...V.categorySchema, ...routeDocs(D.createCategory) }, preHandler: write },
    async (req, reply) => {
      reply.code(201);
      return ok(await catalog(req).createCategory(staffOf(req), req.body));
    },
  );
  app.patch<Id & { Body: { name?: string; sortOrder?: number; active?: boolean } }>(
    '/lab-categories/:id',
    { schema: { ...V.categoryPatchSchema, ...routeDocs(D.updateCategory) }, preHandler: write },
    async (req) =>
      ok(await catalog(req).updateCategory(staffOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
  app.get<{ Querystring: Page & { categoryId?: string; labId?: string; q?: string } }>(
    '/lab-tests',
    { schema: { ...V.adminTestsSchema, ...routeDocs(D.tests) }, preHandler: read },
    async (req) => paginated(await catalog(req).adminTests(req.query)),
  );
  app.post<{ Body: LabTestInput }>(
    '/lab-tests',
    { schema: { ...V.testSchema, ...routeDocs(D.createTest) }, preHandler: write },
    async (req, reply) => {
      reply.code(201);
      return ok(await catalog(req).createTest(staffOf(req), req.body));
    },
  );
  app.patch<Id & { Body: Partial<LabTestInput> & { active?: boolean } }>(
    '/lab-tests/:id',
    { schema: { ...V.testPatchSchema, ...routeDocs(D.updateTest) }, preHandler: write },
    async (req) =>
      ok(await catalog(req).updateTest(staffOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
  app.get<{ Querystring: Page & { labId?: string; from?: string } }>(
    '/pickup-slots',
    { schema: { ...V.adminSlotsSchema, ...routeDocs(D.slotsAdmin) }, preHandler: read },
    async (req) => paginated(await catalog(req).adminSlots(req.query)),
  );
  app.post<{
    Body: {
      labId: string;
      territoryCode?: string | null;
      startsAt: Date;
      endsAt: Date;
      capacity: number;
    };
  }>(
    '/pickup-slots',
    { schema: { ...V.slotSchema, ...routeDocs(D.createSlot) }, preHandler: write },
    async (req, reply) => {
      reply.code(201);
      return ok(await catalog(req).createSlot(staffOf(req), req.body));
    },
  );
  app.patch<Id & { Body: { capacity?: number; active?: boolean; startsAt?: Date; endsAt?: Date } }>(
    '/pickup-slots/:id',
    { schema: { ...V.slotPatchSchema, ...routeDocs(D.updateSlot) }, preHandler: write },
    async (req) =>
      ok(await catalog(req).updateSlot(staffOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
  app.get<{ Querystring: Page & { status?: LabBookingStatus; labId?: string } }>(
    '/lab-bookings',
    { schema: { ...V.adminBookingsSchema, ...routeDocs(D.bookings) }, preHandler: read },
    async (req) => paginated(await ops(req).list(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/lab-bookings/stats',
    { schema: { ...V.statsSchema, ...routeDocs(D.bookingStats) }, preHandler: read },
    async (req) => ok(await ops(req).stats(req.query)),
  );
  app.get<Id>(
    '/lab-bookings/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.booking) }, preHandler: read },
    async (req) => ok(await ops(req).get(req.params.id)),
  );
  app.post<Id & { Body: { to: AdminLabMove; accessionNo?: string; reason?: string } }>(
    '/lab-bookings/:id/status',
    { schema: { ...V.moveSchema, ...routeDocs(D.move) }, preHandler: write },
    async (req) => ok(await ops(req).move(staffOf(req), req.params.id, req.body)),
  );
  app.post<Id>(
    '/lab-bookings/:id/kit-dispatched',
    { schema: { ...V.idSchema, ...routeDocs(D.kit) }, preHandler: write },
    async (req) => ok(await ops(req).kitDispatched(staffOf(req), req.params.id)),
  );
  app.put<Id & { Body: { itemId: string; data: ResultInput; remarks?: string } }>(
    '/lab-bookings/:id/result',
    { schema: { ...V.resultSchema, ...routeDocs(D.result) }, preHandler: write },
    async (req) => ok(await ops(req).putResult(staffOf(req), req.params.id, req.body)),
  );
  app.post<Id>(
    '/lab-bookings/:id/result/release',
    { schema: { ...V.idSchema, ...routeDocs(D.release) }, preHandler: write },
    async (req) => ok(await ops(req).release(staffOf(req), req.params.id)),
  );
  app.post<Id & { Body: { reason: string } }>(
    '/lab-bookings/:id/cancel',
    { schema: { ...V.cancelSchema, ...routeDocs(D.adminCancel) }, preHandler: write },
    async (req) => ok(await ops(req).cancel(staffOf(req), req.params.id, req.body.reason)),
  );
  app.post<Id & { Body: { pickupSlotId: string } }>(
    '/lab-bookings/:id/repickup',
    { schema: { ...V.repickupSchema, ...routeDocs(D.repickup) }, preHandler: write },
    async (req) => ok(await ops(req).repickup(staffOf(req), req.params.id, req.body.pickupSlotId)),
  );
};
