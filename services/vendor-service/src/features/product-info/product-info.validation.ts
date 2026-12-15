import Joi from 'joi';

import { EXPECTED_VERSION, ID, PAGE, REASON } from '../../middleware/http.js';

import { COLUMNS } from './product-info.rules.js';

const KEYS = COLUMNS.map((c) => c.key);
/** base64 of at most 2 MB + JSON envelope. */
export const UPLOAD_BODY_LIMIT = 3_000_000;

export const decide = Joi.object({ expectedVersion: EXPECTED_VERSION, reason: REASON.required() });
export const V = {
  template: { querystring: Joi.object({ file: Joi.string().valid('template', 'listing-guide').default('template') }) },
  upload: {
    body: Joi.object({
      fileName: Joi.string()
        .trim()
        .max(200)
        .pattern(/\.(csv|xlsx)$/i)
        .required()
        .messages({ 'string.pattern.base': 'must end with .csv or .xlsx' }),
      content: Joi.string().base64().max(UPLOAD_BODY_LIMIT).required(),
    }),
  },
  list: { querystring: Joi.object(PAGE) },
  fix: {
    params: Joi.object({ id: ID.required(), rowId: ID.required() }),
    body: Joi.object({ values: Joi.object().pattern(Joi.string().valid(...KEYS), Joi.string().allow('').max(2000)).min(1).required() }),
  },
  adminList: { querystring: Joi.object({ vendorId: ID, status: Joi.string().valid('VALIDATING', 'DONE', 'FAILED'), pending: Joi.boolean(), ...PAGE }) },
  rowParams: { params: Joi.object({ rowId: ID.required() }) },
};

