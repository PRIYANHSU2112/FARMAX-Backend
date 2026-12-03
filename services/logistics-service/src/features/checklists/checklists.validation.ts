import Joi from 'joi';

import { ID, REASON, VERSION } from '../../middleware/http.js';

const item = Joi.object({
  key: Joi.string()
    .pattern(/^[a-z][a-z0-9_]{1,39}$/)
    .required(),
  label: Joi.string().trim().min(3).max(120).required(),
  kind: Joi.string().valid('CHECK', 'NUMBER').required(),
  required: Joi.boolean().required(),
  blocking: Joi.boolean().required(),
  coldOnly: Joi.boolean().required(),
  min: Joi.number().when('kind', { is: 'NUMBER', otherwise: Joi.forbidden() }),
  max: Joi.number().when('kind', { is: 'NUMBER', otherwise: Joi.forbidden() }),
  unit: Joi.string().trim().max(10),
});
const ITEMS = Joi.array().items(item).min(1).max(40).unique('key');

export const templateCreate = {
  body: Joi.object({
    code: Joi.string()
      .pattern(/^[A-Z][A-Z0-9_]{2,39}$/)
      .required(),
    name: Joi.string().trim().min(3).max(120).required(),
    appliesTo: Joi.string().valid('ALL', 'REFRIGERATED').required(),
    items: ITEMS.required(),
  }),
};

export const templatePatch = {
  params: Joi.object({ id: ID.required() }),
  body: Joi.object({
    name: Joi.string().trim().min(3).max(120),
    items: ITEMS,
    status: Joi.string().valid('ACTIVE', 'RETIRED'),
    expectedVersion: VERSION.required(),
    reason: REASON.required(),
  }).or('name', 'items', 'status'),
};

export const templatesQuery = {
  querystring: Joi.object({ status: Joi.string().valid('ACTIVE', 'RETIRED') }),
};
