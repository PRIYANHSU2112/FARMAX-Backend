import Joi from 'joi';

import { ID, PAGE, REASON, idParams } from '../../middleware/http.js';
import { CNR_REASONS, CNR_STATUSES, RETURN_REASONS, RETURN_STATUSES } from './returns.types.js';

const DAY = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .message('use YYYY-MM-DD');
const VERSION = Joi.number().integer().min(0).required();
const LINES = Joi.array()
  .items(
    Joi.object({
      orderLineNo: Joi.number().integer().min(1).required(),
      qty: Joi.number().integer().min(1).max(100_000).required(),
    }),
  )
  .min(1)
  .max(100)
  .unique('orderLineNo')
  .required();
const RANGE = { from: DAY, to: DAY };

export const returnListSchema = {
  querystring: Joi.object({
    status: Joi.string().valid(...RETURN_STATUSES),
    type: Joi.string().valid('CUSTOMER_RETURN', 'RTO'),
    orderId: ID,
    q: Joi.string().trim().max(30),
    ...RANGE,
    ...PAGE,
  }),
};
export const noQuerySchema = { querystring: Joi.object({}) };
export const returnIdSchema = idParams;

export const returnCreateSchema = {
  body: Joi.object({
    orderId: ID.required(),
    shipmentId: ID.required(),
    lines: LINES,
    reasonCode: Joi.string()
      .valid(...RETURN_REASONS)
      .required(),
    remarks: Joi.string().trim().max(500),
  }),
};

export const returnApproveSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: VERSION,
    integrityNote: Joi.string().trim().min(10).max(500),
    note: Joi.string().trim().max(500),
  }),
};

export const returnReasonSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: VERSION, reason: REASON }),
};

export const returnSettleSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: VERSION,
    mode: Joi.string().valid('REFUND', 'CREDIT_ONLY').required(),
    lines: LINES,
    reason: REASON,
    waiveCharge: Joi.boolean().description(
      'D-80: do not take the failed-delivery charge (the reason is recorded)',
    ),
  }),
};

export const returnCloseSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: VERSION,
    reason: Joi.string().trim().min(10).max(500),
  }),
};

export const cnrListSchema = {
  querystring: Joi.object({
    status: Joi.string().valid(...CNR_STATUSES),
    orderId: ID,
    returnId: ID,
    q: Joi.string().trim().max(30),
    ...RANGE,
    ...PAGE,
  }),
};

export const cnrCreateSchema = {
  body: Joi.object({
    orderId: ID.required(),
    shipmentId: ID.required(),
    lines: LINES,
    mode: Joi.string().valid('REFUND', 'CREDIT_ONLY').required(),
    reasonCode: Joi.string()
      .valid(...CNR_REASONS.filter((r) => r !== 'RETURN' && r !== 'RTO'))
      .required(),
    reason: REASON,
  }),
};

export const cnrVersionSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: VERSION }),
};

export const cnrApproveSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: VERSION, note: Joi.string().trim().max(500) }),
};

export const cnrReasonSchema = returnReasonSchema;
