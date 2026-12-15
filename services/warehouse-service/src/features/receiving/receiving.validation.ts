import Joi from 'joi';

import { ID, REASON, VERSION } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';
import { GRN_STATUSES, INSPECTION_CHECKS, RESOLUTIONS, STAGES } from './receiving.rules.js';

/** Commands that create documents take an `Idempotency-Key` (handheld retries are safe). */
export const IDEMPOTENCY = Joi.object({
  'idempotency-key': Joi.string().trim().min(8).max(64).required(),
}).unknown(true);

const DATE = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const QTY = Joi.number().integer().min(0).max(1_000_000);
const MEDIA = Joi.array().items(ID).max(10);
const OWNER = Joi.string().valid('SOR', 'FARMX', 'JIT');
const NOTE = Joi.string().trim().max(500).allow(null, '');
const idParam = { params: Joi.object({ id: ID.required() }) };
const RANGE = { from: DATE, to: DATE };

export const listQuery = {
  querystring: Joi.object({
    tab: Joi.string().valid('pending', 'received', 'variances').default('pending'),
    warehouseId: ID,
    q: Joi.string().trim().min(2).max(40),
    vendorId: ID,
    ...RANGE,
    // D-78 queue filters + numbered pages
    stage: Joi.string().valid(...Object.keys(STAGES)),
    grnStatus: Joi.string().valid(...GRN_STATUSES),
    scheduledDate: DATE,
    categoryId: ID,
    cursor: PAGING.cursor,
    page: PAGING.page,
    limit: PAGING.limit,
  })
    .oxor('cursor', 'page')
    .oxor('stage', 'grnStatus'),
};
export const countsQuery = { querystring: Joi.object({ warehouseId: ID }) };
export const exportQuery = {
  querystring: Joi.object({
    tab: Joi.string().valid('pending', 'received', 'variances').default('received'),
    warehouseId: ID,
    from: DATE.required(),
    to: DATE.required(),
  }),
};
export const startSchema = {
  body: Joi.object({
    warehouseId: ID.required(),
    restockRequestId: ID.allow(null),
    vendorId: ID.allow(null),
    mode: Joi.string().valid('STANDARD', 'BLIND').default('STANDARD'),
  }),
};
export const detailSchema = idParam;
export const challanSchema = {
  ...idParam,
  body: Joi.object({
    challanNo: Joi.string().trim().min(1).max(40).required(),
    challanDate: DATE.required(),
    mediaId: ID.allow(null),
  }),
};
export const stagingSchema = {
  ...idParam,
  body: Joi.object({
    dockCode: Joi.string().trim().max(20).allow(null),
    stagingAreaId: ID.allow(null),
  }),
};
export const linesSchema = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    lines: Joi.array()
      .min(1)
      .max(200)
      .items(
        Joi.object({
          lineNo: Joi.number().integer().min(1),
          restockRequestId: ID.allow(null),
          variantId: ID.required(),
          batchNo: Joi.string().trim().max(40).allow(null),
          mfgDate: DATE.allow(null),
          expiryDate: DATE.allow(null),
          countedQty: QTY.required(),
          damagedQty: QTY.default(0),
          ownerType: OWNER.allow(null),
          mediaIds: MEDIA,
          remarks: NOTE,
          tempC: Joi.number().precision(1).min(-40).max(60).allow(null),
        }),
      )
      .required(),
  }),
};
/** D-78 (D13) one-form Create GRN (lines as in the count). */
export const quickSchema = {
  headers: IDEMPOTENCY,
  body: Joi.object({
    warehouseId: ID.required(),
    restockRequestId: ID.allow(null),
    vendorId: ID.allow(null),
    challanNo: Joi.string().trim().min(1).max(40).required(),
    challanDate: DATE.required(),
    mediaId: ID.allow(null),
    dockCode: Joi.string().trim().max(20).allow(null),
    lines: linesSchema.body.extract('lines'),
  }).or('restockRequestId', 'vendorId'),
};
export const scanSchema = {
  ...idParam,
  body: Joi.object({
    scanId: ID.required().description(
      'Client-generated uuid: a retried scan is not counted twice.',
    ),
    code: Joi.string().trim().min(3).max(120).required(),
    qty: Joi.number().integer().min(1).max(100_000).default(1),
    stagingCode: Joi.string().trim().max(20).allow(null),
  }),
};
export const voidScanSchema = { params: Joi.object({ id: ID.required(), scanId: ID.required() }) };
export const voidSchema = { ...idParam, body: Joi.object({ reason: REASON.required() }) };
export const checksSchema = {
  ...idParam,
  body: Joi.object({
    checks: Joi.array()
      .max(INSPECTION_CHECKS.length)
      .items(
        Joi.object({
          code: Joi.string()
            .valid(...INSPECTION_CHECKS)
            .required(),
          passed: Joi.boolean().required(),
          note: NOTE,
        }),
      )
      .required(),
    remarks: NOTE,
    mediaIds: MEDIA,
  }),
};
export const decideSchema = {
  ...idParam,
  body: Joi.object({
    lines: Joi.array()
      .min(1)
      .max(200)
      .items(
        Joi.object({
          receiptId: ID.required(),
          lineNo: Joi.number().integer().min(1).required(),
          acceptedQty: QTY.required(),
          holdQty: QTY.required(),
          reasonCode: Joi.string().trim().max(30).allow(null),
        }),
      )
      .required(),
    remarks: NOTE,
    recordVariance: Joi.boolean().default(false),
  }),
};

