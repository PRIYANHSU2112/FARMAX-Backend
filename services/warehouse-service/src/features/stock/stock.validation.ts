import Joi from 'joi';
import { ID, PAGE, REASON, VERSION } from '../../middleware/http.js';
import { APPROVAL_SUBJECTS } from '../approvals/index.js';
import { OWNER_TYPES, STOCK_STATUSES } from './stock.rules.js';

const DATE = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .messages({ 'string.pattern.base': 'must be a date YYYY-MM-DD' });
const QTY = Joi.number().integer().min(1).max(1_000_000);
const STATUS = Joi.string().valid(...STOCK_STATUSES);
const OWNER = Joi.string().valid(...OWNER_TYPES);
const BATCH_NO = Joi.string()
  .trim()
  .min(1)
  .max(40)
  .pattern(/^[A-Za-z0-9][A-Za-z0-9/_.-]*$/);

/** A batch expires after it was made (dates are YYYY-MM-DD, so text order is date order). */
const expiryAfterMfg: Joi.CustomValidator<{
  mfgDate?: string | null;
  expiryDate?: string | null;
}> = (value, helpers) =>
  typeof value.mfgDate === 'string' &&
  typeof value.expiryDate === 'string' &&
  value.expiryDate <= value.mfgDate
    ? helpers.message({ custom: '"expiryDate" must be after "mfgDate"' })
    : value;

/** Commands that create something take an `Idempotency-Key` (handheld retries are safe). */
export const IDEMPOTENCY = Joi.object({
  'idempotency-key': Joi.string().trim().min(8).max(64).required(),
}).unknown(true);

export const receiptSchema = {
  headers: IDEMPOTENCY,
  body: Joi.object({
    warehouseId: ID.required(),
    sourceType: Joi.string().valid('VENDOR', 'RETURN').default('VENDOR'),
    vendorId: ID.allow(null),
    restockRequestId: ID.allow(null).when('sourceType', { is: 'RETURN', then: Joi.forbidden() }),
    gateEntryId: ID.allow(null).description(
      'D-62: the inbound truck (gate entry) this CN unloads. The receipt ALWAYS posts; it is linked only while the truck is between UNLOADING and its outward pass (else `warnings[GATE_LINK_SKIPPED]`).',
    ),
    finalForGate: Joi.boolean()
      .default(false)
      .description(
        'D-62: the LAST receipt of the truck — moves the gate entry UNLOADING → UNLOADED.',
      ),
    notes: Joi.string().trim().max(500).allow(null, ''),
    lines: Joi.array()
      .items(
        Joi.object({
          variantId: ID.required(),
          batchNo: BATCH_NO.required(),
          mfgDate: DATE.allow(null),
          expiryDate: DATE.allow(null),
          qty: QTY.required(),
          binId: ID.allow(null),
          ownerType: OWNER,
          vendorId: ID.allow(null),
        }).custom(expiryAfterMfg),
      )
      .min(1)
      .max(200)
      .required(),
  }),
};

export const receiptsQuery = {
  querystring: Joi.object({ warehouseId: ID, ...PAGE }),
};

export const idParam = { params: Joi.object({ id: ID.required() }) };

export const batchParam = { params: Joi.object({ batchId: ID.required() }) };

/** D-78 (D13) batch by hand. */
export const createBatchSchema = {
  body: Joi.object({
    variantId: ID.required(),
    batchNo: BATCH_NO.required(),
    mfgDate: DATE.allow(null),
    expiryDate: DATE.allow(null),
    vendorId: ID.allow(null),
  }).custom(expiryAfterMfg),
};

export const generateUnitsSchema = {
  ...batchParam,
  body: Joi.object({ warehouseId: ID.required() }),
};

export const releaseSchema = {
  body: Joi.object({
    warehouseId: ID.required(),
    batchId: ID.required(),
    binId: ID.allow(null),
    qty: QTY,
    from: Joi.string().valid('QC_HOLD', 'QUARANTINED', 'RETURNED').default('QC_HOLD'),
    reason: REASON,
  }),
};

export const holdSchema = {
  body: Joi.object({
    warehouseId: ID.required(),
    batchId: ID.required(),
    binId: ID.allow(null),
    qty: QTY,
    from: Joi.string().valid('AVAILABLE', 'QC_HOLD').default('AVAILABLE'),
    to: Joi.when('from', {
      is: 'QC_HOLD',
      then: Joi.string().valid('QUARANTINED').default('QUARANTINED'),
      otherwise: Joi.string().valid('QC_HOLD', 'QUARANTINED').default('QC_HOLD'),
    }),
    reason: REASON.required(),
  }),
};

