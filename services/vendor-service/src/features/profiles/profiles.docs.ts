import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, AUTH_VENDOR, VENDOR_ONBOARDING_TAG, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';

const id = Joi.string().guid();
const day = Joi.string().example('2027-03-31');
const at = Joi.date().iso();

export const profileSchema = Joi.object({
  id,
  code: Joi.string().allow(null),
  tradeName: Joi.string(),
  legalName: Joi.string().allow(null),
  gstin: Joi.string().allow(null),
  legacyGstin: Joi.string().allow(null).description('Backfill: a GSTIN shared by several warehouse vendors (Duplicate GSTIN task)'),
  pan: Joi.string().allow(null).description('Masked unless the caller holds vendors.kyc_view (read audited)'),
  cin: Joi.string().allow(null),
  stateCode: Joi.string().allow(null),
  address: Joi.object().allow(null),
  contactName: Joi.string().allow(null),
  phone: Joi.string().allow(null),
  email: Joi.string().allow(null),
  signatoryName: Joi.string().allow(null),
  signatoryAadhaarLast4: Joi.string().allow(null).description('Last 4 digits only; the full number is never stored'),
  categoryIds: Joi.array().items(id),
  kycStatus: Joi.string().valid('LEGACY_UNVERIFIED', 'VERIFIED'),
  kycVerifiedAt: at.allow(null),
  status: Joi.string().valid('ACTIVE', 'SUSPENDED', 'INACTIVE'),
  coverage: Joi.object().pattern(Joi.string(), day.allow(null)).description('categoryId → covered until (null = uncovered); only categories that need a licence'),
  coverageComputedOn: day.allow(null),
  licenceValidUntil: day.allow(null),
  sourceKey: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
}).meta({ className: 'VendorProfile' });

const docType = Joi.object({
  code: Joi.string().description('= key (vendor master #18 only)'),
  key: Joi.string(),
  label: Joi.string(),
  kind: Joi.string().valid('DOCUMENT', 'LICENCE', 'CERTIFICATION'),
  categoryIds: Joi.array().items(id).description('Empty = every category (LICENCE: empty = not category-bound, never blocks)'),
  mandatory: Joi.boolean(),
  requiresExpiry: Joi.boolean(),
  active: Joi.boolean(),
  sortOrder: Joi.number().integer(),
}).meta({ className: 'VendorDocumentType' });
const reasonCode = Joi.object({ type: Joi.string(), code: Joi.string(), label: Joi.string(), active: Joi.boolean(), sortOrder: Joi.number().integer() }).meta({ className: 'VendorReasonCode' });
const node = Joi.object({
  id,
  code: Joi.string(),
  name: Joi.string(),
  type: Joi.string(),
  status: Joi.string().valid('OPEN', 'DEGRADED', 'CLOSED'),
  city: Joi.string().allow(null),
  district: Joi.string().allow(null),
  failoverNodeId: id.allow(null).description('Not modelled yet (null)'),
});

const admin = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const vendor = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);
const open = docOf(VENDOR_ONBOARDING_TAG, null);

export const PROFILE_DOCS = {
  list: admin('List vendors', 'Vendor profiles (one per warehouse vendor; same id). Search by trade / legal name, code or GSTIN.', 'vendors.view', Joi.array().items(profileSchema), { paginated: true }),
  get: admin('Get a vendor', 'PAN / CIN are masked unless you hold `vendors.kyc_view` (that read is audited).', 'vendors.view', profileSchema, { errors: [404] }),
  update: admin(
    'Update a vendor profile',
    'Manual edit with a reason (audited). Legal name, GSTIN, PAN, CIN and the signatory need `vendors.kyc_review`. Sends `vendor.profile_updated.v1` so warehouse, ads and the catalogue follow. 409 `GSTIN_IN_USE`, `VERSION_CONFLICT`.',
    'vendors.update',
    profileSchema,
    { write: true },
  ),
  suspend: admin('Suspend a vendor', 'Status SUSPENDED with a reason (audited); the snapshot goes to warehouse / ads.', 'vendors.suspend', profileSchema, { write: true }),
  reactivate: admin('Re-activate a vendor', 'SUSPENDED → ACTIVE with a reason (audited).', 'vendors.suspend', profileSchema, { write: true }),
  docTypesAdmin: admin('All document types', 'Including inactive ones (master #18 editor).', 'vendors.view', Joi.array().items(docType), { errors: [] }),
  saveDocType: admin(
    'Save a document type',
    'Create or change a document / licence / certification type. A LICENCE type with categories makes those categories need it (licence coverage). Audited.',
    'vendors.manage',
    docType,
    { write: true, errors: [422] },
  ),
  saveReasonCode: admin('Save a reason code', 'Create or change a reason code of a type (master #20). Audited.', 'vendors.manage', reasonCode, { write: true, errors: [422] }),
  categories: open(
    'Product categories (#17)',
    'Catalogue categories as one flat list in tree order (parents first): `code` = category id, `parent` = parent id (null = top level). Cached 10 min. Public (onboarding).',
    null,
    Joi.array().items(Joi.object({ code: id, label: Joi.string(), parent: id.allow(null), depth: Joi.number().integer() })),
    { errors: [503] },
  ),
  documentTypes: open('Document types (#18)', 'Mandatory documents, licences and certifications, optionally for one category. Public (onboarding).', null, Joi.array().items(docType), { errors: [422] }),
  territories: vendor(
    'Territories (#19)',
    'Flat list from farm-service, cached 10 min: each territory (`parent` null; `code` = the farm territory code leads and territory offers use) followed by its mandals (`parent` = territory code).',
    null,
    Joi.array().items(Joi.object({ code: Joi.string(), label: Joi.string(), parent: Joi.string().allow(null), district: Joi.string().description('District name (warehouse service areas)') }).meta({ className: 'VendorTerritory' })),
    { errors: [503] },
  ),
  reasonCodes: vendor('Reason codes (#20)', 'Active reason codes, optionally of one type.', null, Joi.array().items(reasonCode), { errors: [422] }),
  nodes: vendor('Nodes (#16)', 'FarmX warehouses / depots with a status (OPEN · DEGRADED · CLOSED), cached 10 min.', null, Joi.array().items(node), { errors: [503] }),
};
