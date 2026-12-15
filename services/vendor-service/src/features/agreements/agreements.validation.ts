import Joi from 'joi';

import { DAY, EXPECTED_VERSION, ID, PAGE, REASON, idParams } from '../../middleware/http.js';

import { KINDS } from './agreements.rules.js';

const STATUSES = ['DRAFT', 'SENT', 'ACCEPTED', 'ACTIVE', 'DECLINED', 'EXPIRED', 'WITHDRAWN', 'TERMINATED', 'SUPERSEDED'];

const clause = Joi.object({
  heading: Joi.string().trim().min(2).max(160).required(),
  text: Joi.string().trim().min(2).max(8000).required(),
  risk: Joi.boolean().default(false),
});
const rate = Joi.object({
  item: Joi.string().trim().min(2).max(160).required(),
  rate: Joi.string()
    .trim()
    .pattern(/^\d{1,10}(\.\d{1,2})?$/)
    .required()
    .messages({ 'string.pattern.base': 'must be rupees with up to 2 decimals' }),
  unit: Joi.string().trim().min(1).max(30).required(),
  effectiveFrom: DAY.required(),
  effectiveTo: DAY.allow(null),
  variantId: ID.allow(null).description('D-79 P6: the SKU (product variant) this rate is for; only such rates can be quoted'),
});

const content = {
  vendorId: ID.required(),
  kind: Joi.string()
    .valid(...KINDS)
    .required(),
  title: Joi.string().trim().min(3).max(160).required(),
  termStart: DAY.required(),
  termEnd: DAY.required(),
  renewalDate: DAY.allow(null),
  clauses: Joi.array().items(clause).min(1).max(60).required(),
  rates: Joi.array().items(rate).max(200).default([]),
  supersedesId: ID.allow(null),
  reason: REASON.required(),
};

export const listSchema = {
  querystring: Joi.object({
    vendorId: ID,
    status: Joi.string().valid(...STATUSES),
    kind: Joi.string().valid(...KINDS),
    ...PAGE,
  }),
};
export const createSchema = { body: Joi.object(content) };
export const updateSchema = { ...idParams, body: Joi.object({ ...content, expectedVersion: EXPECTED_VERSION }) };
export const decideSchema = { ...idParams, body: Joi.object({ expectedVersion: EXPECTED_VERSION, reason: REASON.required() }) };

export const initiateSchema = { ...idParams, body: Joi.object({ riskClausesAcknowledged: Joi.boolean().valid(true).required() }) };
export const completeSchema = {
  ...idParams,
  body: Joi.object({
    txnId: Joi.string().guid().required(),
    otp: Joi.string()
      .pattern(/^\d{6}$/)
      .required(),
  }),
};
export const declineSchema = { ...idParams, body: Joi.object({ reason: REASON.required() }) };