// ── D-78 GRN approval + comments ──

export const grnSubmitSchema = { ...idParam, body: Joi.object({ note: NOTE }).default({}) };
export const grnRejectSchema = { ...idParam, body: Joi.object({ note: REASON.required() }) };
export const commentSchema = {
  ...idParam,
  body: Joi.object({ body: Joi.string().trim().min(1).max(1000).required() }),
};

// ── variances / debit notes / disposals ──

export const variancesQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('OPEN', 'PENDING_APPROVAL', 'APPROVED', 'RESOLVED', 'CANCELLED'),
    type: Joi.string().valid('SHORT', 'EXCESS', 'DAMAGED', 'UNPLANNED', 'QUALITY'),
    vendorId: ID,
    ...RANGE,
    cursor: PAGING.cursor,
    limit: PAGING.limit,
  }),
};
export const variancePatch = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    reasonCode: Joi.string().trim().max(30).allow(null),
    note: NOTE,
    mediaIds: MEDIA,
  }),
};
export const decisionSchema = { ...idParam, body: Joi.object({ note: NOTE }).default({}) };
export const vendorResponseSchema = {
  ...idParam,
  body: Joi.object({ response: Joi.string().trim().min(2).max(500).required() }),
};
export const resolveSchema = {
  ...idParam,
  body: Joi.object({
    resolution: Joi.string()
      .valid(...RESOLUTIONS)
      .required(),
    note: NOTE,
  }),
};

const DN_LINE = Joi.object({
  kind: Joi.string().valid('ITEM', 'HANDLING').default('ITEM'),
  variantId: ID.allow(null).when('kind', { is: 'ITEM', then: Joi.required() }),
  description: Joi.string().trim().max(200).allow(null),
  qty: Joi.number().integer().min(1).max(1_000_000).required(),
  rate: Joi.number().precision(2).min(0).max(10_000_000).allow(null),
  gstRate: Joi.number().precision(2).min(0).max(100).allow(null),
});
export const dnCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    vendorId: ID.required(),
    receivingId: ID.allow(null),
    restockRequestId: ID.allow(null),
    reason: NOTE,
    lines: Joi.array().min(1).max(100).items(DN_LINE).required(),
  }),
};
export const dnPatch = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    reason: NOTE,
    lines: Joi.array().min(1).max(100).items(DN_LINE),
  }),
};
export const dnQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'CANCELLED'),
    vendorId: ID,
    receivingId: ID,
    ...RANGE,
    cursor: PAGING.cursor,
    limit: PAGING.limit,
  }),
};
export const dnCancel = { ...idParam, body: Joi.object({ note: REASON.required() }) };

export const disposeSchema = {
  ...idParam,
  body: Joi.object({
    lines: Joi.array()
      .min(1)
      .max(100)
      .items(
        Joi.object({
          receiptId: ID.required(),
          lineNo: Joi.number().integer().min(1).required(),
          qty: Joi.number().integer().min(1).required(),
        }),
      )
      .required(),
    action: Joi.string().valid('WRITE_OFF').default('WRITE_OFF'),
    reasonCode: Joi.string().trim().min(2).max(30).required(),
    note: NOTE,
    mediaIds: MEDIA,
  }),
};
export const disposalsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED'),
    receivingId: ID,
    ...RANGE,
    cursor: PAGING.cursor,
    limit: PAGING.limit,
  }),
};

// ── reports ──

export const overviewQuery = {
  querystring: Joi.object({ warehouseId: ID.required(), date: DATE, ...RANGE }).and('from', 'to'),
};
export const scorecardsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    from: DATE.required(),
    to: DATE.required(),
    page: PAGING.page.default(1),
    limit: PAGING.limit,
  }),
};
export const topVendorsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    from: DATE.required(),
    to: DATE.required(),
    limit: Joi.number().integer().min(1).max(20).default(5),
  }),
};
export const scorecardQuery = {
  querystring: Joi.object({
    vendorId: ID,
    warehouseId: ID,
    from: DATE.required(),
    to: DATE.required(),
  }),
};
export const scorecardShipmentsQuery = {
  querystring: Joi.object({
    vendorId: ID.required(),
    from: DATE.required(),
    to: DATE.required(),
    cursor: PAGING.cursor,
    limit: PAGING.limit,
  }),
};
