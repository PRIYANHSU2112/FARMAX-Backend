import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, adminWrite, callerOf, vendor, vendorCallerOf, vendorWrite } from '../../middleware/guards.js';
import { idParams } from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';

import { CATALOGUE_DOCS as D } from './catalogue.docs.js';
import type { CorrectionQuery } from './catalogue.repository.js';
import type { ItemState, ReasonCode } from './catalogue.rules.js';
import { V } from './catalogue.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('catalogueService');
interface P {
  Params: { id: string };
}
interface ItemQuery { state?: ItemState; q?: string; cursor?: string; limit: number }
const READ = 'vendor_portal.view';
const WRITE = 'vendor_portal.manage';
const REVIEW = 'vendors.catalogue_review';

/** Mounted at `/vendor/catalogue`. */
export const catalogueVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: ItemQuery }>('/items', { schema: { ...V.list, ...routeDocs(D.list) }, preHandler: vendor(READ) }, async (req) =>
    paginated(await svc(req).list(vendorCallerOf(req).vendorId, req.query)),
  );
  app.get<P>('/items/:id', { schema: { ...idParams, ...routeDocs(D.get) }, preHandler: vendor(READ) }, async (req) => ok(await svc(req).get(vendorCallerOf(req).vendorId, req.params.id)));
  app.get<P>('/items/:id/storefront-preview', { schema: { ...idParams, ...routeDocs(D.preview) }, preHandler: vendor(READ) }, async (req) =>
    ok(await svc(req).preview(vendorCallerOf(req).vendorId, req.params.id)),
  );
  app.post<{ Params: { id: string; fieldKey: string } }>('/items/:id/fields/:fieldKey/verify', { schema: { ...V.field, ...routeDocs(D.verifyField) }, preHandler: vendorWrite(WRITE) }, async (req) =>
    ok(await svc(req).verifyField(vendorCallerOf(req), req.params.id, req.params.fieldKey)),
  );
  app.post<P>('/items/:id/verify', { schema: { ...idParams, ...routeDocs(D.verifyItem) }, preHandler: vendorWrite(WRITE) }, async (req) => ok(await svc(req).verifyItem(vendorCallerOf(req), req.params.id)));
  app.post<P & { Body: { fieldKey: string; requested: string; reasonCode: ReasonCode; note?: string | null; receipt?: string | null } }>(
    '/items/:id/corrections',
    { schema: { ...idParams, ...V.correction, ...routeDocs(D.correct) }, preHandler: vendorWrite(WRITE) },
    (req, reply) => sendIdempotent(req, reply, 'catalogue.correction', 201, () => svc(req).requestCorrection(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.get<P>('/items/:id/corrections', { schema: { ...idParams, ...routeDocs(D.corrections) }, preHandler: vendor(READ) }, async (req) =>
    ok(await svc(req).corrections(vendorCallerOf(req).vendorId, req.params.id)),
  );
  app.get<P>('/items/:id/versions', { schema: { ...idParams, ...routeDocs(D.versions) }, preHandler: vendor(READ) }, async (req) =>
    ok(await svc(req).versions(vendorCallerOf(req).vendorId, req.params.id)),
  );
  app.get<{ Params: { id: string; v: number } }>('/items/:id/versions/:v/diff', { schema: { ...V.diff, ...routeDocs(D.diff) }, preHandler: vendor(READ) }, async (req) =>
    ok(await svc(req).diff(vendorCallerOf(req).vendorId, req.params.id, req.params.v)),
  );
};

/** Mounted at `/admin/vendors/catalogue`. */
export const catalogueAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: ItemQuery & { vendorId: string } }>('/items', { schema: { ...V.adminItems, ...routeDocs(D.adminItems) }, preHandler: admin(REVIEW) }, async (req) => {
    const { vendorId, ...q } = req.query;
    const page = await svc(req).list(vendorId, q);
    return paginated({ ...page, items: page.items.map((i) => ({ ...i, vendorId })) });
  });
  app.post<{ Params: { vendorId: string; variantId: string }; Body: { reason: string } }>('/items/:vendorId/:variantId/waive', { schema: { ...V.waive, ...routeDocs(D.waive) }, preHandler: adminWrite(REVIEW) }, async (req) =>
    ok(await svc(req).waive(callerOf(req), req.params.vendorId, req.params.variantId, req.body.reason)),
  );
  app.get<{ Querystring: CorrectionQuery }>('/corrections', { schema: { ...V.corrections, ...routeDocs(D.adminCorrections) }, preHandler: admin(REVIEW) }, async (req) =>
    paginated(await svc(req).adminCorrections(req.query)),
  );
  app.get<P>('/corrections/:id', { schema: { ...idParams, ...routeDocs(D.adminCorrection) }, preHandler: admin(REVIEW) }, async (req) => ok(await svc(req).adminCorrection(req.params.id)));
  app.get<P>('/corrections/:id/evidence', { schema: { ...idParams, ...routeDocs(D.evidence) }, preHandler: admin(REVIEW) }, async (req, reply) => {
    const f = await svc(req).evidence(req.params.id);
    return reply
      .header('content-type', f.mime)
      .header('content-disposition', `attachment; filename="${f.fileName.replace(/[^\w.-]/g, '_')}"`)
      .header('cache-control', 'private, no-store')
      .send(f.body);
  });
  for (const [action, status] of [
    ['approve', 'APPROVED'],
    ['reject', 'REJECTED'],
  ] as const)
    app.post<P & { Body: { expectedVersion: number; reason: string } }>(`/corrections/:id/${action}`, { schema: { ...idParams, ...V.decide, ...routeDocs(D[action]) }, preHandler: adminWrite(REVIEW) }, async (req) =>
      ok(await svc(req).decide(callerOf(req), req.params.id, status, req.body)),
    );
};
