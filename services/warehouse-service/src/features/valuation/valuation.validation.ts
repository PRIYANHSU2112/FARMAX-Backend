import Joi from 'joi';

import { ID, VERSION } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';

const PERIOD = Joi.string()
  .pattern(/^\d{4}-(0[1-9]|1[0-2])$/)
  .messages({ 'string.pattern.base': 'must be a month YYYY-MM' });

export const periodParams = { params: Joi.object({ period: PERIOD.required() }) };
export const summaryQuery = { ...periodParams, querystring: Joi.object({ warehouseId: ID }) };
export const snapshotsQuery = {
  querystring: Joi.object({ period: PERIOD.required(), warehouseId: ID, q: Joi.string().trim().min(2).max(60), missing: Joi.boolean(), ...PAGING }),
};
export const runSchema = { body: Joi.object({ period: PERIOD.required(), method: Joi.string().valid('WAC', 'FIFO').default('WAC') }) };
export const reviewSchema = { ...periodParams, body: Joi.object({ expectedVersion: VERSION.required(), note: Joi.string().trim().max(500).allow(null, '') }) };
export const lockSchema = { ...periodParams, body: Joi.object({ expectedVersion: VERSION.required() }) };
export const chargesParams = { params: Joi.object({ id: ID.required() }) };
export const chargeSchema = {
  ...chargesParams,
  body: Joi.object({
    kind: Joi.string().valid('FREIGHT', 'HANDLING', 'INSURANCE', 'OTHER').required(),
    amountPaise: Joi.number().integer().min(1).max(100_000_000_00).required(),
    note: Joi.string().trim().max(300).allow(null, ''),
  }),
};
