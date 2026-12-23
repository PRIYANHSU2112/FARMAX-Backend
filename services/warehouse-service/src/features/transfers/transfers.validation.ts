import Joi from 'joi';

import { EWAY_NO, EWAY_NO_TEXT, ID, REASON, VERSION } from '../../middleware/http.js';

const DAY = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .messages({ 'string.pattern.base': 'must be a date YYYY-MM-DD' });
const QTY = Joi.number().integer().min(0).max(1_000_000);
const LIMIT = Joi.number().integer().min(1).max(100).default(20);
const CURSOR = Joi.string().max(400);
const PARTY = Joi.string().valid('CARRIER', 'SOURCE', 'DESTINATION');
const EVIDENCE = Joi.array().items(Joi.string().trim().max(300)).max(12).default([]);

export const idParam = { params: Joi.object({ id: ID.required() }) };
const docParams = { params: Joi.object({ id: ID.required(), docId: ID.required() }) };

const YMD = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .message('use YYYY-MM-DD');
/** D-78: KPIs and analytics take an optional IST day range. */
export const kpisQuery = { querystring: Joi.object({ warehouseId: ID, from: YMD, to: YMD }) };
export const previewQuery = {
  querystring: Joi.object({
    sourceWarehouseId: ID.required(),
    destWarehouseId: ID.required(),
    variantId: ID.required(),
  }),
};

export const scanSchema = {
  ...idParam,
  body: Joi.object({
    code: Joi.string().trim().min(3).max(200).required(),
    qty: Joi.number().integer().min(1).max(100_000),
  }),
};
export const scanOutSchema = {
  ...idParam,
  body: Joi.object({ reason: REASON.allow(null), expectedVersion: VERSION.required() }),
};
export const cancelSchema = {
  ...idParam,
  body: Joi.object({ reason: REASON.required(), expectedVersion: VERSION.required() }),
};
export const completeSchema = {
  ...idParam,
  body: Joi.object({ expectedVersion: VERSION.required() }),
};

// ── documents ──

export const docsList = idParam;
export const docIssue = { ...idParam, body: Joi.object({}).empty(null).default({}) };
export const docOne = docParams;
export const docCancel = { ...docParams, body: Joi.object({ reason: REASON.required() }) };
export const docEway = {
  ...docParams,
  body: Joi.object({
    ewayNo: Joi.string()
      .pattern(EWAY_NO)
      .required()
      .messages({ 'string.pattern.base': EWAY_NO_TEXT }),
  }),
};

// ── claims ──

const CLAIM_LINES = Joi.array()
  .items(
    Joi.object({
      lineNo: Joi.number().integer().min(1).required(),
      type: Joi.string().valid('SHORT', 'DAMAGED').required(),
      qty: QTY.min(1).required(),
    }),
  )
  .min(1)
  .max(200)
  .unique(
    (a: { lineNo: number; type: string }, b: { lineNo: number; type: string }) =>
      a.lineNo === b.lineNo && a.type === b.type,
  );

export const claimsQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'CANCELLED'),
    transferId: ID,
    warehouseId: ID,
    cursor: CURSOR,
    limit: LIMIT,
  }),
};
export const claimCreate = {
  body: Joi.object({
    transferId: ID.required(),
    lines: CLAIM_LINES.required(),
    liableParty: PARTY.required(),
    reason: REASON.required(),
    evidenceKeys: EVIDENCE,
  }),
};
export const claimVersion = {
  ...idParam,
  body: Joi.object({ expectedVersion: VERSION.required() }),
};
export const claimApprove = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    note: Joi.string().trim().max(500).allow(null, ''),
  }),
};
export const claimReason = {
  ...idParam,
  body: Joi.object({ expectedVersion: VERSION.required(), reason: REASON.required() }),
};

// ── lanes ──

const LANE_FIELDS = {
  sourceMinQty: QTY,
  destReorderPoint: QTY,
  destTargetQty: QTY,
  ruleType: Joi.string().valid('REORDER_POINT', 'DEMAND'),
  coverDays: Joi.number().integer().min(1).max(120),
  active: Joi.boolean(),
};
export const lanesQuery = {
  querystring: Joi.object({
    sourceWarehouseId: ID,
    destWarehouseId: ID,
    variantId: ID,
    active: Joi.boolean(),
    cursor: CURSOR,
    limit: LIMIT,
  }),
};
export const laneCreate = {
  body: Joi.object({
    sourceWarehouseId: ID.required(),
    destWarehouseId: ID.required(),
    variantId: ID.required(),
    ...LANE_FIELDS,
    sourceMinQty: QTY.required(),
    destReorderPoint: QTY.required(),
    ruleType: LANE_FIELDS.ruleType.required(),
  }),
};
export const laneUpdate = {
  ...idParam,
  body: Joi.object({ ...LANE_FIELDS, expectedVersion: VERSION.required() }).min(2),
};
export const laneDelete = {
  ...idParam,
  querystring: Joi.object({ expectedVersion: VERSION.required() }),
};

// ── engine ──

export const suggestionsQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('OPEN', 'APPROVED', 'FLAGGED', 'DISMISSED'),
    warehouseId: ID,
    runDate: DAY,
    cursor: CURSOR,
    limit: LIMIT,
  }),
};
export const suggestionApprove = {
  ...idParam,
  body: Joi.object({ qty: QTY.min(1) })
    .empty(null)
    .default({}),
};
export const suggestionFlag = { ...idParam, body: Joi.object({ reason: REASON.required() }) };
export const suggestionDismiss = {
  ...idParam,
  body: Joi.object({ reason: REASON.allow(null) })
    .empty(null)
    .default({}),
};
export const runSchema = { body: Joi.object({}).empty(null).default({}) };
