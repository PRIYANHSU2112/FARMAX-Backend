import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, AUTH_VENDOR, VENDOR_ONBOARDING_TAG, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';

const pub = docOf(VENDOR_ONBOARDING_TAG, null);
const staff = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);

const SESSION = {
  'X-Application-Token': {
    description:
      'Applicant session (30 min): from `POST /vendor-applications`, `/reapply` or `/resume/verify`. Every answer carries a renewed token in the same response header: keep the newest (memory only, never storage).',
    required: true,
  },
};

const doc = Joi.object({
  docId: Joi.string(),
  type: Joi.string(),
  label: Joi.string().allow(null),
  fileName: Joi.string(),
  status: Joi.string().valid('UPLOADED', 'ACCEPTED', 'RETURNED').description('ACCEPTED / RETURNED = reviewed by FarmX'),
  problem: Joi.string().allow(null).description('Reviewer note, e.g. "pages 2 and 3 are missing"'),
  returnReason: Joi.string().allow(null),
  uploadedAt: Joi.date(),
});
const cert = Joi.object({
  certId: Joi.string(),
  type: Joi.string(),
  label: Joi.string(),
  number: Joi.string().allow(null),
  fileName: Joi.string(),
  validUntil: Joi.string().allow(null).description('YYYY-MM-DD'),
  verified: Joi.boolean(),
  status: Joi.string(),
  returnReason: Joi.string().allow(null),
});
const application = Joi.object({
  applicationId: Joi.string(),
  applicationNo: Joi.string().example('VAP-2612-00001'),
  status: Joi.string().valid('DRAFT', 'ABANDONED', 'SUBMITTED', 'IN_REVIEW', 'RETURNED', 'APPROVING', 'APPROVED', 'REJECTED'),
  companyName: Joi.string(),
  registeredAddress: Joi.string(),
  companyEmail: Joi.string(),
  gstin: Joi.string(),
  contactName: Joi.string(),
  contactEmail: Joi.string(),
  mobile: Joi.string().description('10 digits for +91'),
  categories: Joi.array().items(Joi.string()).description('catalog category ids'),
  signatoryName: Joi.string().allow(null),
  aadhaarMasked: Joi.string().allow(null).example('XXXX XXXX 1234'),
  mobileVerified: Joi.boolean(),
  mobileVerifiedAt: Joi.date().allow(null),
  documents: Joi.array().items(doc),
  certifications: Joi.array().items(cert),
  required: Joi.array().items(Joi.object({ key: Joi.string(), label: Joi.string(), kind: Joi.string(), requiresExpiry: Joi.boolean() })),
  missing: Joi.array().items(Joi.string()).description('What still blocks submit'),
  canSubmit: Joi.boolean(),
  returnNote: Joi.string().allow(null),
  submittedAt: Joi.date().allow(null),
  previousId: Joi.string().allow(null),
  version: Joi.number().integer(),
});
const track = Joi.object({
  applicationId: Joi.string(),
  applicationNo: Joi.string(),
  status: Joi.string().valid('DRAFT', 'IN_REVIEW', 'PAUSED', 'REJECTED', 'APPROVED'),
  rawStatus: Joi.string(),
  stages: Joi.array().items(
    Joi.object({ label: Joi.string(), state: Joi.string().valid('done', 'current', 'todo', 'paused', 'failed'), at: Joi.date().allow(null), note: Joi.string().allow(null) }),
  ),
  registryChecks: Joi.array().items(Joi.object({ check: Joi.string(), source: Joi.string(), result: Joi.string().valid('PASS', 'FAIL', 'PENDING'), checkedAt: Joi.date().allow(null) })),
  returned: Joi.array().items(Joi.object({ docId: Joi.string(), document: Joi.string(), reason: Joi.string() })),
  returnNote: Joi.string().allow(null),
  decisionReason: Joi.string().allow(null),
});
const otpSent = Joi.object({ sentTo: Joi.string().example('+91••••••3210'), expiresIn: Joi.number(), resendAfter: Joi.number() });
const queueItem = Joi.object({
  id: Joi.string(),
  appNo: Joi.string(),
  status: Joi.string(),
  companyName: Joi.string(),
  gstin: Joi.string(),
  categoryIds: Joi.array().items(Joi.string()),
  mobileVerifiedAt: Joi.date().allow(null),
  kycEnteredBy: Joi.string().allow(null),
  kycEnteredAt: Joi.date().allow(null),
  submittedAt: Joi.date().allow(null),
  reviewStartedBy: Joi.string().allow(null),
  returnedAt: Joi.date().allow(null),
  decidedAt: Joi.date().allow(null),
  previousId: Joi.string().allow(null),
  vendorId: Joi.string().allow(null),
  updatedAt: Joi.date(),
});
const detail = Joi.object({
  id: Joi.string(),
  appNo: Joi.string(),
  status: Joi.string(),
  companyName: Joi.string(),
  gstin: Joi.string(),
  kyc: Joi.object().unknown(true).description('Reviewer-typed KYC; PAN / address masked without vendors.kyc_view'),
  documents: Joi.array().items(Joi.object().unknown(true)),
  certifications: Joi.array().items(Joi.object().unknown(true)),
  registryChecks: Joi.array().items(Joi.object().unknown(true)),
  sagaId: Joi.string().allow(null),
  version: Joi.number().integer(),
}).unknown(true);

