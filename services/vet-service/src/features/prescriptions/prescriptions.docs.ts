import { countsSchema } from '@farmx/common/stats';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_DOCTOR,
  AUTH_FARMER,
  AUTH_STAFF,
  IF_MATCH_HEADER,
  adminTag,
  doctorTag,
  farmerTag,
} from '../../docs/shared.js';
import { RX_STATUSES } from './prescriptions.types.js';

export const PRESCRIPTIONS_AREA = 'Prescriptions';
const tag = farmerTag(PRESCRIPTIONS_AREA);
const dTag = doctorTag(PRESCRIPTIONS_AREA);
const aTag = adminTag(PRESCRIPTIONS_AREA);

const STATUS = Joi.string().valid(...RX_STATUSES);
const SafeDatesSchema = Joi.object({
  lastDoseOn: Joi.string().required(),
  eggsSafeOn: Joi.string().required(),
  meatSafeOn: Joi.string().required(),
}).allow(null);

/** Screen 10: one prescription card (filters All / Active / Partly dispensed / Antimicrobial). */
export const RxCardSchema = Joi.object({
  rxId: Joi.string().required(),
  rxNo: Joi.string().allow(null).required().description('RX-26-2296'),
  shedNames: Joi.array().items(Joi.string()).required(),
  badges: Joi.array()
    .items(Joi.string())
    .required()
    .description(
      'ACTIVE · ANTIMICROBIAL · AUTO_REPEAT · PARTLY_DISPENSED · FULLY_DISPENSED · EXPIRED',
    ),
  status: STATUS.required(),
  validTill: Joi.string().allow(null).required(),
  expiredOn: Joi.string().allow(null).required(),
  diagnosis: Joi.string().required(),
  vet: Joi.object({
    vetId: Joi.string(),
    name: Joi.string().allow(null),
    photoUrl: Joi.string().allow(null),
  }).required(),
  itemNames: Joi.array().items(Joi.string()).required(),
  dispensed: Joi.object({
    doneItems: Joi.number().integer().required(),
    totalItems: Joi.number().integer().required(),
    perItem: Joi.array()
      .items(
        Joi.object({
          name: Joi.string(),
          unitLabel: Joi.string().description('vials / sachets / packs'),
          dispensedPacks: Joi.number().integer(),
          prescribedPacks: Joi.number().integer(),
        }),
      )
      .required(),
  }).required(),
  repeat: Joi.object({
    planId: Joi.string(),
    sent: Joi.number().integer(),
    total: Joi.number().integer(),
  })
    .allow(null)
    .required()
    .description('Auto-repeat progress ("2 of 4 sent"); planId opens C-20a'),
  courseDays: Joi.object({
    done: Joi.number().integer(),
    total: Joi.number().integer(),
  }).required(),
  withdrawal: Joi.object({
    eggDays: Joi.number().integer(),
    meatDays: Joi.number().integer(),
    ended: Joi.boolean(),
  }).required(),
  primaryAction: Joi.string()
    .valid(
      'ADD_TO_CART',
      'VIEW_SCHEDULE',
      'VIEW_MEDICAL_RECORD',
      'ASK_FOR_REVIEW',
      'VIEW_PRESCRIPTION',
    )
    .required(),
}).meta({ className: 'VetRxCard' });

const ItemSchema = Joi.object({
  lineNo: Joi.number().integer(),
  variantId: Joi.string(),
  productId: Joi.string(),
  name: Joi.string(),
  manufacturer: Joi.string().allow(null),
  activeText: Joi.string(),
  imageUrl: Joi.string().allow(null),
  pack: Joi.object({ size: Joi.string(), unit: Joi.string() }),
  isAntimicrobial: Joi.boolean(),
  dose: Joi.string(),
  doseUnit: Joi.string(),
  doseText: Joi.string(),
  route: Joi.string(),
  frequency: Joi.string(),
  timesPerDay: Joi.number().integer(),
  durationDays: Joi.number().integer(),
  quantity: Joi.string().description('Base unit of the pack, e.g. "12.160" kg'),
  formula: Joi.object({
    text: Joi.string(),
    explanation: Joi.string(),
    inputs: Joi.object().unknown(true),
  }).unknown(true),
  withdrawal: Joi.object({ eggDays: Joi.number().integer(), meatDays: Joi.number().integer() }),
  overrideReason: Joi.string().allow(null),
  instructions: Joi.string().allow(null),
}).meta({ className: 'VetRxItem' });

