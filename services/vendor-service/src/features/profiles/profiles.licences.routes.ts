import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, AUTH_VENDOR, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';
import { admin, adminWrite, callerOf, vendor, vendorCallerOf, vendorWrite } from '../../middleware/guards.js';
import { DAY, EXPECTED_VERSION, ID, PAGE, REASON, idParams } from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import type { LicenceDetails, LicenceEntry } from './profiles.licences.js';
import type { LicenceQuery } from './profiles.repository.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('licencesService');
interface P { Params: { id: string } }

const NUMBER = Joi.string().trim().min(2).max(60);
const CATEGORIES = Joi.array().items(ID.required()).max(50).unique();
const RECEIPT = Joi.string().trim().max(4000).description('Signed receipt from `POST /v1/upload?purpose=vendor_document`');

const V = {
  list: { querystring: Joi.object({ vendorId: ID, status: Joi.string().valid('PENDING_VERIFY', 'VERIFIED', 'REJECTED', 'SUPERSEDED'), type: Joi.string().max(40), expiringBefore: DAY, ...PAGE }) },
  enter: {
    body: Joi.object({
      vendorId: ID.required(),
      type: Joi.string().trim().max(40).required(),
      number: NUMBER.required(),
      categoryIds: CATEGORIES.default([]),
      validFrom: DAY.allow(null),
      expiresOn: DAY.required(),
      receipt: RECEIPT.allow(null),
      reason: REASON.required(),
    }),
  },
  details: {
    ...idParams,
    body: Joi.object({ expectedVersion: EXPECTED_VERSION, number: NUMBER.required(), categoryIds: CATEGORIES.default([]), validFrom: DAY.allow(null), expiresOn: DAY.required(), reason: REASON.required() }),
  },
  decide: { ...idParams, body: Joi.object({ expectedVersion: EXPECTED_VERSION, reason: REASON.required() }) },
  renew: { ...idParams, body: Joi.object({ receipt: RECEIPT.required(), expiresOn: DAY.allow(null).description('New expiry if you know it; FarmX checks it against the document') }) },
};

const staff = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);
const band = { daysLeft: Joi.number().integer(), band: Joi.string().valid('OK', 'D90', 'D60', 'D30', 'EXPIRED') };
const licence = Joi.object({
  id: Joi.string(),
  vendorId: Joi.string(),
  type: Joi.string(),
  number: Joi.string(),
  categoryIds: Joi.array().items(Joi.string()),
  validFrom: Joi.string().allow(null),
  expiresOn: Joi.string(),
  ...band,
  status: Joi.string().valid('PENDING_VERIFY', 'VERIFIED', 'REJECTED', 'SUPERSEDED'),
  source: Joi.string().valid('STAFF', 'VENDOR'),
  renewsId: Joi.string().allow(null),
  hasFile: Joi.boolean(),
  enteredBy: Joi.string().allow(null).description('Who typed the details (cannot verify)'),
  verifiedBy: Joi.string().allow(null),
  decisionNote: Joi.string().allow(null),
  version: Joi.number().integer(),
});
const vendorLicence = Joi.object({
  licenceId: Joi.string(),
  type: Joi.string(),
  label: Joi.string(),
  number: Joi.string(),
  categoryIds: Joi.array().items(Joi.string()),
  validFrom: Joi.string().allow(null),
  expiresOn: Joi.string(),
  ...band,
  dependentListings: Joi.number().integer().allow(null).description('Listings you supply in its categories (null = catalogue did not answer)'),
  listingsAtRisk: Joi.number().integer().allow(null).description('Of those, listings no other supplier covers'),
  dependentAds: Joi.number().integer().allow(null).description('Waiting, scheduled, live or paused ads in its categories'),
  suspended: Joi.boolean().description('A category of this licence is uncovered: new quotations / POs blocked there'),
  renewal: Joi.string().valid('NONE', 'SUBMITTED', 'REJECTED'),
  renewalNote: Joi.string().allow(null),
});
const D = {
  list: staff('Vendor licences', 'Licence centre: every licence / certification (filter vendor, status, type, expiring before).', 'vendors.view', licence, { paginated: true }),
  get: staff('Vendor licence', 'One licence with who typed and who verified it.', 'vendors.view', licence),
  enter: staff('Enter a licence', 'Typed from the document (no OCR) → PENDING_VERIFY. Optional file receipt (`vendor_document`).', 'vendors.kyc_review', licence, { status: 201, write: true }),
  details: staff('Type licence details', 'PENDING_VERIFY only (vendor renewals arrive without them). You become the typist and cannot verify.', 'vendors.kyc_review', licence, { write: true }),
  verify: staff('Verify', 'PENDING_VERIFY → VERIFIED; a renewal supersedes the old licence; coverage recomputed and sent to warehouse, ads and catalogue. 409 SOD_VIOLATION for the typist, DETAILS_NEEDED before details are typed.', 'vendors.kyc_review', licence, { write: true }),
  reject: staff('Reject', 'PENDING_VERIFY → REJECTED (reason shown to the vendor for renewals).', 'vendors.kyc_review', licence, { write: true }),
  file: staff('Licence file', 'The uploaded copy, streamed (audited).', 'vendors.kyc_view', undefined, { errors: [404, 409] }),
  vendorList: vdoc('Licences (#109)', 'Current licences with 90 / 60 / 30-day bands, dependent listings and ads, suspension and renewal status.', 'vendor_portal.view', Joi.array().items(vendorLicence), { errors: [403] }),
  renew: vdoc(
    'Upload a renewal (#110)',
    'Upload the renewed document first (`POST /v1/upload?purpose=vendor_document`), then send its receipt. FarmX types and verifies it; the old licence counts until then. 409 RENEWAL_PENDING when one is already open.',
    'vendor_portal.licences',
    Joi.object({ licenceId: Joi.string(), renewalId: Joi.string(), renewal: Joi.string() }),
    { status: 201, errors: [403, 404, 409, 422] },
  ),
};

