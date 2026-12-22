import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  doctorHeartbeat,
  doctorRead,
  doctorWrite,
  staffOf,
  staffRead,
  staffWrite,
} from '../../middleware/guards.js';
import { ifMatchOf } from '../../middleware/http.js';
import { vetsDocs as D } from './vets.docs.js';
import type {
  AdminListQuery,
  AppAccessChange,
  MyDocumentInput,
  RenewalInput,
  DoctorProfileUpdate,
  DocumentInput,
  DocumentUpdate,
  StatusChange,
  VetInput,
  VetUpdate,
} from './vets.types.js';
import * as V from './vets.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('vetsService');

interface Id {
  Params: { id: string };
}
interface Doc {
  Params: { id: string; docId: string };
}

/** Admin `/admin/vet/vets` (scoped by warehouse; freelance vets need GLOBAL grants). */
export const vetsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: AdminListQuery }>(
    '/vets',
    { schema: { ...V.listVetsSchema, ...routeDocs(D.list) }, preHandler: staffRead('vets.view') },
    async (req) => paginated(await svc(req).adminList(staffOf(req), req.query)),
  );
  app.post<{ Body: VetInput }>(
    '/vets',
    {
      schema: { ...V.createVetSchema, ...routeDocs(D.create) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req, reply) => reply.code(201).send(ok(await svc(req).create(staffOf(req), req.body))),
  );
  app.get(
    '/vets/stats',
    { schema: routeDocs(D.stats), preHandler: staffRead('vets.view') },
    async (req) => ok(await svc(req).stats(staffOf(req))),
  );
  app.get<Id>(
    '/vets/:id',
    { schema: { ...V.vetIdSchema, ...routeDocs(D.get) }, preHandler: staffRead('vets.view') },
    async (req) => ok(await svc(req).adminGet(staffOf(req), req.params.id)),
  );
  app.patch<Id & { Body: VetUpdate }>(
    '/vets/:id',
    {
      schema: { ...V.updateVetSchema, ...routeDocs(D.update) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).update(staffOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
  app.post<Id & { Body: StatusChange }>(
    '/vets/:id/status',
    {
      schema: { ...V.statusSchema, ...routeDocs(D.status) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).changeStatus(staffOf(req), req.params.id, req.body)),
  );
  app.post<Id>(
    '/vets/:id/verify-registration',
    { schema: { ...V.vetIdSchema, ...routeDocs(D.verify) }, preHandler: staffWrite('vets.manage') },
    async (req) => ok(await svc(req).verifyRegistration(staffOf(req), req.params.id)),
  );
  // D-81: the vet's registration renewal, and the linked account's app access.
  app.post<Id>(
    '/vets/:id/registration-renewal/verify',
    {
      schema: { ...V.vetIdSchema, ...routeDocs(D.verifyRenewal) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).verifyRenewal(staffOf(req), req.params.id)),
  );
  app.post<Id & { Body: { reason: string } }>(
    '/vets/:id/registration-renewal/reject',
    {
      schema: { ...V.rejectRenewalSchema, ...routeDocs(D.rejectRenewal) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).rejectRenewal(staffOf(req), req.params.id, req.body.reason)),
  );
  app.post<Id & { Body: AppAccessChange }>(
    '/vets/:id/app-access',
    {
      schema: { ...V.appAccessSchema, ...routeDocs(D.appAccess) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).setAppAccess(staffOf(req), req.params.id, req.body)),
  );
  app.post<Id & { Body: DocumentInput }>(
    '/vets/:id/documents',
    {
      schema: { ...V.addDocumentSchema, ...routeDocs(D.addDocument) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req, reply) =>
      reply.code(201).send(ok(await svc(req).addDocument(staffOf(req), req.params.id, req.body))),
  );
  app.patch<Doc & { Body: DocumentUpdate }>(
    '/vets/:id/documents/:docId',
    {
      schema: { ...V.updateDocumentSchema, ...routeDocs(D.updateDocument) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) =>
      ok(
        await svc(req).updateDocument(
          staffOf(req),
          req.params.id,
          req.params.docId,
          ifMatchOf(req),
          req.body,
        ),
      ),
  );
  app.post<Doc & { Body: { reason: string } }>(
    '/vets/:id/documents/:docId/deactivate',
    {
      schema: { ...V.deactivateDocumentSchema, ...routeDocs(D.deactivateDocument) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) =>
      ok(
        await svc(req).deactivateDocument(
          staffOf(req),
          req.params.id,
          req.params.docId,
          req.body.reason,
        ),
      ),
  );
};

/** Doctor `/vet/doctor/me…`: the caller's own vet profile and presence. */
export const vetsDoctorRoutes: FastifyPluginAsync = async (app) => {
  app.get('/me', { schema: routeDocs(D.me), preHandler: doctorRead }, async (req) =>
    ok(await svc(req).me(staffOf(req))),
  );
  app.patch<{ Body: DoctorProfileUpdate }>(
    '/me',
    { schema: { ...V.doctorUpdateSchema, ...routeDocs(D.updateMe) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).updateMe(staffOf(req), ifMatchOf(req), req.body)),
  );
  app.put<{ Body: { online: boolean } }>(
    '/me/presence',
    { schema: { ...V.presenceSchema, ...routeDocs(D.presence) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).setPresence(staffOf(req), req.body.online)),
  );
  app.post(
    '/me/presence/heartbeat',
    { schema: routeDocs(D.heartbeat), preHandler: doctorHeartbeat },
    async (req) => ok(await svc(req).heartbeat(staffOf(req))),
  );
  // D-81: own documents and registration renewal (FarmX Vet app: Profile → Documents).
  app.get(
    '/me/documents',
    { schema: routeDocs(D.myDocuments), preHandler: doctorRead },
    async (req) => ok(await svc(req).myDocuments(staffOf(req))),
  );
  app.post<{ Body: MyDocumentInput }>(
    '/me/documents',
    { schema: { ...V.myDocumentSchema, ...routeDocs(D.addMyDocument) }, preHandler: doctorWrite },
    async (req, reply) =>
      reply.code(201).send(ok(await svc(req).addMyDocument(staffOf(req), req.body))),
  );
  app.post<{ Body: RenewalInput }>(
    '/me/registration-renewal',
    { schema: { ...V.renewalSchema, ...routeDocs(D.requestRenewal) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).requestRenewal(staffOf(req), req.body)),
  );
};