/** Screen 11 (C-19b) RX detail. */
export const RxDetailSchema = Joi.object({
  rxId: Joi.string().required(),
  rxNo: Joi.string().allow(null).required(),
  status: STATUS.required(),
  badges: Joi.array().items(Joi.string()).required(),
  vet: Joi.object({
    vetId: Joi.string(),
    name: Joi.string().allow(null),
    photoUrl: Joi.string().allow(null),
    degrees: Joi.array().items(Joi.string()),
    registration: Joi.object({ council: Joi.string(), no: Joi.string() }).allow(null),
    rating: Joi.number().allow(null),
    reviewCount: Joi.number().integer(),
    verifiedUntilYear: Joi.number().integer().allow(null),
  }).required(),
  issuedAt: Joi.string().isoDate().allow(null).required(),
  validTill: Joi.string().allow(null).required(),
  validDays: Joi.number().integer().required(),
  medicalRecord: Joi.object({
    farmCode: Joi.string().allow(null),
    flocks: Joi.array().items(
      Joi.object({
        shedName: Joi.string(),
        birdType: Joi.string(),
        weekInLay: Joi.number().integer(),
      }),
    ),
    strength: Joi.number().integer(),
    affected: Joi.number().integer(),
    diagnosis: Joi.string(),
  }).required(),
  items: Joi.array().items(ItemSchema).required(),
  safeDates: SafeDatesSchema.required(),
  signature: Joi.object({
    signedAt: Joi.string().allow(null),
    consultNo: Joi.string().allow(null),
    shortHash: Joi.string().allow(null).description('"f9a87d…8f2c"'),
    pdfReady: Joi.boolean(),
  }).required(),
  supersededById: Joi.string().allow(null).required(),
}).meta({ className: 'VetRxDetail' });

/** Screen 16 Medical record. */
export const MedicalRecordSchema = Joi.object({
  rxId: Joi.string().required(),
  rxNo: Joi.string().allow(null).required(),
  status: STATUS.required(),
  courseDays: Joi.object({
    done: Joi.number().integer(),
    total: Joi.number().integer(),
  }).required(),
  summaryText: Joi.string().required(),
  outcome: Joi.object({
    initialAssessment: Joi.string().allow(null),
    recoveryRatePct: Joi.string().allow(null),
    mortalityStoppedDay: Joi.number().integer().allow(null),
    waterIntakePct: Joi.string().allow(null),
    notes: Joi.string().allow(null),
  })
    .allow(null)
    .required(),
  clearance: Joi.object({ certifiedOn: Joi.string(), text: Joi.string().allow(null) })
    .allow(null)
    .required(),
  signOff: Joi.object({
    vetName: Joi.string().allow(null),
    registration: Joi.object().allow(null),
  }).required(),
  pdfUrl: Joi.string().required(),
}).meta({ className: 'VetRxMedicalRecord' });

const PublicSchema = Joi.object({
  rxNo: Joi.string().allow(null),
  status: STATUS,
  valid: Joi.boolean(),
  issuedAt: Joi.string().allow(null),
  validTill: Joi.string().allow(null),
  vet: Joi.object({ name: Joi.string().allow(null), registration: Joi.object() }),
  signatureValid: Joi.boolean(),
  shortHash: Joi.string(),
}).meta({ className: 'VetRxPublicVerify' });

const DRAFT_DESC =
  "The vet may prescribe for a farm through their own consultation of it, or within `patientWindowDays` of the last one (404 otherwise). Flocks must be ACTIVE flocks of the farm (affectedCount ≤ live count; Σ affected = the dose base). Quantity per line (pack base unit) from the explicit dose unit: mg/kg/day · mg/kg per dose (× times/day) · ml or g per litre of water · g per kg of feed · dose per bird. mg/kg needs the bird weight (flock weight or `avgWeightKg`) and a mass concentration on the product; otherwise state `quantityOverride` + `overrideReason`. Withdrawal: the label value or higher (a label without one needs the vet's value; null is never 0). Warnings: DUPLICATE_THERAPY, INTERACTION, OFF_LABEL.";