/** Mounted at `/admin/vendors/licences` (gateway `/v1/admin/vendors/licences`). */
export const licencesAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: LicenceQuery }>('/', { schema: { ...V.list, ...routeDocs(D.list) }, preHandler: admin('vendors.view') }, async (req) => paginated(await svc(req).list(req.query)));
  app.get<P>('/:id', { schema: { ...idParams, ...routeDocs(D.get) }, preHandler: admin('vendors.view') }, async (req) => ok(await svc(req).get(req.params.id)));
  app.get<P>('/:id/file', { schema: { ...idParams, ...routeDocs(D.file) }, preHandler: admin('vendors.kyc_view') }, async (req, reply) => {
    const f = await svc(req).file(callerOf(req), req.params.id);
    return reply.header('content-type', f.mime).header('content-disposition', `attachment; filename="${encodeURIComponent(f.fileName)}"`).header('cache-control', 'private, no-store').send(f.body);
  });
  app.post<{ Body: LicenceEntry }>('/', { schema: { ...V.enter, ...routeDocs(D.enter) }, preHandler: adminWrite('vendors.kyc_review') }, (req, reply) =>
    sendIdempotent(req, reply, 'licence.enter', 201, () => svc(req).enter(callerOf(req), req.body)),
  );
  app.put<P & { Body: LicenceDetails }>('/:id', { schema: { ...V.details, ...routeDocs(D.details) }, preHandler: adminWrite('vendors.kyc_review') }, async (req) =>
    ok(await svc(req).details(callerOf(req), req.params.id, req.body)),
  );
  for (const action of ['verify', 'reject'] as const)
    app.post<P & { Body: { expectedVersion: number; reason: string } }>(`/:id/${action}`, { schema: { ...V.decide, ...routeDocs(D[action]) }, preHandler: adminWrite('vendors.kyc_review') }, async (req) =>
      ok(await svc(req)[action](callerOf(req), req.params.id, req.body)),
    );
};

/** Mounted at `/vendor/licences` (gateway `/v1/vendor/licences`); registry checks (#111) live in applications. */
export const licencesVendorRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { schema: routeDocs(D.vendorList), preHandler: vendor('vendor_portal.view') }, async (req) => ok(await svc(req).vendorList(vendorCallerOf(req))));
  app.post<P & { Body: { receipt: string; expiresOn?: string | null } }>('/:id/renew', { schema: { ...V.renew, ...routeDocs(D.renew) }, preHandler: vendorWrite('vendor_portal.licences') }, async (req, reply) =>
    reply.code(201).send(ok(await svc(req).renew(vendorCallerOf(req), req.params.id, req.body))),
  );
};
