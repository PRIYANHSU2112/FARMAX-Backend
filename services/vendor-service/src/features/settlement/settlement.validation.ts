import Joi from 'joi';

import { DAY, EXPECTED_VERSION, ID, NOTE, PAGE, PAISE, REASON, idParams } from '../../middleware/http.js';

const TERM_STATUS = ['DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'SUPERSEDED', 'REJECTED'] as const;
const PAYABLE_STATUS = ['PENDING_PRICING', 'ACCRUED', 'ON_HOLD', 'IN_RUN', 'SETTLED'] as const;
const DEDUCTION_STATUS = ['DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'APPLIED', 'REJECTED', 'CANCELLED'] as const;
const RUN_STATUS = ['DRAFT', 'PENDING_APPROVAL', 'PENDING_DUAL', 'APPROVED', 'ON_HOLD', 'PAID', 'REJECTED'] as const;
const DEDUCTION_KINDS = ['WRITE_OFF', 'STORAGE', 'RTV_FREIGHT', 'DEBIT_NOTE', 'OTHER'] as const;

const decide = { ...idParams, body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: NOTE }) };
const decideWithReason = { ...idParams, body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: REASON.required() }) };

// ── terms ──

const termFields = {
  basis: Joi.string().valid('RATE', 'COMMISSION').description('RATE = consignment rate × qty · COMMISSION = price − max(commission, min fee × qty)'),
  ratePaise: PAISE.allow(null).description('RATE: paise per unit'),
  commissionBps: Joi.number().integer().min(0).max(10_000).allow(null).description('COMMISSION: basis points of the price (1250 = 12.5 %)'),
  minFeePaise: Joi.number().integer().min(0).max(1_000_000_000).allow(null).description('COMMISSION: minimum fee per unit, paise'),
  gstRateBps: Joi.number().integer().min(0).max(2_800).allow(null).description('Vendor GST on the payable, basis points; null = the SKU rate'),
  note: NOTE,
};

export const listTermsSchema = {
  querystring: Joi.object({ vendorId: ID, status: Joi.string().valid(...TERM_STATUS), ...PAGE }),
};
export const createTermSchema = {
  body: Joi.object({
    vendorId: ID.required(),
    scopeKey: Joi.alternatives()
      .try(Joi.string().valid('ALL'), ID)
      .required()
      .description('`ALL` (every SKU of the vendor) or one variant id (wins over ALL)'),
    ...termFields,
    basis: termFields.basis.required(),
  }),
};
export const patchTermSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: EXPECTED_VERSION, ...termFields }).min(2),
};

// ── payables ──

export const listPayablesSchema = {
  querystring: Joi.object({
    vendorId: ID,
    status: Joi.string().valid(...PAYABLE_STATUS),
    kind: Joi.string().valid('TRANSFER', 'REVERSAL', 'LOSS'),
    runId: ID,
    ...PAGE,
  }),
};
export const holdPayableSchema = { ...idParams, body: Joi.object({ expectedVersion: EXPECTED_VERSION, reason: REASON.required() }) };
export const releasePayableSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    reason: REASON.required(),
    unitPricePaise: PAISE.description('Only for a payable never priced (NO_PRICE / NO_RATE): the unit price to pay at'),
  }),
};

// ── deductions ──

export const listDeductionsSchema = {
  querystring: Joi.object({
    vendorId: ID,
    status: Joi.string().valid(...DEDUCTION_STATUS),
    kind: Joi.string().valid(...DEDUCTION_KINDS, 'REVERSAL'),
    runId: ID,
    ...PAGE,
  }),
};
export const createDeductionSchema = {
  body: Joi.object({
    vendorId: ID.required(),
    kind: Joi.string()
      .valid(...DEDUCTION_KINDS)
      .required(),
    amountPaise: PAISE.required(),
    reason: REASON.required(),
    sourceNo: Joi.string().trim().max(40).allow(null).description('Document number it comes from (RTV-, debit note …)'),
    warehouseId: ID.allow(null),
  }),
};

// ── runs ──

