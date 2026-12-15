import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, AUTH_VENDOR, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';

const staff = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);

const card = Joi.object({
  agreementId: Joi.string(),
  agreementNo: Joi.string().example('VAG-2612-00001'),
  kind: Joi.string().valid('EXCLUSIVITY', 'DISTRIBUTION', 'CONSIGNMENT'),
  title: Joi.string(),
  status: Joi.string().valid('SENT', 'ACCEPTED', 'ACTIVE', 'DECLINED', 'EXPIRED', 'TERMINATED', 'SUPERSEDED').description('SENT = waiting for you; ACCEPTED = FarmX to countersign'),
  termStart: Joi.string().description('YYYY-MM-DD'),
  termEnd: Joi.string().description('YYYY-MM-DD (valid through)'),
  renewalDate: Joi.string().allow(null),
  renewalDue: Joi.boolean().description('ACTIVE and within 60 days of the renewal (or end) date'),
  acceptBy: Joi.string().allow(null).description('Last day to accept a SENT agreement'),
});
const detail = card.keys({
  clauses: Joi.array().items(Joi.object({ clauseId: Joi.string(), heading: Joi.string(), text: Joi.string(), risk: Joi.boolean() })),
  rates: Joi.array().items(
    Joi.object({ rateId: Joi.string(), item: Joi.string(), rate: Joi.string().example('125.00').description('₹'), unit: Joi.string(), effectiveFrom: Joi.string(), effectiveTo: Joi.string().allow(null), variantId: Joi.string().allow(null) }),
  ),
  contentSha256: Joi.string().allow(null).description('SHA-256 of the frozen content the acceptance is bound to'),
  acceptedAt: Joi.date().allow(null),
  acceptedName: Joi.string().allow(null),
  acceptedPhone: Joi.string().allow(null).description('Masked mobile the code went to'),
  countersignedAt: Joi.date().allow(null),
  declineReason: Joi.string().allow(null),
  terminationReason: Joi.string().allow(null),
});
const staffView = detail.keys({
  id: Joi.string(),
  vendorId: Joi.string(),
  status: Joi.string().description('DRAFT · SENT · ACCEPTED · ACTIVE · DECLINED · EXPIRED · WITHDRAWN · TERMINATED · SUPERSEDED'),
  supersedesId: Joi.string().allow(null),
  createdBy: Joi.string(),
  sentBy: Joi.string().allow(null),
  sentAt: Joi.date().allow(null),
  acceptedBy: Joi.string().allow(null),
  acceptedIp: Joi.string().allow(null),
  countersignedBy: Joi.string().allow(null),
  terminatedBy: Joi.string().allow(null),
  version: Joi.number().integer(),
});
const PDF = { 'Content-Type': { description: 'application/pdf' } };

export const AGREEMENT_ADMIN_DOCS = {
  list: staff('Vendor agreements', 'All agreements (newest first); filter by vendor, status, kind.', 'vendors.view', card.keys({ id: Joi.string(), vendorId: Joi.string(), version: Joi.number() }), { paginated: true }),
  get: staff('Vendor agreement', 'Full agreement with acceptance and countersign records.', 'vendors.view', staffView),
  create: staff('Draft an agreement', 'DRAFT with clauses (risk flags) and effective-dated rates. `supersedesId` = the ACTIVE one it replaces when countersigned.', 'vendors.agreements', staffView, { status: 201, write: true }),
  update: staff('Edit a draft', 'Only while DRAFT (the vendor cannot change).', 'vendors.agreements', staffView, { write: true }),
  send: staff('Send to the vendor', 'DRAFT → SENT: content frozen (SHA-256); the vendor has `AGREEMENT_ACCEPT_DAYS` to accept. Vendor notified.', 'vendors.agreements', staffView, { write: true }),
  withdraw: staff('Withdraw', 'SENT → WITHDRAWN (reason).', 'vendors.agreements', staffView, { write: true }),
  countersign: staff('Countersign', 'ACCEPTED → ACTIVE. 409 SOD_VIOLATION when you drafted or sent it. The replaced agreement turns SUPERSEDED.', 'vendors.agreements', staffView, { write: true }),
  terminate: staff('Terminate', 'ACTIVE → TERMINATED (reason). 409 SOD_VIOLATION when you drafted it.', 'vendors.agreements', staffView, { write: true }),
  pdf: staff('Agreement PDF', 'Rendered from the frozen content (DRAFT watermark before sending).', 'vendors.view', undefined, { errors: [404], headers: PDF }),
};

export const AGREEMENT_DOCS = {
  list: vdoc('Agreements (#37)', 'Your exclusivity / distribution / consignment agreements with status, term and renewal.', 'vendor_portal.agreements', Joi.array().items(card), { errors: [403] }),
  get: vdoc('Agreement (#38)', 'Clauses (risk ones flagged) and effective-dated rates. Another vendor’s id → 404.', 'vendor_portal.agreements', detail, { errors: [403, 404] }),
  initiate: vdoc(
    'Start OTP-confirmed acceptance (#39)',
    'Requires `riskClausesAcknowledged: true`. Sends a 6-digit code to YOUR verified mobile (409 NO_VERIFIED_MOBILE without one). Not Aadhaar e-sign: the acceptance is recorded with your name, IP, time, masked mobile and the content SHA-256, then FarmX countersigns.',
    'vendor_portal.agreements',
    Joi.object({ txnId: Joi.string(), sentTo: Joi.string().example('+91******3210'), expiresIn: Joi.number() }),
    { errors: [403, 404, 409, 422, 429] },
  ),
  complete: vdoc('Accept with the code (#40)', 'SENT → ACCEPTED. Wrong code → 422; expired txn → 403 TXN_EXPIRED.', 'vendor_portal.agreements', detail, { errors: [403, 404, 409, 422] }),
  decline: vdoc('Decline', 'SENT → DECLINED with your reason; FarmX gets a task.', 'vendor_portal.agreements', detail, { errors: [403, 404, 409, 422] }),
  download: vdoc('Agreement PDF (#41)', 'The agreement with its acceptance and countersign record.', 'vendor_portal.agreements', undefined, { errors: [403, 404], headers: PDF }),
};
