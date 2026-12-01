import Joi from 'joi';

import { idParams } from '../../middleware/http.js';
import { FARM_PRODUCTION_TYPES, OPTION_KINDS } from './options.types.js';

const LABEL = Joi.string().trim().min(1).max(80);
const SORT = Joi.number().integer().min(0).max(999);
const META = Joi.object({
  productionTypes: Joi.array()
    .items(Joi.string().valid(...FARM_PRODUCTION_TYPES))
    .unique()
    .max(FARM_PRODUCTION_TYPES.length),
});

export const listOptionsSchema = {
  querystring: Joi.object({ kind: Joi.string().valid(...OPTION_KINDS) }),
};

export const createOptionSchema = {
  body: Joi.object({
    kind: Joi.string()
      .valid(...OPTION_KINDS)
      .required(),
    code: Joi.string()
      .trim()
      .uppercase()
      .pattern(/^[A-Z][A-Z0-9_]{1,39}$/)
      .required(),
    label: LABEL.required(),
    sortOrder: SORT,
    meta: META,
  }),
};

export const updateOptionSchema = {
  ...idParams,
  body: Joi.object({ label: LABEL, sortOrder: SORT, active: Joi.boolean(), meta: META }).min(1),
};
