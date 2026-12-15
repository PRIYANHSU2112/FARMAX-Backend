import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, AUTH_VENDOR, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';

import { ITEM_STATES, REASON_CODES } from './catalogue.rules.js';

const staff = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);
const STATE = Joi.string().valid(...ITEM_STATES);

const card = Joi.object({
  itemId: Joi.string().description('Variant id'),
  productId: Joi.string().description('Product id (several packs share it; leads are per product)'),
  name: Joi.string(),
  pack: Joi.string().example('1000 doses'),
  brand: Joi.string(),
  categoryId: Joi.string(),
  category: Joi.string().allow(null),
  listing: Joi.string().description('Listing status in the catalogue (DRAFT … PUBLISHED)'),
  state: STATE,
  changedAt: Joi.date(),
  openCorrections: Joi.number().integer(),
});
const field = Joi.object({
  key: Joi.string(),
  label: Joi.string(),
  value: Joi.string().allow(null),
  source: Joi.string(),
  state: Joi.string().valid('VERIFIED', 'CHANGED', 'WAITING').description('VERIFIED = you confirmed this value; CHANGED = it changed since; WAITING = not confirmed yet'),
});
const correction = Joi.object({
  correctionId: Joi.string(),
  fieldKey: Joi.string(),
  fieldLabel: Joi.string(),
  currentValue: Joi.string().allow(null),
  requested: Joi.string(),
  reasonCode: Joi.string().valid(...Object.keys(REASON_CODES)),
  reason: Joi.string(),
  comment: Joi.string().allow(null),
  hasEvidence: Joi.boolean(),
  status: Joi.string().valid('OPEN', 'APPROVED', 'REJECTED'),
  createdAt: Joi.date(),
  decidedAt: Joi.date().allow(null),
  note: Joi.string().allow(null).description('FarmX decision note'),
});
const staffCorrection = Joi.object({
  id: Joi.string(),
  vendorId: Joi.string(),
  variantId: Joi.string(),
  itemName: Joi.string(),
  fieldKey: Joi.string(),
  fieldLabel: Joi.string(),
  currentValue: Joi.string().allow(null),
  requested: Joi.string(),
  reasonCode: Joi.string(),
  note: Joi.string().allow(null),
  evidenceName: Joi.string().allow(null),
  status: Joi.string().valid('OPEN', 'APPROVED', 'REJECTED'),
  requestedBy: Joi.string(),
  decidedBy: Joi.string().allow(null),
  decidedAt: Joi.date().allow(null),
  decisionNote: Joi.string().allow(null),
  createdAt: Joi.date(),
  version: Joi.number().integer(),
});
const check = Joi.object({ vendorId: Joi.string(), variantId: Joi.string(), waivedRev: Joi.string().allow(null), waivedAt: Joi.date().allow(null), waiveReason: Joi.string().allow(null), version: Joi.number().integer() });
const FILE = { 'Content-Type': { description: 'The evidence file (PDF or image)' } };
const E = [403, 404] as const;

export const CATALOGUE_DOCS = {
  list: vdoc('Catalogue items (#48)', 'Packs you supply: NEW (never checked), CHANGED (changed since you checked), WAITING (correction open), VERIFIED, WAIVED (accepted by FarmX).', 'vendor_portal.view', card, { paginated: true, errors: [403] }),
  get: vdoc('Catalogue item (#49)', 'Every field with what you verified, and FarmX published prices (read-only; volume tiers: Future).', 'vendor_portal.view', card.keys({ verifiedAt: Joi.date().allow(null), fields: Joi.array().items(field), priceTiers: Joi.array().items(Joi.object({ label: Joi.string(), minQty: Joi.number().integer(), price: Joi.string() })) }), { errors: E }),
  preview: vdoc('Storefront preview (#50)', 'Title, subtitle, image, badges, highlights and price text the storefront shows for this pack.', 'vendor_portal.view', Joi.object({ title: Joi.string(), subtitle: Joi.string(), imageUrl: Joi.string().allow(null), badges: Joi.array().items(Joi.string()), highlights: Joi.array().items(Joi.string()), priceText: Joi.string().allow(null), status: Joi.string() }), { errors: E }),
  verifyField: vdoc('Verify one field (#51)', 'The value shown now is right.', 'vendor_portal.manage', field, { write: true, errors: E }),
  verifyItem: vdoc('Verify the whole item (#52)', 'Every field as shown now is right. 409 CORRECTION_OPEN while a correction waits for FarmX.', 'vendor_portal.manage', card, { write: true, errors: E }),
  correct: vdoc('Ask for a correction (#53)', 'Field, the value it should be, reason code and optional evidence. One open correction per field (409 CORRECTION_OPEN). FarmX decides; the catalogue team edits the listing.', 'vendor_portal.manage', correction, { status: 201, write: true, errors: E }),
  corrections: vdoc('Corrections of an item (#54)', 'Newest first, with FarmX decisions.', 'vendor_portal.view', Joi.array().items(correction), { errors: E }),
  versions: vdoc('Version history (#55)', 'Newest 100 changes of the listing and this pack (oldest = 1).', 'vendor_portal.view', Joi.array().items(Joi.object({ version: Joi.number().integer(), by: Joi.string(), what: Joi.string(), source: Joi.string(), at: Joi.date(), fields: Joi.number().integer() })), { errors: E }),
  diff: vdoc('Version diff (#56)', 'Field-by-field before / after of one version.', 'vendor_portal.view', Joi.object({ version: Joi.number().integer(), what: Joi.string(), at: Joi.date(), changes: Joi.array().items(Joi.object({ field: Joi.string(), before: Joi.string().allow(null), after: Joi.string().allow(null) })) }), { errors: E }),
  adminItems: staff('Vendor catalogue items', 'One vendor: each supplied pack with its check state.', 'vendors.catalogue_review', card.keys({ vendorId: Joi.string() }), { paginated: true }),
  waive: staff('Waive the vendor check', 'Accept the current revision without the vendor’s check (WAIVED until the item changes).', 'vendors.catalogue_review', check, { write: true }),
  adminCorrections: staff('Catalogue corrections', 'Vendor correction requests; filter status and vendor.', 'vendors.catalogue_review', staffCorrection, { paginated: true }),
  adminCorrection: staff('One catalogue correction', 'With current and requested value.', 'vendors.catalogue_review', staffCorrection, { errors: [404] }),
  evidence: staff('Correction evidence', 'Streams the file the vendor attached.', 'vendors.catalogue_review', undefined, { errors: [404], headers: FILE }),
  approve: staff('Approve a correction', 'OPEN → APPROVED. Edit the listing in Products by hand; the vendor is told.', 'vendors.catalogue_review', staffCorrection, { write: true }),
  reject: staff('Reject a correction', 'OPEN → REJECTED with the reason the vendor reads.', 'vendors.catalogue_review', staffCorrection, { write: true }),
};
