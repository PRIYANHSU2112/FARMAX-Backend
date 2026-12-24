import Joi from 'joi';

import {
  DAY,
  EXPECTED_VERSION,
  ID,
  NOTE,
  PAGE,
  PAISE,
  REASON,
  idParams,
} from '../../middleware/http.js';

const TERM_STATUS = ['DRAFT', 'PENDING_APPROVAL', 'ACTIVE', 'SUPERSEDED', 'REJECTED'] as const;
const PAYABLE_STATUS = [
  'PENDING_PRICING',
  'ACCRUED',
  'ON_HOLD',
  'IN_RUN',
  'SETTLED',
  'CLOSED',
] as const;
const DEDUCTION_STATUS = [
  'DRAFT',
  'PENDING_APPROVAL',
  'APPROVED',
  'APPLIED',
  'REJECTED',
  'CANCELLED',
] as const;
const RUN_STATUS = [
  'DRAFT',
  'PENDING_APPROVAL',
  'PENDING_DUAL',
  'APPROVED',
  'ON_HOLD',
  'PAID',
  'REJECTED',
] as const;
const DEDUCTION_KINDS = ['WRITE_OFF', 'STORAGE', 'RTV_FREIGHT', 'DEBIT_NOTE', 'OTHER'] as const;

/** `receipt` of media-service: signed, so a raw file key from a client is never trusted. */
const RECEIPT = Joi.string().max(4000);

const decide = { ...idParams, body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: NOTE }) };
const decideWithReason = {
  ...idParams,
  body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: REASON.required() }),
};

// ── terms ──

const termFields = {
  basis: Joi.string()
    .valid('RATE', 'COMMISSION')
    .description(
      'RATE = consignment rate × qty · COMMISSION = price − max(commission, min fee × qty)',
    ),
  ratePaise: PAISE.allow(null).description('RATE: paise per unit'),
  commissionBps: Joi.number()
    .integer()
    .min(0)
    .max(10_000)
    .allow(null)
    .description('COMMISSION: basis points of the price (1250 = 12.5 %)'),
  minFeePaise: Joi.number()
    .integer()
    .min(0)
    .max(1_000_000_000)
    .allow(null)
    .description('COMMISSION: minimum fee per unit, paise'),
  gstRateBps: Joi.number()
    .integer()
    .min(0)
    .max(2_800)
    .allow(null)
    .description('Vendor GST on the payable, basis points; null = the SKU rate'),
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
    kind: Joi.string().valid('TRANSFER', 'REVERSAL', 'LOSS', 'KEPT'),
    runId: ID,
    due: Joi.boolean().description('false = goods not delivered yet, no run takes it'),
    ...PAGE,
  }),
};
export const holdPayableSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: EXPECTED_VERSION, reason: REASON.required() }),
};
export const releasePayableSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    reason: REASON.required(),
    unitPricePaise: PAISE.description(
      'Only for a payable never priced (NO_PRICE / NO_RATE): the unit price to pay at',
    ),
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
    sourceNo: Joi.string()
      .trim()
      .max(40)
      .allow(null)
      .description('Document number it comes from (RTV-, debit note …)'),
    warehouseId: ID.allow(null),
  }),
};

// ── runs ──

export const listRunsSchema = {
  querystring: Joi.object({
    vendorId: ID,
    status: Joi.string().valid(...RUN_STATUS),
    from: DAY,
    to: DAY,
    ...PAGE,
  }),
};
export const generateRunsSchema = {
  body: Joi.object({
    day: DAY.description(
      'IST day; default today. Takes payables due by that day’s cut-off (goods delivered).',
    ),
    vendorId: ID.description('One vendor; default every vendor with something due'),
  }),
};
export const approveRunsSchema = {
  body: Joi.object({
    ids: Joi.array().items(ID).min(1).max(50).unique().required().description('Payout run ids'),
    note: NOTE,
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
    proofReceipt: RECEIPT.allow(null).description(
      'Payment advice: `receipt` of `POST /v1/upload?purpose=vendor_document`',
    ),
  }),
};

// ── D-84 returned payments ──

export const listReturnsSchema = {
  querystring: Joi.object({
    status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED'),
    vendorId: ID,
    runId: ID,
    ...PAGE,
  }),
};
export const raiseReturnSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    returnedAt: Joi.date().iso().required().description('When the money was back in the bank'),
    reference: Joi.string().trim().max(40).allow(null).description('Bank reference of the credit'),
    reason: REASON.required(),
    proofReceipt: RECEIPT.required().description(
      'Bank proof: `receipt` of `POST /v1/upload?purpose=vendor_document`',
    ),
  }),
};

// ── D-84 daily bills ──

