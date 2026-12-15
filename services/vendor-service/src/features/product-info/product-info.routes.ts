import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, adminWrite, callerOf, vendor, vendorCallerOf, vendorWrite } from '../../middleware/guards.js';
import { ID, idParams } from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';

import { PRODUCT_INFO_DOCS as D } from './product-info.docs.js';
import { listingGuidePdf } from './product-info.pdf.js';
import type { UploadQuery } from './product-info.repository.js';
import { templateCsv } from './product-info.rules.js';
import { UPLOAD_BODY_LIMIT, V, decide } from './product-info.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('productInfoService');

/** Mounted at `/vendor/product-info`. */
export const productInfoVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { file: 'template' | 'listing-guide' } }>('/template', { schema: { ...V.template, ...routeDocs(D.template) }, preHandler: vendor('vendor_portal.view') }, async (req, reply) => {
    const guide = req.query.file === 'listing-guide';
    return reply
      .header('content-type', guide ? 'application/pdf' : 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${guide ? 'farmx-listing-guide.pdf' : 'farmx-product-template.csv'}"`)
      .header('cache-control', 'private, max-age=3600')
      .send(guide ? await listingGuidePdf() : templateCsv());
  });
  app.post<{ Body: { fileName: string; content: string } }>(
    '/uploads',
    { bodyLimit: UPLOAD_BODY_LIMIT + 1_000, schema: { ...V.upload, ...routeDocs(D.upload) }, preHandler: vendorWrite('vendor_portal.manage') },
    (req, reply) => sendIdempotent(req, reply, 'product-info.upload', 201, () => svc(req).upload(vendorCallerOf(req), req.body)),
  );
  app.get<{ Querystring: { cursor?: string; limit: number } }>('/uploads', { schema: { ...V.list, ...routeDocs(D.list) }, preHandler: vendor('vendor_portal.view') }, async (req) =>
    paginated(await svc(req).list(vendorCallerOf(req), req.query)),
  );
  app.get<{ Params: { id: string } }>('/uploads/:id', { schema: { ...idParams, ...routeDocs(D.get) }, preHandler: vendor('vendor_portal.view') }, async (req) =>
    ok(await svc(req).get(vendorCallerOf(req), req.params.id)),
  );
  app.patch<{ Params: { id: string; rowId: string }; Body: { values: Record<string, string> } }>(
    '/uploads/:id/rows/:rowId',
    { schema: { ...V.fix, ...routeDocs(D.fix) }, preHandler: vendorWrite('vendor_portal.manage') },
    async (req) => ok(await svc(req).fixRow(vendorCallerOf(req), req.params.id, req.params.rowId, req.body.values)),
  );
};

/** Mounted at `/admin/vendors/product-info`. */
export const productInfoAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: UploadQuery }>('/uploads', { schema: { ...V.adminList, ...routeDocs(D.adminList) }, preHandler: admin('vendors.catalogue_review') }, async (req) =>
    paginated(await svc(req).adminList(req.query)),
  );
  app.get<{ Params: { id: string } }>('/uploads/:id', { schema: { ...idParams, ...routeDocs(D.adminGet) }, preHandler: admin('vendors.catalogue_review') }, async (req) =>
    ok(await svc(req).adminGet(req.params.id)),
  );
  app.post<{ Params: { id: string }; Body: { expectedVersion: number; reason: string } }>(
    '/uploads/:id/approve-good',
    { schema: { ...idParams, body: decide, ...routeDocs(D.approveGood) }, preHandler: adminWrite('vendors.catalogue_review') },
    async (req) => ok(await svc(req).approveGood(callerOf(req), req.params.id, req.body)),
  );
  app.post<{ Params: { rowId: string }; Body: { expectedVersion: number; reason: string; variantId?: string | null } }>(
    '/rows/:rowId/approve',
    { schema: { ...V.rowParams, body: decide.keys({ variantId: ID.allow(null) }), ...routeDocs(D.approveRow) }, preHandler: adminWrite('vendors.catalogue_review') },
    async (req) => ok(await svc(req).approveRow(callerOf(req), req.params.rowId, req.body)),
  );
  app.post<{ Params: { rowId: string }; Body: { expectedVersion: number; reason: string } }>(
    '/rows/:rowId/reject',
    { schema: { ...V.rowParams, body: decide, ...routeDocs(D.rejectRow) }, preHandler: adminWrite('vendors.catalogue_review') },
    async (req) => ok(await svc(req).rejectRow(callerOf(req), req.params.rowId, req.body)),
  );
};
