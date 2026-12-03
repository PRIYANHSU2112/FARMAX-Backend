import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import {
  type Audience,
  audRead,
  audWrite,
  callerOf,
  driverOf,
  driverRead,
  driverWrite,
} from '../../middleware/guards.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { documentsDocs, driverDocumentsDocs as A } from './documents.docs.js';
import type { OwnerType } from './documents.repository.js';
import type { SubmitInput } from './documents.service.js';
import {
  approveBody,
  documentIdParams,
  documentsQuery,
  driverSubmitBody,
  rejectBody,
  staffSubmitBody,
} from './documents.validation.js';

/** Driver app `/driver-app/documents` (own documents + the default vehicle's). */
export const driverDocumentsRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('documentsService');
  app.get('/documents', { schema: routeDocs(A.mine), preHandler: driverRead }, async (req) =>
    ok(await service().mine(driverOf(req))),
  );
  app.get<{ Params: { id: string } }>(
    '/documents/:id',
    { schema: { ...documentIdParams, ...routeDocs(A.one) }, preHandler: driverRead },
    async (req) => ok(await service().mineOne(driverOf(req), req.params.id)),
  );
  app.post<{ Body: SubmitInput }>(
    '/documents',
    { schema: { ...driverSubmitBody, ...routeDocs(A.submit) }, preHandler: driverWrite },
    async (req, reply) =>
      sendIdempotent(req, reply, 'documents.submit', 201, () =>
        service().submitByDriver(driverOf(req), req.body),
      ),
  );
};

interface ListQuery {
  status?: string;
  docType?: string;
  ownerType?: OwnerType;
  ownerId?: string;
  warehouseId?: string;
  cursor?: string;
  limit: number;
}

/** Review queue + staff upload on both panels (same handlers). */
export const documentsRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = documentsDocs(aud);
    const service = () => app.diContainer.resolve('documentsService');
    app.get<{ Querystring: ListQuery }>(
      '/documents',
      {
        schema: { ...documentsQuery, ...routeDocs(D.list) },
        preHandler: audRead(aud, 'drivers.view'),
      },
      async (req) => paginated(await service().list(callerOf(req), req.query)),
    );
    app.get<{ Params: { id: string } }>(
      '/documents/:id',
      {
        schema: { ...documentIdParams, ...routeDocs(D.detail) },
        preHandler: audRead(aud, 'drivers.view'),
      },
      async (req) => ok(await service().detail(callerOf(req), req.params.id)),
    );
    app.post<{ Body: SubmitInput & { ownerId: string } }>(
      '/documents',
      {
        schema: { ...staffSubmitBody, ...routeDocs(D.submit) },
        preHandler: audWrite(aud, 'logistics.fleet_manage'),
      },
      async (req, reply) =>
        sendIdempotent(req, reply, 'documents.staff-submit', 201, () =>
          service().submitByStaff(callerOf(req), req.body),
        ),
    );
    app.post<{ Params: { id: string }; Body: { expectedVersion: number } }>(
      '/documents/:id/approve',
      {
        schema: { ...approveBody, ...routeDocs(D.approve) },
        preHandler: audWrite(aud, 'drivers.documents_review'),
      },
      async (req) =>
        ok(await service().approve(callerOf(req), req.params.id, req.body.expectedVersion)),
    );
    app.post<{ Params: { id: string }; Body: { reason: string; expectedVersion: number } }>(
      '/documents/:id/reject',
      {
        schema: { ...rejectBody, ...routeDocs(D.reject) },
        preHandler: audWrite(aud, 'drivers.documents_review'),
      },
      async (req) => ok(await service().reject(callerOf(req), req.params.id, req.body)),
    );
  };