const SESSION_ERRORS: RouteDocs['errors'] = [403, 404, 409, 422];

export const APPLICATION_DOCS = {
  create: pub(
    'Start a vendor application',
    '#21 public. Creates a DRAFT (company, contact, categories) and answers a 30-minute applicant session in the `X-Application-Token` response header. 30 / min per IP.',
    null,
    application,
    { status: 201, errors: [422, 429] },
  ),
  update: pub('Save the application draft', '#22 autosave (DRAFT, ABANDONED, RETURNED). A new mobile number must be OTP-verified again.', null, application, { headers: SESSION, errors: SESSION_ERRORS }),
  get: pub('Load the application', '#23 the applicant session reads its own application only.', null, application, { headers: SESSION, errors: [403, 404] }),
  resumeLink: pub('Email a resume link', '#24 a new 72-hour link to the contact email (replaces older links). 3 / hour per application.', null, Joi.object({ sentTo: Joi.string(), expiresAt: Joi.date() }), {
    headers: SESSION,
    errors: [403, 404, 429, 503],
  }),
  resumeRequest: pub(
    'Ask for a resume link by mobile or email',
    'Public. Always answers `{ accepted: true }` at once, whether an application exists or not; when one does, the link goes to its contact email. 5 / 10 min per IP, 3 / hour per identifier.',
    null,
    Joi.object({ accepted: Joi.boolean() }),
    { status: 200, errors: [422, 429] },
  ),
  resumeStart: pub(
    'Open a resume link',
    'Sends a code to the mobile number on the application. The link is used up only by a verified code (`/resume/verify`), so a missed SMS can be sent again while the link is valid. 403 `LINK_EXPIRED` for an old / replaced link.',
    null,
    otpSent.keys({ applicationNo: Joi.string() }),
    { errors: [403, 422, 429] },
  ),
  resumeVerify: pub('Verify the resume code', 'A right code uses up the link and opens a new applicant session (header `X-Application-Token`); older sessions end.', null, application, {
    errors: [403, 422, 429],
  }),
  checkGstin: pub(
    'Is this GSTIN already registered?',
    '#25 `exists` = a FarmX vendor holds it (sign in instead); `inReview` = another application with it is open. 20 / min per IP.',
    null,
    Joi.object({ exists: Joi.boolean(), inReview: Joi.boolean() }),
    { errors: [422, 429] },
  ),
  otpSend: pub(
    'Mobile OTP verification: send the code',
    '#26 manual fallback (no Aadhaar provider): stores the signatory name + Aadhaar LAST 4 digits and sends a code to the application mobile. 3 / 10 min per phone; a daily cap of new-applicant codes answers 503 `OTP_CAP_REACHED`.',
    null,
    otpSent,
    { headers: SESSION, errors: [403, 404, 409, 422, 429, 503] },
  ),
  otpVerify: pub('Mobile OTP verification: check the code', '#27 marks the mobile verified (FarmX staff still confirm the identity).', null, application, { headers: SESSION, errors: SESSION_ERRORS }),
  uploadTicket: pub(
    'Upload ticket for KYC files',
    'A 5-minute ticket: send it as `X-Applicant-Ticket` to `POST /v1/upload?purpose=vendor_kyc`, then pass the returned receipt to #28 / #30 / #33.',
    null,
    Joi.object({ ticket: Joi.string(), expiresIn: Joi.number(), purpose: Joi.string() }),
    { headers: SESSION, errors: [403, 404, 409, 503] },
  ),
  addDocument: pub(
    'Add a KYC document',
    '#28 one live file per document type (an unreviewed earlier upload is replaced). No OCR: a FarmX reviewer types and checks CIN / GSTIN / PAN and flags missing pages.',
    null,
    doc,
    { status: 201, headers: SESSION, errors: SESSION_ERRORS },
  ),
  removeDocument: pub('Remove a document', '#29 only an unreviewed file (UPLOADED); the stored file is kept (KYC is never auto-deleted).', null, undefined, {
    status: 204,
    headers: SESSION,
    errors: SESSION_ERRORS,
  }),
  addCertification: pub('Add a licence / certification', '#30 with its number and valid-until date (required where the type expires).', null, cert, { status: 201, headers: SESSION, errors: SESSION_ERRORS }),
  submit: pub(
    'Submit the application',
    '#31 with consent: needs the verified mobile, the signatory, every mandatory document for the chosen categories and no returned file left. 409 `NOT_READY` lists what is missing; `GSTIN_REGISTERED` / `APPLICATION_OPEN` for duplicates. A RETURNED application goes back to review.',
    null,
    application,
    { headers: SESSION, errors: SESSION_ERRORS },
  ),
  track: pub('Application status', '#32 five stages, registry checks (source + time, PENDING until signed off), returned files and notes.', null, track, { headers: SESSION, errors: [403, 404] }),
  reupload: pub('Re-upload a returned document', '#33 replaces a RETURNED file (history kept). Submit again when none is left.', null, doc, { status: 201, headers: SESSION, errors: SESSION_ERRORS }),
  reapply: pub(
    'Apply again after a rejection',
    '#34 a new DRAFT prefilled from the rejected one (files are uploaded again); answers a session for the new application.',
    null,
    application,
    { status: 201, headers: SESSION, errors: SESSION_ERRORS },
  ),
  acknowledge: vdoc(
    'Acknowledge the Listing Guide / verification terms',
    '#35 records the document version, time and IP per user (idempotent).',
    'vendor_portal.view',
    Joi.object({ documentKey: Joi.string(), documentVersion: Joi.string(), acknowledgedAt: Joi.date() }),
    { errors: [403, 422] },
  ),
  acknowledgements: vdoc('My acknowledgements', 'What the signed-in user acknowledged, newest first.', 'vendor_portal.view', Joi.array().items(Joi.object().unknown(true)), { errors: [403] }),
} satisfies Record<string, RouteDocs>;

