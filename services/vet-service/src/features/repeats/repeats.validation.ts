import Joi from 'joi';

import { ID, idParams } from '../../middleware/http.js';

const cycleParams = {
  params: Joi.object({
    id: ID.required(),
    cycleNo: Joi.number().integer().min(1).max(52).required(),
  }),
};

export const idSchema = idParams;

export const cycleSchema = cycleParams;

export const addressSchema = { ...cycleParams, body: Joi.object({ addressId: ID.required() }) };

export const paySchema = {
  ...cycleParams,
  body: Joi.object({ addressId: ID }).empty(Joi.valid(null, '')).default({}),
};