export const QUALITY_REVIEW_REASONS = [
  'AWAITING_COA',
  'SAMPLE_PENDING',
  'TEMPERATURE_EXCURSION',
  'PACKAGING_DAMAGE',
  'LABEL_MISMATCH',
  'EXPIRY_CONCERN',
  'OTHER',
] as const;

export const releaseCheckSchema = {
  querystring: Joi.object({ warehouseId: ID.required(), batchId: ID.required(), binId: ID }),
};

export const qualityReviewSchema = {
  body: Joi.object({
    warehouseId: ID.required(),
    batchId: ID.required(),
    binId: ID,
    reasonCode: Joi.string()
      .valid(...QUALITY_REVIEW_REASONS)
      .required(),
    note: REASON.required(),
    raiseException: Joi.boolean().default(false),
  }),
};

export const statusChangeSchema = {
  body: Joi.object({
    positionId: ID.required(),
    from: STATUS.required(),
    to: STATUS.required(),
    qty: QTY.required(),
    reason: REASON.required(),
  }),
};

export const moveSchema = {
  body: Joi.object({
    positionId: ID.required(),
    toBinId: ID.required(),
    qty: QTY.required(),
    status: STATUS.default('AVAILABLE'),
    reason: REASON,
  }),
};

/** D-74 W13 adds COUNT_DISCREPANCY / PHYSICAL_VARIANCE. */
export const ADJUSTMENT_REASONS = [
  'CYCLE_COUNT',
  'COUNT_DISCREPANCY',
  'PHYSICAL_VARIANCE',
  'DAMAGE_FOUND',
  'SYSTEM_ERROR',
  'FOUND_STOCK',
  'LOST',
  'SPOILAGE',
  'EXPIRED',
  'OTHER',
] as const;

export const adjustmentSchema = {
  headers: IDEMPOTENCY,
  body: Joi.object({
    warehouseId: ID.required(),
    reasonCode: Joi.string()
      .valid(...ADJUSTMENT_REASONS)
      .required(),
    note: Joi.string().trim().max(500).allow(null),
    reasonCategory: Joi.string().trim().max(40),
    mediaIds: Joi.array().items(ID).max(10).unique().description('Evidence photos / documents'),
    lines: Joi.array()
      .items(
        Joi.object({
          positionId: ID.required(),
          status: STATUS.default('AVAILABLE'),
          delta: Joi.number().integer().min(-1_000_000).max(1_000_000).invalid(0).required(),
        }),
      )
      .min(1)
      .max(100),
    cycleCountId: ID.description(
      'D-74: a count in VARIANCE (its variance lines become the adjustment)',
    ),
    countLineIds: Joi.array()
      .items(ID)
      .min(1)
      .max(1000)
      .unique()
      .description('Only these count lines (default: every variance line)'),
  })
    .xor('lines', 'cycleCountId')
    .with('countLineIds', 'cycleCountId'),
};

export const approvalPreviewQuery = {
  querystring: Joi.object({
    subject: Joi.string()
      .valid(...APPROVAL_SUBJECTS)
      .default('STOCK_ADJUSTMENT'),
    units: Joi.number().integer().min(0).max(100_000_000).required(),
    pct: Joi.number().min(0).max(100_000),
    value: Joi.number().min(0).max(1_000_000_000_000),
  }),
};

export const adjustmentsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('PENDING_APPROVAL', 'APPLIED', 'REJECTED'),
    ...PAGE,
  }),
};

export const decideSchema = {
  ...idParam,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    note: Joi.string().trim().max(500).allow(null),
  }),
};

export const ownerSchema = {
  ...idParam,
  body: Joi.object({
    ownerType: OWNER.required(),
    vendorId: ID.allow(null),
    reason: REASON.required(),
  }),
};

export const relabelSchema = {
  params: Joi.object({ positionId: ID.required() }),
  body: Joi.object({
    reason: REASON.required(),
    splits: Joi.array()
      .items(
        Joi.object({
          batchNo: BATCH_NO.required(),
          mfgDate: DATE.allow(null),
          expiryDate: DATE.allow(null),
          binId: ID.allow(null),
          qty: QTY.required(),
        }).custom(expiryAfterMfg),
      )
      .min(1)
      .max(20)
      .required(),
  }),
};