export const APPLICATION_ADMIN_DOCS = {
  queue: staff('Vendor applications queue', 'Open applications by default (SUBMITTED, IN_REVIEW, RETURNED, APPROVING); filter by status or search app no. / GSTIN / company.', 'vendors.view', queueItem, {
    paginated: true,
  }),
  detail: staff('Vendor application', 'Everything staff need to review it. PAN, Aadhaar last 4, contact details and the address need vendors.kyc_view (each read audited).', 'vendors.view', detail, {
    errors: [404],
  }),
  file: staff('Application file', 'The stored KYC file, streamed (audited).', 'vendors.kyc_view', undefined, { errors: [404, 409] }),
  startReview: staff('Start the review', 'SUBMITTED → IN_REVIEW.', 'vendors.kyc_review', detail),
  kyc: staff(
    'Type the KYC',
    'No OCR: the reviewer types legal name, PAN, CIN, GSTIN, state and address from the documents. The person who types it cannot approve, reject or return the application (409 `SOD_VIOLATION`).',
    'vendors.kyc_review',
    detail,
  ),
  confirmIdentity: staff('Confirm the signatory identity', 'After the mobile OTP; the confirmer is a KYC actor (cannot decide).', 'vendors.kyc_review', detail),
  reviewDocument: staff('Accept or return a file', 'ACCEPT, or RETURN with a reason (the applicant re-uploads). `problem` = missing pages etc.', 'vendors.kyc_review', detail),
  registryCheck: staff('Record a registry check', 'Source + time + result (GSTIN portal, MCA, drug register …). Signed off by another person.', 'vendors.kyc_review', detail),
  signOff: staff('Sign off a registry check', 'Not the person who recorded it (409 `SOD_VIOLATION`).', 'vendors.approve', detail),
  return: staff('Return to the applicant', 'IN_REVIEW → RETURNED with a note (emailed). Not by a KYC actor.', 'vendors.approve', detail),
  reject: staff('Reject', 'SUBMITTED / IN_REVIEW → REJECTED with a reason (emailed). Not by a KYC actor.', 'vendors.approve', detail),
  approve: staff(
    'Approve',
    'IN_REVIEW → APPROVING and the APPLICATION saga: warehouse vendor → vendor profile → ads advertiser → Vendor Admin invite (new invite per run). APPROVED when every step is done; follow it in the saga queue (Retry / Roll back → IN_REVIEW). 409 `NOT_READY` lists what is missing; not by a KYC actor.',
    'vendors.approve',
    detail,
  ),
  requestErasure: staff(
    'Record a written erasure request',
    'DPDP: the applicant asked in writing. Approved vendors keep statutory records (refused while APPROVING / APPROVED).',
    'vendors.kyc_review',
    detail,
  ),
  erase: staff(
    'Erase the application',
    'Another person than the one who recorded the request: personal fields blanked, files deleted, the row kept (company + GSTIN). An open application ends REJECTED.',
    'vendors.kyc_delete',
    detail,
  ),
} satisfies Record<string, RouteDocs>;
