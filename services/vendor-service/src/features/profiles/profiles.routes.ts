import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { admin, adminWrite, callerOf, publicLimit, vendorUser } from '../../middleware/guards.js';
import { pageOf } from '../../shared/helpers.js';
import { PROFILE_DOCS as D } from './profiles.docs.js';
import type { ProfilePatch } from './profiles.service.js';
import { documentTypeSchema, documentTypesQuery, listProfilesSchema, reasonCodeSchema, reasonCodesQuery, statusSchema, updateProfileSchema } from './profiles.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('profilesService');
const master = (req: FastifyRequest) => req.diScope.resolve('vendorMaster');

/** `/admin/vendors/profiles` (gateway `/v1/admin/vendors/profiles`). */
export const profilesAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { q?: string; status?: string; kycStatus?: string; cursor?: string; limit: number } }>(
    '/',
    { schema: { ...listProfilesSchema, ...routeDocs(D.list) }, preHandler: admin('vendors.view') },
    async (req) => paginated(pageOf(await svc(req).list(req.query), req.query.limit)),
  );
  app.get<{ Params: { id: string } }>('/:id', { schema: { params: updateProfileSchema.params, ...routeDocs(D.get) }, preHandler: admin('vendors.view') }, async (req) =>
    ok(await svc(req).get(callerOf(req), req.params.id)),
  );
  app.patch<{ Params: { id: string }; Body: ProfilePatch }>(
    '/:id',
    { schema: { ...updateProfileSchema, ...routeDocs(D.update) }, preHandler: adminWrite('vendors.update') },
    async (req) => ok(await svc(req).update(callerOf(req), req.params.id, req.body)),
  );
  app.post<{ Params: { id: string }; Body: { version: number; reason: string } }>(
    '/:id/suspend',
    { schema: { ...statusSchema, ...routeDocs(D.suspend) }, preHandler: adminWrite('vendors.suspend') },
    async (req) => ok(await svc(req).setStatus(callerOf(req), req.params.id, 'SUSPENDED', req.body.version, req.body.reason)),
  );
  app.post<{ Params: { id: string }; Body: { version: number; reason: string } }>(
    '/:id/reactivate',
    { schema: { ...statusSchema, ...routeDocs(D.reactivate) }, preHandler: adminWrite('vendors.suspend') },
    async (req) => ok(await svc(req).setStatus(callerOf(req), req.params.id, 'ACTIVE', req.body.version, req.body.reason)),
  );
};

/** `/admin/vendors/master` — master #18 / #20 editors. */
export const masterAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get('/document-types', { schema: routeDocs(D.docTypesAdmin), preHandler: admin('vendors.view') }, async (req) => ok(await master(req).allDocumentTypes()));
  app.put<{ Params: { key: string }; Body: Parameters<ReturnType<typeof master>['upsertDocumentType']>[2] }>(
    '/document-types/:key',
    { schema: { ...documentTypeSchema, ...routeDocs(D.saveDocType) }, preHandler: adminWrite('vendors.manage') },
    async (req) => ok(await master(req).upsertDocumentType(callerOf(req), req.params.key, req.body)),
  );
  app.put<{ Params: { type: string; code: string }; Body: { label: string; active: boolean; sortOrder: number; reason: string } }>(
    '/reason-codes/:type/:code',
    { schema: { ...reasonCodeSchema, ...routeDocs(D.saveReasonCode) }, preHandler: adminWrite('vendors.manage') },
    async (req) => ok(await master(req).upsertReasonCode(callerOf(req), req.params.type, req.params.code, req.body)),
  );
};

/** `/vendor/master` + `/vendor/nodes` (gateway `/v1/vendor/...`). #17 / #18 are public (onboarding). */
export const masterVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get('/master/product-categories', { schema: routeDocs(D.categories), preHandler: publicLimit('master-read', 120, 60) }, async (req) => ok(await master(req).categories()));
  app.get<{ Querystring: { categoryId?: string } }>(
    '/master/document-types',
    { schema: { ...documentTypesQuery, ...routeDocs(D.documentTypes) }, preHandler: publicLimit('master-read', 120, 60) },
    async (req) => ok(await master(req).documentTypes(req.query.categoryId)),
  );
  app.get('/master/territories', { schema: routeDocs(D.territories), preHandler: vendorUser }, async (req) => ok(await master(req).territories()));
  app.get<{ Querystring: { type?: string } }>(
    '/master/reason-codes',
    { schema: { ...reasonCodesQuery, ...routeDocs(D.reasonCodes) }, preHandler: vendorUser },
    async (req) => ok(await master(req).reasonCodes(req.query.type)),
  );
  app.get('/nodes', { schema: routeDocs(D.nodes), preHandler: vendorUser }, async (req) => ok(await master(req).nodes()));
};
