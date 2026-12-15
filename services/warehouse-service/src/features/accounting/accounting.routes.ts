import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type Audience, audRead, audWrite, callerOf } from '../../middleware/guards.js';
import { pageBody } from '../../middleware/paging.js';
import { accountingDocs } from './accounting.docs.js';
import type { CaptureInput, DocumentsQuery } from './accounting.types.js';
import * as V from './accounting.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('accountingService');
interface IdP {
  Params: { id: string };
}

/** D-78 D5 (N44–N49), both audiences (admin = GLOBAL grants). */
export const accountingRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = accountingDocs(aud);
    app.get<{ Querystring: DocumentsQuery }>(
      '/stock/accounting/documents',
      { schema: { ...V.documentsQuery, ...routeDocs(D.list) }, preHandler: audRead(aud, 'inventory.view') },
      async (req) => {
        const r = await svc(req).documents(callerOf(req), req.query);
        const body = pageBody(r.page);
        return { ...body, meta: { ...body.meta, summary: r.summary } };
      },
    );
    app.get<IdP>(
      '/stock/accounting/documents/:id',
      { schema: { ...V.idParams, ...routeDocs(D.get) }, preHandler: audRead(aud, 'inventory.view') },
      async (req) => ok(await svc(req).detail(callerOf(req), req.params.id)),
    );
    app.post<IdP & { Body: CaptureInput }>(
      '/receiving/:id/supplier-invoice',
      { schema: { ...V.captureSchema, ...routeDocs(D.capture) }, preHandler: audWrite(aud, 'inventory.receive') },
      async (req, reply) =>
        reply
          .code(201)
          .send(ok(await svc(req).capture(callerOf(req), req.params.id, req.headers['idempotency-key'] as string, req.body))),
    );
    app.post<IdP & { Body: { expectedVersion: number; note?: string | null } }>(
      '/stock/accounting/documents/:id/verify',
      { schema: { ...V.verifySchema, ...routeDocs(D.verify) }, preHandler: audWrite(aud, 'accounting.verify') },
      async (req) => ok(await svc(req).verify(callerOf(req), req.params.id, req.body)),
    );
    app.post<IdP & { Body: { expectedVersion: number; note?: string | null } }>(
      '/stock/accounting/documents/:id/approve',
      { schema: { ...V.approveSchema, ...routeDocs(D.approve) }, preHandler: audWrite(aud, 'accounting.post') },
      async (req) => ok(await svc(req).approve(callerOf(req), req.params.id, req.body)),
    );
    app.post<IdP & { Body: { expectedVersion: number; reason: string } }>(
      '/stock/accounting/documents/:id/reject',
      { schema: { ...V.rejectSchema, ...routeDocs(D.reject) }, preHandler: audWrite(aud, 'accounting.verify') },
      async (req) => ok(await svc(req).reject(callerOf(req), req.params.id, req.body)),
    );
  };
