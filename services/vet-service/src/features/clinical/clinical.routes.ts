import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  doctorRead,
  doctorWrite,
  farmerOf,
  farmerRead,
  staffOf,
  staffRead,
} from '../../middleware/guards.js';
import { idParams, ifMatchOf } from '../../middleware/http.js';
import { clinicalDocs as D } from './clinical.docs.js';
import type {
  FollowUpInput,
  FollowUpStatus,
  NotesInput,
  FollowUpListQuery,
} from './clinical.types.js';
import * as V from './clinical.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('clinicalService');

interface Id {
  Params: { id: string };
}

/** Farmer `/vet`: consultation summary + PDF. */
export const clinicalRoutes: FastifyPluginAsync = async (app) => {
  app.get<Id>(
    '/consultations/:id/summary',
    { schema: { ...idParams, ...routeDocs(D.summary) }, preHandler: farmerRead },
    async (req) => ok(await svc(req).summary(farmerOf(req), req.params.id)),
  );
  app.get<Id>(
    '/consultations/:id/summary.pdf',
    { schema: { ...idParams, ...routeDocs(D.summaryPdf) }, preHandler: farmerRead },
    async (req, reply) => {
      const out = await svc(req).summaryPdf(farmerOf(req), req.params.id);
      return reply
        .header('content-type', 'application/pdf')
        .header('content-disposition', `inline; filename="${out.fileName}"`)
        .header('etag', out.etag)
        .header('cache-control', 'private, max-age=300')
        .send(out.pdf);
    },
  );
};

/** Doctor `/vet/doctor`: notes, follow-ups, workspace, patients. */
export const clinicalDoctorRoutes: FastifyPluginAsync = async (app) => {
  app.get<Id>(
    '/consultations/:id/notes',
    { schema: { ...idParams, ...routeDocs(D.notes) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).notesOf(staffOf(req), req.params.id)),
  );
  app.put<Id & { Body: NotesInput }>(
    '/consultations/:id/notes',
    {
      schema: { ...V.notesSchema, ...routeDocs(D.putNotes) },
      preHandler: doctorWrite,
    },
    async (req) =>
      ok(await svc(req).putNotes(staffOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
  app.post<Id>(
    '/consultations/:id/notes/finalize',
    { schema: { ...idParams, ...routeDocs(D.finalize) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).finalize(staffOf(req), req.params.id)),
  );
  app.post<Id & { Body: { text: string } }>(
    '/consultations/:id/notes/addenda',
    {
      schema: { ...V.addendumSchema, ...routeDocs(D.addendum) },
      preHandler: doctorWrite,
    },
    async (req) => ok(await svc(req).addAddendum(staffOf(req), req.params.id, req.body.text)),
  );
  app.post<Id & { Body: FollowUpInput }>(
    '/consultations/:id/follow-ups',
    { schema: { ...V.followUpSchema, ...routeDocs(D.addFollowUp) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).addFollowUp(staffOf(req), req.params.id, req.body)),
  );
  app.post<Id & { Body: { to: FollowUpStatus; note?: string } }>(
    '/follow-ups/:id/status',
    {
      schema: { ...V.moveFollowUpSchema, ...routeDocs(D.moveFollowUp) },
      preHandler: doctorWrite,
    },
    async (req) =>
      ok(await svc(req).moveFollowUp(staffOf(req), req.params.id, req.body.to, req.body.note)),
  );
  app.get<Id>(
    '/consultations/:id/workspace',
    { schema: { ...idParams, ...routeDocs(D.workspace) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).workspace(staffOf(req), req.params.id)),
  );
  app.get('/patients', { schema: routeDocs(D.patients), preHandler: doctorRead }, async (req) =>
    ok(await svc(req).patients(staffOf(req))),
  );
  app.get<{ Params: { farmId: string } }>(
    '/patients/:farmId',
    { schema: { ...V.farmIdParams, ...routeDocs(D.patient) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).patient(staffOf(req), req.params.farmId)),
  );
};

/** Admin `/admin/vet`: field visits and follow-ups. */
export const clinicalAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: FollowUpListQuery }>(
    '/follow-ups',
    {
      schema: { ...V.followUpListSchema, ...routeDocs(D.adminFollowUps) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => paginated(await svc(req).adminFollowUps(staffOf(req), req.query)),
  );
};
