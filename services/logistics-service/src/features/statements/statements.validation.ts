import Joi from 'joi';

import { DATE, ID, PAGE, RECEIPT, REASON as TEXT } from '../../middleware/http.js';

/** The columns of this feature hold 300 characters. */
const REASON = TEXT.max(300);
/** Bank reference (UTR) from the bank's confirmation. */
const REFERENCE = Joi.string()
  .trim()
  .uppercase()
  .pattern(/^[A-Z0-9/-]{4,40}$/)
  .messages({ 'string.pattern.base': 'letters, digits, / and - (4–40), e.g. the UTR' });

const STATUS = Joi.string().valid(
  'DRAFT',
  'AWAITING_APPROVAL',
  'ON_HOLD',
  'APPROVED',
  'PAYOUT_PROCESSING',
  'PAID',
  'PAYOUT_FAILED',
  'REJECTED',
);

export const statementParams = { params: Joi.object({ id: ID.required() }) };
export const statementsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    driverId: ID,
    status: STATUS,
    from: DATE.required(),
    to: DATE.required(),
    ...PAGE,
  }),
};
export const approveBody = {
  body: Joi.object({
    statementIds: Joi.array().items(ID.required()).min(1).max(100).unique().required(),
  }),
};
export const reasonBody = { ...statementParams, body: Joi.object({ reason: REASON.required() }) };
export const adjustBody = {
  ...statementParams,
  body: Joi.object({
    // ± ₹50,000 per adjustment; never zero.
    amountPaise: Joi.number().integer().min(-5_000_000).max(5_000_000).invalid(0).required(),
    reason: REASON.required(),
  }),
};
export const tdsExemptBody = {
  params: Joi.object({ driverId: ID.required() }),
  body: Joi.object({ tdsExempt: Joi.boolean().required(), reason: REASON.required() }),
};
/** Manual payout recorded by the releaser (bank reference / UTR from the bank's confirmation). */
export const markPaidBody = {
  ...statementParams,
  body: Joi.object({
    reference: REFERENCE.required(),
    method: Joi.string().valid('BANK_TRANSFER', 'UPI').required(),
    paidOn: DATE.required(),
    note: Joi.string().trim().max(300),
  }),
};

export const paymentReturnedBody = {
  ...statementParams,
  body: Joi.object({
    returnedOn: DATE.required(),
    reference: REFERENCE,
    reason: REASON.required(),
    proofReceipt: RECEIPT.required(),
  }),
};
export const paymentReturnsQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('REQUESTED', 'RETURNED', 'REJECTED'),
    ...PAGE,
  }),
};
export const returnApproveBody = {
  ...statementParams,
  body: Joi.object({ note: Joi.string().trim().max(300) }).default({}),
};

export const tdsReportQuery = {
  querystring: Joi.object({
    month: Joi.string()
      .pattern(/^\d{4}-(0[1-9]|1[0-2])$/)
      .required()
      .messages({ 'string.pattern.base': 'must be YYYY-MM' }),
  }),
};
export const chartQuery = {
  querystring: Joi.object({ period: Joi.string().valid('DAY', 'WEEK', 'MONTH').default('DAY') }),
};
export const transactionsQuery = { querystring: Joi.object({ status: STATUS, ...PAGE }) };
