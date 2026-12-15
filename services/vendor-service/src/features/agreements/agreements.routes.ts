import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import { admin, adminWrite, callerOf, vendor, vendorCallerOf, vendorWrite } from '../../middleware/guards.js';
import { idParams } from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { AGREEMENT_ADMIN_DOCS as AD, AGREEMENT_DOCS as D } from './agreements.docs.js';
import type { AgreementQuery } from './agreements.repository.js';
import type { AgreementInput } from './agreements.service.js';
import * as V from './agreements.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('agreementsService');
interface P { Params: { id: string } }
type Decide = P & { Body: { expectedVersion: number; reason: string } };
const sendPdf = (reply: FastifyReply, f: { name: string; mime: string; body: Buffer }) =>
  reply.header('content-type', f.mime).header('content-disposition', `attachment; filename="${f.name}"`).header('cache-control', 'private, no-store').send(f.body);

/** Mounted at `/admin/vendors/agreements` (gateway `/v1/admin/vendors/agreements`). */
export const agreementsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: AgreementQuery }>('/', { schema: { ...V.listSchema, ...routeDocs(AD.list) }, preHandler: admin('vendors.view') }, async (req) => paginated(await svc(req).list(req.query)));
  app.get<P>('/:id', { schema: { ...idParams, ...routeDocs(AD.get) }, preHandler: admin('vendors.view') }, async (req) => ok(await svc(req).get(req.params.id)));
  app.get<P>('/:id/pdf', { schema: { ...idParams, ...routeDocs(AD.pdf) }, preHandler: admin('vendors.view') }, async (req, reply) => sendPdf(reply, await svc(req).pdf(req.params.id)));
  app.post<{ Body: AgreementInput }>('/', { schema: { ...V.createSchema, ...routeDocs(AD.create) }, preHandler: adminWrite('vendors.agreements') }, (req, reply) =>
    sendIdempotent(req, reply, 'agreement.create', 201, () => svc(req).create(callerOf(req), req.body)),
  );
  app.put<P & { Body: AgreementInput & { expectedVersion: number } }>('/:id', { schema: { ...V.updateSchema, ...routeDocs(AD.update) }, preHandler: adminWrite('vendors.agreements') }, async (req) =>
    ok(await svc(req).updateDraft(callerOf(req), req.params.id, req.body)),
  );
  for (const action of ['send', 'withdraw', 'countersign', 'terminate'] as const)
    app.post<Decide>(`/:id/${action}`, { schema: { ...V.decideSchema, ...routeDocs(AD[action]) }, preHandler: adminWrite('vendors.agreements') }, async (req) =>
      ok(await svc(req)[action](callerOf(req), req.params.id, req.body)),
    );
};

/** Mounted at `/vendor/agreements` (gateway `/v1/vendor/agreements`). */
export const agreementsVendorRoutes: FastifyPluginAsync = async (app) => {
  const P_READ = 'vendor_portal.agreements';
  app.get('/', { schema: routeDocs(D.list), preHandler: vendor(P_READ) }, async (req) => ok(await svc(req).vendorList(vendorCallerOf(req))));
  app.get<P>('/:id', { schema: { ...idParams, ...routeDocs(D.get) }, preHandler: vendor(P_READ) }, async (req) => ok(await svc(req).vendorGet(vendorCallerOf(req), req.params.id)));
  app.get<P>('/:id/download', { schema: { ...idParams, ...routeDocs(D.download) }, preHandler: vendor(P_READ) }, async (req, reply) =>
    sendPdf(reply, await svc(req).vendorPdf(vendorCallerOf(req), req.params.id)),
  );
  app.post<P & { Body: { riskClausesAcknowledged: boolean } }>('/:id/esign/initiate', { schema: { ...V.initiateSchema, ...routeDocs(D.initiate) }, preHandler: vendorWrite(P_READ) }, async (req) =>
    ok(await svc(req).initiate(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.post<P & { Body: { txnId: string; otp: string } }>('/:id/esign/complete', { schema: { ...V.completeSchema, ...routeDocs(D.complete) }, preHandler: vendorWrite(P_READ) }, async (req) =>
    ok(await svc(req).complete(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.post<P & { Body: { reason: string } }>('/:id/decline', { schema: { ...V.declineSchema, ...routeDocs(D.decline) }, preHandler: vendorWrite(P_READ) }, async (req) =>
    ok(await svc(req).decline(vendorCallerOf(req), req.params.id, req.body)),
  );
};
