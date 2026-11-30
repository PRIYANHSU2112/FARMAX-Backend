import Joi from 'joi';

import { CONSULT_MODES } from '../../adapters/modes.js';
import { CODE, DATE, ID, PAGE, idParams } from '../../middleware/http.js';

export const homeSchema = { querystring: Joi.object({ farmId: ID.required() }) };

export const listSchema = {
  querystring: Joi.object({
    farmId: ID.required(),
    language: CODE,
    speciality: CODE,
    territory: Joi.alternatives(
      Joi.string().valid('FARM'),
      Joi.string().pattern(/^[A-Z]{2,3}$/),
    ).description('"FARM" = the farm\'s own territory ("West Godavari" chip), or a code (WG)'),
    mode: Joi.string().valid(...CONSULT_MODES),
    q: Joi.string().trim().min(1).max(80),
    ...PAGE,
  }),
};

export const vetIdSchema = idParams;

export const slotsSchema = {
  ...idParams,
  querystring: Joi.object({
    from: DATE,
    days: Joi.number().integer().min(1).max(14).default(7),
    mode: Joi.string().valid(...CONSULT_MODES),
  }),
};
