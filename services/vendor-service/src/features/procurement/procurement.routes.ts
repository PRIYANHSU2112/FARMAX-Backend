import { internalAuth } from '@farmx/common/middleware';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import { admin, adminWrite, callerOf, vendor, vendorCallerOf, vendorWrite } from '../../middleware/guards.js';
import { idParams } from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';

import { PROCUREMENT_DOCS as D } from './procurement.docs.js';
import type { DocType, LineEdit } from './procurement.rules.js';
import { V } from './procurement.validation.js';

const quotes = (req: FastifyRequest) => req.diScope.resolve('quotationsService');
const orders = (req: FastifyRequest) => req.diScope.resolve('purchaseOrdersService');
interface P {
  Params: { id: string };
}
interface Page {
  cursor?: string;
  limit: number;
}
type CreateBody = Parameters<ReturnType<typeof quotes>['create']>[1];
type DispatchBody = Parameters<ReturnType<typeof orders>['dispatch']>[2];
interface DocBody {
  type: DocType;
  receipt: string;
  docNo?: string | null;
  amount?: number | null;
  validUntil?: string | null;
}
const PORTAL = 'vendor_portal.procurement';
const VIEW = 'procurement.view';
const MANAGE = 'procurement.manage';

const sendFile = (reply: FastifyReply, f: { body: Buffer; mime: string; fileName: string }) =>
  reply
    .header('content-type', f.mime)
    .header('content-disposition', `attachment; filename="${f.fileName.replace(/[^\w.-]/g, '_')}"`)
    .header('cache-control', 'private, no-store')
    .send(f.body);

