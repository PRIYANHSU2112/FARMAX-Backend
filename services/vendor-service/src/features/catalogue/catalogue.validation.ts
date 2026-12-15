import Joi from 'joi';

import { EXPECTED_VERSION, ID, PAGE, REASON } from '../../middleware/http.js';

import { ITEM_STATES, REASON_CODES } from './catalogue.rules.js';

const FIELD_KEY = Joi.string()
  .pattern(/^[a-zA-Z]{2,40}$/)
  .required();

export const V = {
  list: { querystring: Joi.object({ state: Joi.string().valid(...ITEM_STATES), categoryId: ID, q: Joi.string().trim().max(80).allow(''), ...PAGE }) },
  adminItems: { querystring: Joi.object({ vendorId: ID.required(), state: Joi.string().valid(...ITEM_STATES), categoryId: ID, q: Joi.string().trim().max(80).allow(''), ...PAGE }) },
  field: { params: Joi.object({ id: ID.required(), fieldKey: FIELD_KEY }) },
  diff: { params: Joi.object({ id: ID.required(), v: Joi.number().integer().min(1).max(1000).required() }) },
  correction: {
    body: Joi.object({
      fieldKey: FIELD_KEY,
      requested: Joi.string().trim().min(1).max(2000).required(),
      reasonCode: Joi.string()
        .valid(...Object.keys(REASON_CODES))
        .required(),
      note: Joi.string().trim().max(500).allow(null, ''),
      receipt: Joi.string().trim().max(4000).allow(null).description('Evidence: signed receipt from `POST /v1/upload?purpose=vendor_document`'),
    }),
  },
  corrections: { querystring: Joi.object({ status: Joi.string().valid('OPEN', 'APPROVED', 'REJECTED'), vendorId: ID, ...PAGE }) },
  waive: { params: Joi.object({ vendorId: ID.required(), variantId: ID.required() }), body: Joi.object({ reason: REASON.required() }) },
  decide: { body: Joi.object({ expectedVersion: EXPECTED_VERSION, reason: REASON.required() }) },
};