const BILL_KIND = Joi.string().valid('INVOICE', 'CREDIT_NOTE');
const BILL_STATUS = Joi.string().valid('OPEN', 'WAITING', 'MISMATCH', 'MATCHED', 'ACCEPTED');
const billFilter = { status: BILL_STATUS, kind: BILL_KIND, from: DAY, to: DAY, ...PAGE };
export const listBillsSchema = { querystring: Joi.object({ vendorId: ID, ...billFilter }) };
export const vendorBillsSchema = { querystring: Joi.object(billFilter) };
/** Internal: exactly one of the three. */
export const billOfSchema = {
  querystring: Joi.object({ sourceId: ID, id: ID, titleEventId: ID }).length(1),
};
export const unpaidSinceSchema = {
  querystring: Joi.object({ before: Joi.date().iso().required() }),
};
export const positionsSchema = { querystring: Joi.object({ vendorId: ID, ...PAGE }) };

// ── reversals ──

export const listReversalsSchema = {
  querystring: Joi.object({
    status: Joi.string().valid('PENDING_APPROVAL', 'APPROVED', 'REJECTED'),
    runId: ID,
    ...PAGE,
  }),
};
export const raiseReversalSchema = {
  body: Joi.object({
    runId: ID.required(),
    amountPaise: PAISE.required(),
    reason: REASON.required(),
  }),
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
    proofReceipt: RECEIPT.required().description(
      'Cancelled cheque or bank letter: `receipt` of `POST /v1/upload?purpose=vendor_document`',
    ),
    reason: REASON.required(),
  }),
};
export const listPayeeChangesSchema = {
  querystring: Joi.object({
    status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED'),
    vendorId: ID,
    ...PAGE,
  }),
};
export const approvePayeeChangeSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    note: REASON.required().description(
      'The call: who confirmed the account, on which number FarmX already had',
    ),
  }),
};

// ── internal ──

export const lossTotalsSchema = {
  querystring: Joi.object({ from: Joi.date().iso().required(), to: Joi.date().iso().required() }),
};

/** D-84 dispatch draft: the lots of one shipment. */
export const quoteSchema = {
  body: Joi.object({
    lots: Joi.array()
      .items(
        Joi.object({
          allocationId: Joi.string().guid().required(),
          vendorId: Joi.string().guid().required(),
          variantId: Joi.string().guid().required(),
          qty: Joi.number().integer().min(1).required(),
          unitPricePaise: Joi.number().integer().min(0).allow(null).required(),
          vendorDiscountPaise: Joi.number().integer().min(0).default(0),
          farmxDiscountPaise: Joi.number().integer().min(0).default(0),
          gstRate: Joi.string().max(8).allow(null).required(),
        }),
      )
      .min(1)
      .max(500)
      .unique('allocationId')
      .required(),
  }),
};

export const termsOfSchema = {
  body: Joi.object({
    pairs: Joi.array()
      .items(
        Joi.object({
          vendorId: Joi.string().guid().required(),
          variantId: Joi.string().guid().required(),
        }),
      )
      .max(500)
      .required(),
  }),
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
export const documentParams = {
  params: Joi.object({
    id: Joi.string()
      .max(40)
      .pattern(/^(statement-\d{4}-\d{2}|[0-9a-fA-F-]{36})$/)
      .required(),
  }),
};

const invoiceFields = {
  number: Joi.string()
    .trim()
    .min(1)
    .max(40)
    .pattern(/^[A-Za-z0-9/_-]+$/)
    .required()
    .description('Number on the invoice (letters, digits, / - _)'),
  invoiceDate: DAY.required(),
  units: Joi.number()
    .integer()
    .min(0)
    .max(10_000_000)
    .required()
    .description('Units on the invoice, or on the credit note'),
  amountPaise: Joi.number()
    .integer()
    .min(0)
    .max(100_000_000_000)
    .required()
    .description('Total incl. GST, integer paise'),
  receipt: RECEIPT.required().description('`receipt` of `POST /v1/upload?purpose=vendor_document`'),
};
export const uploadInvoiceSchema = {
  body: Joi.object({
    billIds: Joi.array()
      .items(ID)
      .min(1)
      .max(31)
      .unique()
      .required()
      .description('Daily bills it covers: one kind, one FarmX GSTIN, their day is over'),
    ...invoiceFields,
  }),
};
export const enterInvoiceSchema = { ...idParams, body: Joi.object(invoiceFields) };

export const listInvoicesSchema = {
  querystring: Joi.object({
    ...PAGE,
    status: Joi.string().valid(
      'CHECKING',
      'MATCHED',
      'MISMATCH',
      'RESOLVED',
      'REJECTED',
      'REPLACED',
    ),
    vendorId: ID,
  }),
};
export const resolveInvoiceSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    note: REASON.required().description('The vendor reads it when the invoice is sent back'),
    accept: Joi.boolean()
      .required()
      .description('true = accept the difference and pay the GST; false = send it back'),
  }),
};