/** Mounted at `/vendor` (D-79 P6 #57–68): the caller's own vendor only. */
export const procurementVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get('/rate-card', { schema: routeDocs(D.rateCard), preHandler: vendor(PORTAL) }, async (req) => ok(await quotes(req).rateCard(vendorCallerOf(req).vendorId)));
  app.get<{ Querystring: Page & { status?: string } }>('/quotations', { schema: { ...V.quotations, ...routeDocs(D.quotations) }, preHandler: vendor(PORTAL) }, async (req) =>
    paginated(await quotes(req).list({ ...req.query, vendorId: vendorCallerOf(req).vendorId })),
  );
  app.post<{ Body: CreateBody }>('/quotations', { schema: { ...V.create, ...routeDocs(D.create) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'procurement.quotation_create', 201, () => quotes(req).create(vendorCallerOf(req), req.body)),
  );
  app.get<P>('/quotations/:id', { schema: { ...idParams, ...routeDocs(D.quotation) }, preHandler: vendor(PORTAL) }, async (req) => ok(await quotes(req).get(vendorCallerOf(req).vendorId, req.params.id)));
  app.patch<P & { Body: { lines?: LineEdit[]; warehouseId?: string | null; validUntil?: string; note?: string | null; expectedVersion?: number } }>(
    '/quotations/:id',
    { schema: { ...V.update, ...routeDocs(D.update) }, preHandler: vendorWrite(PORTAL) },
    async (req) => ok(await quotes(req).update(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.post<P>('/quotations/:id/submit', { schema: { ...idParams, ...routeDocs(D.submit) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'procurement.quotation_submit', 200, () => quotes(req).submit(vendorCallerOf(req), req.params.id)),
  );
  app.post<P & { Body: { reason: string } }>('/quotations/:id/withdraw', { schema: { ...V.withdraw, ...routeDocs(D.withdraw) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'procurement.quotation_withdraw', 200, () => quotes(req).withdraw(vendorCallerOf(req), req.params.id, req.body.reason)),
  );
  app.get<{ Querystring: Page }>('/purchase-orders', { schema: { ...V.orders, ...routeDocs(D.orders) }, preHandler: vendor(PORTAL) }, async (req) =>
    paginated(await orders(req).list(vendorCallerOf(req).vendorId, req.query)),
  );
  app.get<P>('/purchase-orders/:id', { schema: { ...idParams, ...routeDocs(D.order) }, preHandler: vendor(PORTAL) }, async (req) => ok(await orders(req).get(vendorCallerOf(req).vendorId, req.params.id)));
  app.get<P>('/purchase-orders/:id/documents', { schema: { ...idParams, ...routeDocs(D.documents) }, preHandler: vendor(PORTAL) }, async (req) =>
    ok(await orders(req).documents(vendorCallerOf(req).vendorId, req.params.id)),
  );
  app.post<P & { Body: DocBody }>('/purchase-orders/:id/documents', { schema: { ...V.document, ...routeDocs(D.upload) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'procurement.po_document', 201, () => orders(req).uploadDocument(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.get<{ Params: { id: string; docId: string } }>('/purchase-orders/:id/documents/:docId/file', { schema: { ...V.documentFile, ...routeDocs(D.file) }, preHandler: vendor(PORTAL) }, async (req, reply) =>
    sendFile(reply, await orders(req).documentFile(vendorCallerOf(req).vendorId, req.params.id, req.params.docId)),
  );
  app.post<P & { Body: DispatchBody }>('/purchase-orders/:id/dispatch', { schema: { ...V.dispatch, ...routeDocs(D.dispatch) }, preHandler: vendorWrite(PORTAL) }, (req, reply) =>
    sendIdempotent(req, reply, 'procurement.dispatch', 201, () => orders(req).dispatch(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.get<P>('/purchase-orders/:id/three-way-match', { schema: { ...idParams, ...routeDocs(D.match) }, preHandler: vendor(PORTAL) }, async (req) =>
    ok(await orders(req).threeWayMatch(vendorCallerOf(req).vendorId, req.params.id)),
  );
};

/** Mounted at `/admin/vendors/procurement`: the quotations desk and vendor POs as the vendor sees them. */
export const procurementAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: Page & { status?: string; vendorId?: string } }>('/quotations', { schema: { ...V.adminQuotations, ...routeDocs(D.adminQuotations) }, preHandler: admin(VIEW) }, async (req) =>
    paginated(await quotes(req).list(req.query)),
  );
  app.get<P>('/quotations/:id', { schema: { ...idParams, ...routeDocs(D.adminQuotation) }, preHandler: admin(VIEW) }, async (req) => ok(await quotes(req).adminGet(req.params.id)));
  app.post<P & { Body: { destWarehouseId: string; requiredBy: string; note?: string | null; expectedVersion: number } }>(
    '/quotations/:id/accept',
    { schema: { ...V.accept, ...routeDocs(D.accept) }, preHandler: adminWrite(MANAGE) },
    (req, reply) => sendIdempotent(req, reply, 'procurement.quotation_accept', 200, () => quotes(req).accept(callerOf(req), req.params.id, req.body)),
  );
  app.post<P & { Body: { reason: string; expectedVersion: number } }>('/quotations/:id/return', { schema: { ...V.decide, ...routeDocs(D.returnQ) }, preHandler: adminWrite(MANAGE) }, (req, reply) =>
    sendIdempotent(req, reply, 'procurement.quotation_return', 200, () => quotes(req).decide(callerOf(req), req.params.id, 'RETURNED', req.body)),
  );
  app.post<P & { Body: { reason: string; expectedVersion: number } }>('/quotations/:id/reject', { schema: { ...V.decide, ...routeDocs(D.reject) }, preHandler: adminWrite(MANAGE) }, (req, reply) =>
    sendIdempotent(req, reply, 'procurement.quotation_reject', 200, () => quotes(req).decide(callerOf(req), req.params.id, 'REJECTED', req.body)),
  );
  app.get<{ Querystring: { vendorId: string } }>('/rate-cards', { schema: { ...V.rateCard, ...routeDocs(D.adminRateCard) }, preHandler: admin(VIEW) }, async (req) => ok(await quotes(req).rateCard(req.query.vendorId)));
  app.get<{ Querystring: Page & { vendorId: string } }>('/purchase-orders', { schema: { ...V.adminOrders, ...routeDocs(D.adminOrders) }, preHandler: admin(VIEW) }, async (req) => {
    const { vendorId, ...q } = req.query;
    const page = await orders(req).list(vendorId, q);
    return paginated({ ...page, items: page.items.map((i) => ({ ...i, vendorId })) });
  });
  app.get<P & { Querystring: { vendorId: string } }>('/purchase-orders/:id', { schema: { ...V.adminOrder, ...routeDocs(D.adminOrder) }, preHandler: admin(VIEW) }, async (req) =>
    ok({ ...(await orders(req).get(req.query.vendorId, req.params.id)), vendorId: req.query.vendorId }),
  );
  app.get<P & { Querystring: { vendorId: string } }>('/purchase-orders/:id/documents', { schema: { ...V.adminOrder, ...routeDocs(D.adminDocuments) }, preHandler: admin(VIEW) }, async (req) =>
    ok(await orders(req).documents(req.query.vendorId, req.params.id)),
  );
  app.get<{ Params: { id: string; docId: string } }>('/purchase-orders/:id/documents/:docId/file', { schema: { ...V.documentFile, ...routeDocs(D.adminFile) }, preHandler: admin(VIEW) }, async (req, reply) =>
    sendFile(reply, await orders(req).documentFile(null, req.params.id, req.params.docId)),
  );
  app.get<P & { Querystring: { vendorId: string } }>('/purchase-orders/:id/three-way-match', { schema: { ...V.adminOrder, ...routeDocs(D.adminMatch) }, preHandler: admin(VIEW) }, async (req) =>
    ok(await orders(req).threeWayMatch(req.query.vendorId, req.params.id)),
  );
};

/** Mounted at `/internal/procurement` (service token, never routed by the gateway, not in Swagger): warehouse #223. */
export const procurementInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.post<{ Body: Parameters<ReturnType<typeof orders>['matchForReceipt']>[0] }>(
    '/match',
    { schema: { ...V.match, hide: true }, onRequest: [internalAuth(token)], logLevel: 'warn' },
    async (req) => ok(await orders(req).matchForReceipt(req.body)),
  );
};