export const prescriptionsDocs = {
  list: {
    tag,
    summary: 'Prescriptions list (screen 10)',
    description:
      'Filters ALL, ACTIVE, PARTLY_DISPENSED, ANTIMICROBIAL. Drafts never show. Dispensed progress and auto-repeat fill in phase 6.',
    auth: AUTH_FARMER,
    errors: [404],
    success: {
      status: 200,
      description: 'Page',
      data: Joi.array().items(RxCardSchema),
      paginated: true,
    },
  },
  detail: {
    tag,
    summary: 'RX detail (C-19b)',
    description:
      'Vet block, validity, medical record (farm code, flocks, strength, affected, diagnosis), items with dose, formula and withdrawal, safe dates, signature.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Prescription', data: RxDetailSchema },
  },
  document: {
    tag,
    summary: 'Prescription document (C-20c in-app view)',
    description:
      'Everything the PDF prints: clinic header, farm code, affected birds, validity, diagnosis, items, residue warning, safe dates, vet sign block, short signature hash, verify URL. "Shed history" = Future (null).',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Document' },
  },
  pdf: {
    tag,
    summary: 'Prescription PDF (RX-2296.pdf)',
    description:
      'application/pdf rendered from the signed payload (same content every time; ETag = signature) with a QR to the public verify page.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'PDF' },
  },
  share: {
    tag,
    summary: 'Share link (WhatsApp)',
    description:
      'A 14-day public link that shows validity and the vet registration only (no farm or medicines).',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Link' },
  },
  medicalRecord: {
    tag,
    summary: 'Medical record (Antimicrobial-1)',
    description:
      "Course days, summary, the vet's outcome (recovery %, mortality stopped day, water intake), clearance and sign-off.",
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Medical record', data: MedicalRecordSchema },
  },
  reviewRequest: {
    tag,
    summary: 'Ask for Review (expired Rx)',
    description:
      'The prefill of "Book a consult" (same vet, the flock, `context.rxId`); then POST /consultations/holds.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Prefill' },
  },
  outsideUpload: {
    tag,
    summary: 'Upload an outside prescription',
    description:
      'Photos / PDF (media purpose vet_clinical receipts). A FarmX vet countersigns it (→ a normal Rx) or rejects it.',
    auth: AUTH_FARMER,
    errors: [404, 422],
    success: { status: 201, description: 'Uploaded' },
  },
  outsideList: {
    tag,
    summary: 'My outside prescriptions',
    description: 'Newest first, with status and the resulting Rx.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Page', paginated: true },
  },
  publicVerify: {
    tag,
    summary: 'Verify a prescription (public)',
    description:
      'QR on the PDF / trader link: validity, status (superseded / cancelled shown) and the vet registration only; the signature is re-verified.',
    public: true,
    errors: [404],
    success: { status: 200, description: 'Verification', data: PublicSchema },
  },
  templates: {
    tag: dTag,
    summary: 'Prescription templates (predefined)',
    description: 'Active templates per disease; prefill a draft from one.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    success: { status: 200, description: 'Templates' },
  },
  quote: {
    tag: dTag,
    summary: 'Quote a prescription (preview)',
    description: `Quantities, formula text, withdrawal, safe dates and warnings — nothing is saved. ${DRAFT_DESC}`,
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 422, 503],
    success: { status: 200, description: 'Quote' },
  },
  create: {
    tag: dTag,
    summary: 'Create a draft',
    description: `A DRAFT (invisible to the farmer). \`supersedesId\` = replaces that Rx when issued. \`repeat\` = auto-repeat (phase 6). ${DRAFT_DESC}`,
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409, 422, 503],
    success: { status: 200, description: 'Draft' },
  },
  update: {
    tag: dTag,
    summary: 'Edit a draft',
    description:
      'DRAFT only (If-Match); replaces flocks and items. Issued prescriptions are changed by superseding.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    headers: IF_MATCH_HEADER,
    errors: [404, 409, 422],
    success: { status: 200, description: 'Draft' },
  },
  vetGet: {
    tag: dTag,
    summary: 'One of my prescriptions',
    description: 'Draft or issued, with warnings.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: { status: 200, description: 'Prescription' },
  },
  vetList: {
    tag: dTag,
    summary: 'My prescriptions',
    description: 'Newest first; filter by status.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    success: { status: 200, description: 'Page', paginated: true },
  },
  issue: {
    tag: dTag,
    summary: 'Issue (sign) a prescription',
    description:
      'Every current warning must be acknowledged `{type, lineNo, overrideReason}` (409 `WARNINGS_UNACKNOWLEDGED` lists them). Checks the vet is ACTIVE with a verified, valid registration under FOR SHARE (409 `VET_CANNOT_PRESCRIBE`), gives the RX number, signs (HMAC over canonical JSON; decimals / dates as strings) and freezes it. Posts an RX_ISSUED chat card; a superseded Rx moves to SUPERSEDED. Repeat: validity must cover the last cycle (422).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409, 422],
    success: { status: 200, description: 'Issued' },
  },
  supersede: {
    tag: dTag,
    summary: 'Supersede (start a corrected copy)',
    description:
      'Creates a DRAFT copy; the old Rx stays in force until the copy is issued (then SUPERSEDED).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409],
    success: { status: 200, description: 'Draft copy' },
  },
  vetCancel: {
    tag: dTag,
    summary: 'Cancel my prescription',
    description:
      'Never blocked; open checkouts are settled by phase 6 (refund of the line if it commits later).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409],
    success: { status: 200, description: 'Cancelled' },
  },
  outcome: {
    tag: dTag,
    summary: 'Record the outcome (medical record)',
    description:
      'Initial assessment, recovery %, mortality stopped day, water intake, notes, clearance. If-Match (0 creates).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    headers: IF_MATCH_HEADER,
    errors: [404, 409, 422],
    success: { status: 200, description: 'Outcome' },
  },
  vetOutsideList: {
    tag: dTag,
    summary: 'Outside prescriptions assigned to me',
    description: 'UNDER_REVIEW first.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    success: { status: 200, description: 'Page', paginated: true },
  },
  vetOutsideGet: {
    tag: dTag,
    summary: 'An outside prescription (files)',
    description: 'With 5-minute signed file URLs.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: { status: 200, description: 'Outside prescription' },
  },
  countersign: {
    tag: dTag,
    summary: 'Countersign (→ a normal Rx)',
    description:
      'Same body as a draft (without farmId) + acknowledgements: created and issued at once in your name (source OUTSIDE_COUNTERSIGNED). Reviewer ≠ uploader.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409, 422],
    success: { status: 200, description: 'Countersigned' },
  },
  reject: {
    tag: dTag,
    summary: 'Reject an outside prescription',
    description: 'Reason required.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409],
    success: { status: 200, description: 'Rejected' },
  },
  adminList: {
    tag: aTag,
    summary: 'Prescriptions',
    description:
      "Issued prescriptions (scoped by the vet's warehouse); filters status, vet, farm, antimicrobial, issue date range.",
    auth: AUTH_STAFF,
    permission: 'vets.view',
    success: { status: 200, description: 'Page', paginated: true },
  },
  adminStats: {
    tag: aTag,
    summary: 'Prescription counts for a date range',
    description:
      'Issued prescriptions created between two India days (both inclusive, at most 92 days apart), by status, and how many are antimicrobial. Drafts never count. Same scope as the list.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [422],
    success: {
      status: 200,
      description: 'Counts',
      data: Joi.object({
        from: Joi.string(),
        to: Joi.string(),
        total: Joi.number().integer(),
        byStatus: countsSchema('Prescriptions per status'),
        antimicrobial: Joi.number().integer(),
      }),
    },
  },
  adminGet: {
    tag: aTag,
    summary: 'A prescription',
    description:
      'Document, items, flocks, overridden warnings, outcome and a fresh signature check.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [404],
    success: { status: 200, description: 'Prescription' },
  },
  export: {
    tag: aTag,
    summary: 'Export prescriptions (CSV)',
    description:
      'text/csv of the filter (≤ 5000 rows; cells starting with = + - @ are quoted against formula injection). Antimicrobial-use reporting.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    success: { status: 200, description: 'CSV' },
  },
  adminCancel: {
    tag: aTag,
    summary: 'Cancel a prescription',
    description: 'Reason + audit; never blocked.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409],
    success: { status: 200, description: 'Cancelled' },
  },
  warnings: {
    tag: aTag,
    summary: 'Overridden warnings',
    description:
      'Every DUPLICATE_THERAPY / INTERACTION / OFF_LABEL a vet overrode, with the reason.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    success: { status: 200, description: 'Page', paginated: true },
  },
  templatesAdmin: {
    tag: aTag,
    summary: 'Prescription templates',
    description: 'All templates (active and inactive).',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    success: { status: 200, description: 'Templates' },
  },
  createTemplate: {
    tag: aTag,
    summary: 'Create a template',
    description:
      'Name, disease code, items (variant, dose + unit, route, frequency, duration, withdrawal defaults). GLOBAL `vets.configure`.',
    auth: AUTH_STAFF,
    permission: 'vets.configure',
    errors: [422, 503],
    success: { status: 201, description: 'Template' },
  },
  updateTemplate: {
    tag: aTag,
    summary: 'Edit / deactivate a template',
    description: 'If-Match; `active: false` = deactivate (templates are never deleted).',
    auth: AUTH_STAFF,
    permission: 'vets.configure',
    headers: IF_MATCH_HEADER,
    errors: [404, 409, 422],
    success: { status: 200, description: 'Template' },
  },
  deactivateTemplate: {
    tag: aTag,
    summary: 'Deactivate a template',
    description: 'If-Match. Vets no longer see it; issued prescriptions keep their copy.',
    auth: AUTH_STAFF,
    permission: 'vets.configure',
    headers: IF_MATCH_HEADER,
    errors: [404, 409],
    success: { status: 200, description: 'Template' },
  },
  outsideAdminList: {
    tag: aTag,
    summary: 'Outside prescriptions',
    description: 'Filter by status / reviewer.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    success: { status: 200, description: 'Page', paginated: true },
  },
  assign: {
    tag: aTag,
    summary: 'Assign a reviewer vet',
    description: 'UPLOADED → UNDER_REVIEW (or reassign while under review). Reviewer ≠ uploader.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409],
    success: { status: 200, description: 'Assigned' },
  },
} satisfies Record<string, RouteDocs>;