export const listRunsSchema = {
  querystring: Joi.object({ vendorId: ID, status: Joi.string().valid(...RUN_STATUS), from: DAY, to: DAY, ...PAGE }),
};
export const generateRunsSchema = {
  body: Joi.object({
    day: DAY.description('IST day; default today. Takes payables accrued by that day’s cut-off.'),
    vendorId: ID.description('One vendor; default every vendor with something due'),
  }),
};
export const markPaidSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    utr: Joi.string()
      .trim()
      .pattern(/^[A-Za-z0-9]{6,30}$/)
      .required()
      .description('Bank transfer reference (UTR), unique'),
    paidAt: Joi.date().iso().required(),
    proofKey: Joi.string().trim().max(300).allow(null).description('media key of the payment advice (settlement_document)'),
  }),
};

// ── reversals ──

export const listReversalsSchema = {
  querystring: Joi.object({ status: Joi.string().valid('PENDING_APPROVAL', 'APPROVED', 'REJECTED'), runId: ID, ...PAGE }),
};
export const raiseReversalSchema = {
  body: Joi.object({ runId: ID.required(), amountPaise: PAISE.required(), reason: REASON.required() }),
};

// ── statements ──

export const listStatementsSchema = { querystring: Joi.object({ vendorId: ID, ...PAGE }) };
export const createStatementSchema = {
  body: Joi.object({ vendorId: ID.required(), from: DAY.required(), to: DAY.required() }),
};

// ── payees ──

export const vendorParams = { params: Joi.object({ vendorId: ID.required() }) };
export const putPayeeSchema = {
  ...vendorParams,
  body: Joi.object({
    expectedVersion: Joi.number().integer().min(0).description('Required when the vendor already has a payee'),
    accountName: Joi.string().trim().min(2).max(120).required(),
    accountNumber: Joi.string()
      .trim()
      .pattern(/^\d{9,18}$/)
      .required()
      .description('9–18 digits; stored encrypted, shown masked'),
    ifsc: Joi.string()
      .trim()
      .uppercase()
      .pattern(/^[A-Z]{4}0[A-Z0-9]{6}$/)
      .required(),
    bankName: Joi.string().trim().max(80).allow(null),
    proofKey: Joi.string().trim().max(300).allow(null).description('media key of the cancelled cheque / bank letter'),
    reason: REASON.required(),
  }),
};

// ── internal ──

export const lossTotalsSchema = {
  querystring: Joi.object({ from: Joi.date().iso().required(), to: Joi.date().iso().required() }),
};

export const settledUnitsSchema = {
  body: Joi.object({
    vendorId: Joi.string().guid().required(),
    batchIds: Joi.array().items(Joi.string().guid()).max(100).unique().required(),
  }),
};

export { decide as decideSchema, decideWithReason as decideWithReasonSchema, idParams as idSchema };

// ── D-79 vendor portal settlements + invoice queue ──

const MONTH = Joi.string().pattern(/^\d{4}-(0[1-9]|1[0-2])$/);

export const vendorRunsSchema = {
  querystring: Joi.object({
    ...PAGE,
    status: Joi.string().valid('SCHEDULED', 'PROCESSING', 'PAID', 'HELD', 'FAILED'),
    from: DAY,
    to: DAY,
  }),
};
export const vendorPageSchema = { querystring: Joi.object(PAGE) };
export const vendorMonthSchema = { querystring: Joi.object({ month: MONTH.required() }) };
export const documentParams = { params: Joi.object({ id: Joi.string().max(40).pattern(/^(statement-\d{4}-\d{2}|[0-9a-fA-F-]{36})$/).required() }) };

export const uploadInvoiceSchema = {
  body: Joi.object({
    number: Joi.string().trim().min(1).max(40).pattern(/^[A-Za-z0-9/_-]+$/).required().description('Your invoice number (letters, digits, / - _)'),
    invoiceDate: DAY.required(),
    from: DAY.required(),
    to: DAY.required(),
    units: Joi.number().integer().min(-1_000_000).max(10_000_000).required().description('Units invoiced (net of returns)'),
    amountPaise: Joi.number().integer().min(0).max(100_000_000_000).required().description('Invoice total incl. GST, integer paise'),
    receipt: Joi.string().max(4000).required().description('`receipt` of `POST /v1/upload?purpose=vendor_document`'),
  }),
};

export const listInvoicesSchema = {
  querystring: Joi.object({ ...PAGE, status: Joi.string().valid('CHECKING', 'MATCHED', 'MISMATCH', 'RESOLVED'), vendorId: ID }),
};
export const recheckInvoiceSchema = { ...idParams, body: Joi.object({ expectedVersion: EXPECTED_VERSION }) };
export const resolveInvoiceSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: REASON.required(), releaseRuns: Joi.boolean().required() }),
};