const THRESHOLD = {
  safetyStock: Joi.number().integer().min(0).max(1_000_000).required(),
  reorderLevel: Joi.number().integer().min(0).max(1_000_000).required(),
  targetStock: Joi.number().integer().min(0).max(1_000_000).required(),
};

export const thresholdParams = {
  params: Joi.object({ warehouseId: ID.required(), variantId: ID.required() }),
};

export const thresholdSchema = { ...thresholdParams, body: Joi.object(THRESHOLD) };

export const thresholdBulkSchema = {
  body: Joi.object({
    warehouseId: ID.required(),
    rows: Joi.array()
      .items(Joi.object({ variantId: ID.required(), ...THRESHOLD }))
      .min(1)
      .max(500)
      .unique('variantId')
      .required(),
  }),
};

export const proposalSchema = {
  body: Joi.object({
    from: STATUS.required(),
    to: STATUS.required(),
    action: Joi.string().valid('ADD', 'REMOVE').default('ADD'),
    reasonEvent: Joi.string().trim().min(5).max(500).required(),
    roleLabel: Joi.string().trim().max(80).allow(null),
  }),
};

export const proposalsQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED'),
    ...PAGE,
  }),
};

export const proposalDecisionSchema = {
  ...idParam,
  body: Joi.object({
    note: Joi.string().trim().max(500).allow(null),
    permissionKey: Joi.string()
      .pattern(/^[a-z]+\.[a-z_]+$/)
      .allow(null),
    roleLabel: Joi.string().trim().max(80).allow(null),
  }),
};

export const settingsSchema = {
  querystring: Joi.object({
    scope: Joi.alternatives(ID, Joi.string().valid('GLOBAL')).default('GLOBAL'),
  }),
  body: Joi.object({
    'stock.qcOnReceipt': Joi.boolean(),
    'stock.nearExpiryDays': Joi.number().integer().min(1).max(730),
    'stock.releasePolicy': Joi.string().valid('CONTROLLED', 'AUTO'),
    'stock.serializedCategoryIds': Joi.array().items(ID).max(200),
    'stock.freezeMaxMinutes': Joi.number().integer().min(15).max(240),
    'stock.rollbackWindowHours': Joi.number().integer().min(1).max(72),
  }).min(1),
};

export const settingsQuery = {
  querystring: Joi.object({
    scope: Joi.alternatives(ID, Joi.string().valid('GLOBAL')).default('GLOBAL'),
  }),
};

export const reasonSchema = { body: Joi.object({ reason: REASON.required() }) };

export const dlqParam = Joi.object({ id: Joi.string().max(64).required() });
export const reconcileQuery = {
  querystring: Joi.object({ type: Joi.string().valid('stock', 'allocation').default('stock') }),
};

const VENDOR = {
  name: Joi.string().trim().min(2).max(120),
  gstin: Joi.string()
    .trim()
    .uppercase()
    .pattern(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/)
    .allow(null),
  phone: Joi.string()
    .trim()
    .pattern(/^\+?\d{10,15}$/)
    .allow(null),
  email: Joi.string().trim().lowercase().email().max(254).allow(null),
  defaultOwnership: OWNER,
  status: Joi.string().valid('ACTIVE', 'INACTIVE'),
};
export const vendorsQuery = {
  querystring: Joi.object({
    q: Joi.string().trim().min(1).max(60),
    variantId: ID,
    status: Joi.string().valid('ACTIVE', 'INACTIVE'),
    ...PAGE,
  }),
};
export const createVendorSchema = {
  body: Joi.object({
    code: Joi.string()
      .trim()
      .uppercase()
      .pattern(/^[A-Z0-9][A-Z0-9-]{1,19}$/)
      .required(),
    ...VENDOR,
    name: VENDOR.name.required(),
  }),
};
export const updateVendorSchema = {
  ...idParam,
  body: Joi.object({ ...VENDOR, expectedVersion: VERSION.required() }).min(2),
};
export const vendorVariantsSchema = {
  ...idParam,
  body: Joi.array()
    .items(
      Joi.object({
        variantId: ID.required(),
        ownershipModel: OWNER.required(),
        leadTimeDays: Joi.number().integer().min(0).max(365),
        moq: Joi.number().integer().min(1).max(1_000_000),
        isPreferred: Joi.boolean(),
        requiresUnitQr: Joi.boolean(),
      }),
    )
    .max(1000)
    .unique('variantId')
    .required(),
};
