import Joi from 'joi';

import { EWAY_NO, EWAY_NO_TEXT, ID, REASON, VERSION } from '../../middleware/http.js';
import { DISPOSITIONS, HOLD_REASONS, WRITE_OFF_REASONS } from './quarantine.rules.js';

const LIMIT = Joi.number().integer().min(1).max(100).default(20);
const CURSOR = Joi.string().max(400);
const QTY = Joi.number().integer().min(1).max(1_000_000);
const EVIDENCE = Joi.array().items(Joi.string().trim().max(300)).max(12).default([]);
const PAISE = Joi.number().integer().min(1).max(10_000_000_000);
const NOTE = Joi.string().trim().max(500).allow(null);
const PAGE = { limit: LIMIT, cursor: CURSOR };

export const idParam = { params: Joi.object({ id: ID.required() }) };
const versioned = { ...idParam, body: Joi.object({ expectedVersion: VERSION.required() }) };
const withReason = {
  ...idParam,
  body: Joi.object({ expectedVersion: VERSION.required(), reason: REASON.required() }),
};
const withNote = {
  ...idParam,
  body: Joi.object({ expectedVersion: VERSION.required(), note: NOTE }),
};

export const kpisQuery = { querystring: Joi.object({ warehouseId: ID }) };

// ── holds ──
export const holdsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid(
      'OPEN',
      'ACTIVE',
      'UNDER_INVESTIGATION',
      'DISPOSITION_PENDING',
      'CLOSED',
      'CANCELLED',
    ),
    reasonCode: Joi.string().valid(...HOLD_REASONS),
    batchId: ID,
    q: Joi.string().trim().max(40),
    ...PAGE,
  }),
};
export const holdCreate = {
  body: Joi.object({
    warehouseId: ID.required(),
    batchId: ID.required(),
    binId: ID.allow(null),
    qty: QTY.description('Default: all available units of the batch (in the bin)'),
    reasonCode: Joi.string()
      .valid(...HOLD_REASONS)
      .required(),
    notes: REASON.required(),
    evidenceKeys: EVIDENCE,
  }),
};
export const holdEscalate = { ...idParam, body: Joi.object({ note: REASON.required() }) };
export const holdCancel = withReason;
export const holdDisposition = {
  ...idParam,
  body: Joi.object({
    type: Joi.string()
      .valid(...DISPOSITIONS)
      .required(),
    expectedVersion: VERSION.required(),
    reason: REASON.required(),
    reasonCode: Joi.string()
      .valid(...WRITE_OFF_REASONS)
      .when('type', { is: 'DISPOSAL', then: Joi.required(), otherwise: Joi.forbidden() })
      .description(
        'DISPOSAL: decides who pays (vendor for EXPIRY / AGEING / VENDOR_CAUSED on SOR / JIT stock)',
      ),
    unitCostPaise: PAISE.when('type', { is: 'DISPOSAL', otherwise: Joi.forbidden() }).description(
      'Only when the SKU has no purchase price here (flagged as manual)',
    ),
    borneBy: Joi.string()
      .valid('VENDOR', 'FARMX', 'LOGISTICS')
      .when('type', { is: 'DISPOSAL', otherwise: Joi.forbidden() })
      .description('D-84: who pays for a returned unit; needed when the return left it open'),
    evidenceKeys: EVIDENCE,
  }),
};

// ── investigations ──
export const investigationsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('OPEN', 'SUBMITTED', 'DECIDED', 'CANCELLED'),
    source: Joi.string().valid('HOLD', 'EXCURSION', 'RETURN', 'COA'),
    ...PAGE,
  }),
};
export const investigationPatch = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    checklist: Joi.array()
      .items(
        Joi.object({
          key: Joi.string().trim().max(40).required(),
          label: Joi.string().trim().max(120).required(),
          done: Joi.boolean().required(),
          note: Joi.string().trim().max(300).allow(null),
        }),
      )
      .max(20)
      .unique('key'),
    findings: Joi.string().trim().max(2000),
    rootCause: Joi.string().trim().max(60).allow(null),
    evidenceKeys: Joi.array().items(Joi.string().trim().max(300)).max(12),
  }).min(2),
};
export const investigationSubmit = versioned;
export const investigationDecide = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    decision: Joi.string()
      .valid(...DISPOSITIONS)
      .required(),
    note: REASON.required(),
  }),
};
export const investigationCancel = withReason;

// ── expiry ──
export const expiryQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    bucket: Joi.string().valid('0-30', '31-60', '61-90', 'expired').default('0-30'),
    ownerType: Joi.string().valid('SOR', 'FARMX', 'JIT'),
    q: Joi.string().trim().max(80),
    ...PAGE,
  }),
};

/** W14.05: dispose / return expired or damaged stock of a batch (no hold). */
export const dispositionCreate = {
  body: Joi.object({
    type: Joi.string().valid('RTV', 'DISPOSAL').required(),
    warehouseId: ID.required(),
    batchId: ID.required(),
    fromStatus: Joi.string().valid('EXPIRED', 'DAMAGED').required(),
    binId: ID.allow(null),
    qty: QTY.description('Default: every free unit in that status'),
    reason: REASON.required(),
    reasonCode: Joi.string()
      .valid(...WRITE_OFF_REASONS)
      .when('type', { is: 'DISPOSAL', then: Joi.required(), otherwise: Joi.forbidden() }),
    unitCostPaise: PAISE.when('type', { is: 'DISPOSAL', otherwise: Joi.forbidden() }),
    vendorId: ID.when('type', { is: 'RTV', otherwise: Joi.forbidden() }).description(
      'Default: the vendor of the stock',
    ),
    evidenceKeys: EVIDENCE,
  }),
};

// ── write-offs ──
export const writeOffsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid(
      'DRAFT',
      'PENDING_QA',
      'PENDING_FINANCE',
      'APPROVED',
      'POSTED',
      'REJECTED',
      'CANCELLED',
    ),
    source: Joi.string().valid('HOLD', 'EXPIRY', 'DAMAGE'),
    batchId: ID,
    ...PAGE,
  }),
};
export const writeOffSubmit = versioned;
export const writeOffApprove = withNote;
export const writeOffReason = withReason;
export const writeOffCertificate = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    receipt: Joi.string()
      .trim()
      .max(4000)
      .required()
      .description('Upload receipt of the destruction certificate (purpose wms_document)'),
  }),
};

// ── returns to vendor ──
export const vendorReturnsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('DRAFT', 'APPROVED', 'DISPATCHED', 'CLOSED', 'CANCELLED'),
    vendorId: ID,
    source: Joi.string().valid('HOLD', 'EXPIRY', 'DAMAGE', 'SOR_AGEING', 'RETURN'),
    ...PAGE,
  }),
};
export const vendorReturnApprove = withNote;
export const vendorReturnDispatch = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    ewayNo: Joi.string()
      .pattern(EWAY_NO)
      .allow(null)
      .messages({ 'string.pattern.base': EWAY_NO_TEXT }),
  }),
};
export const vendorReturnClose = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    vendorRef: Joi.string()
      .trim()
      .min(2)
      .max(60)
      .required()
      .description('Vendor acknowledgement / credit note number'),
    note: NOTE,
  }),
};
export const vendorReturnCancel = withReason;
