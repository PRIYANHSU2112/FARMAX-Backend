import Joi from 'joi';

import { DATE, ID, PAGE, REASON } from '../../middleware/http.js';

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
