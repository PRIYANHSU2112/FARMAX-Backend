import Joi from 'joi';

import { DATE, ID, idParams, PAGE } from '../../middleware/http.js';

export const listSchema = { querystring: Joi.object({ farmId: ID.required() }) };

export const doseSchema = {
  ...idParams,
  body: Joi.object({ date: DATE }).empty(Joi.valid(null, '')).default({}),
};

export const shareSchema = {
  body: Joi.object({
    farmId: ID.required(),
    courseIds: Joi.array().items(ID).min(1).max(20).unique().required(),
  }),
};

export const tokenSchema = { params: Joi.object({ token: Joi.string().max(120).required() }) };

export const clearanceSchema = {
  ...idParams,
  body: Joi.object({ note: Joi.string().trim().min(5).max(500).required() }),
};

export const adminListSchema = {
  querystring: Joi.object({
    farmId: ID,
    open: Joi.boolean().description('true: clearance not logged yet · false: logged'),
    ...PAGE,
    cursor: ID,
  }),
};
