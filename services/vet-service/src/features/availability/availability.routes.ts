import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  doctorRead,
  doctorWrite,
  staffOf,
  staffRead,
  staffWrite,
} from '../../middleware/guards.js';
import { ifMatchOf } from '../../middleware/http.js';
import { availabilityDocs as D } from './availability.docs.js';
import type { HolidayInput, RuleInput, TimeOffInput } from './availability.types.js';
import * as V from './availability.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('availabilityService');

interface Id {
  Params: { id: string };
}

/** Admin `/admin/vet`: a vet's rules / time off (scoped) and clinic holidays. */
export const availabilityAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<Id>(
    '/vets/:id/availability',
    {
      schema: { ...V.vetAvailabilitySchema, ...routeDocs(D.get) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => ok(await svc(req).adminGet(staffOf(req), req.params.id)),
  );
  app.put<Id & { Body: { rules: RuleInput[] } }>(
    '/vets/:id/availability',
    {
      schema: { ...V.replaceRulesSchema, ...routeDocs(D.replace) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) =>
      ok(await svc(req).adminReplace(staffOf(req), req.params.id, ifMatchOf(req), req.body.rules)),
  );
  app.post<Id & { Body: TimeOffInput }>(
    '/vets/:id/time-off',
    {
      schema: { ...V.addTimeOffSchema, ...routeDocs(D.addTimeOff) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req, reply) =>
      reply
        .code(201)
        .send(ok(await svc(req).adminAddTimeOff(staffOf(req), req.params.id, req.body))),
  );
  app.delete<{ Params: { id: string; timeOffId: string } }>(
    '/vets/:id/time-off/:timeOffId',
    {
      schema: { ...V.deleteTimeOffSchema, ...routeDocs(D.deleteTimeOff) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) =>
      ok(await svc(req).adminDeleteTimeOff(staffOf(req), req.params.id, req.params.timeOffId)),
  );
  app.get<{ Querystring: { from?: string } }>(
    '/holidays',
    {
      schema: { ...V.listHolidaysSchema, ...routeDocs(D.listHolidays) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => ok(await svc(req).listHolidays(staffOf(req), req.query.from)),
  );
  app.post<{ Body: HolidayInput }>(
    '/holidays',
    {
      schema: { ...V.createHolidaySchema, ...routeDocs(D.createHoliday) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req, reply) =>
      reply.code(201).send(ok(await svc(req).createHoliday(staffOf(req), req.body))),
  );
  app.delete<Id>(
    '/holidays/:id',
    {
      schema: { ...V.holidayIdSchema, ...routeDocs(D.deleteHoliday) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).deleteHoliday(staffOf(req), req.params.id)),
  );
};

/** Doctor `/vet/doctor/me/…`: own rules and time off. */
export const availabilityDoctorRoutes: FastifyPluginAsync = async (app) => {
  app.get('/me/availability', { schema: routeDocs(D.myGet), preHandler: doctorRead }, async (req) =>
    ok(await svc(req).myGet(staffOf(req))),
  );
  app.put<{ Body: { rules: RuleInput[] } }>(
    '/me/availability',
    { schema: { ...V.myReplaceRulesSchema, ...routeDocs(D.myReplace) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).myReplace(staffOf(req), ifMatchOf(req), req.body.rules)),
  );
  app.post<{ Body: TimeOffInput }>(
    '/me/time-off',
    { schema: { ...V.myAddTimeOffSchema, ...routeDocs(D.myAddTimeOff) }, preHandler: doctorWrite },
    async (req, reply) =>
      reply.code(201).send(ok(await svc(req).myAddTimeOff(staffOf(req), req.body))),
  );
  app.delete<Id>(
    '/me/time-off/:id',
    {
      schema: { ...V.myDeleteTimeOffSchema, ...routeDocs(D.myDeleteTimeOff) },
      preHandler: doctorWrite,
    },
    async (req) => ok(await svc(req).myDeleteTimeOff(staffOf(req), req.params.id)),
  );
};
