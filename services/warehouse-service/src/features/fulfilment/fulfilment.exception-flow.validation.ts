import Joi from 'joi';

import { ID, REASON, VERSION } from '../../middleware/http.js';
import { EX_TYPES, SEVERITY } from './fulfilment.validation.js';

const DATE = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .messages({ 'string.pattern.base': 'must be a date YYYY-MM-DD' });
const PERMISSION = Joi.string()
  .trim()
  .pattern(/^[a-z_]+\.[a-z_]+$/)
  .max(60);

export const idParams = { params: Joi.object({ id: ID.required() }) };
export const assignSchema = {
  ...idParams,
  body: Joi.object({
    userId: ID.required(),
    note: Joi.string().trim().max(500).allow(null, ''),
    expectedVersion: VERSION.required(),
  }),
};
export const investigateSchema = {
  ...idParams,
  body: Joi.object({
    rootCauseCode: Joi.string()
      .trim()
      .pattern(/^[A-Z][A-Z0-9_]{1,39}$/)
      .required()
      .messages({ 'string.pattern.base': 'must be an UPPER_CASE code, e.g. HANDLING_DAMAGE' }),
    correctiveAction: Joi.string().trim().min(5).max(1000).required(),
    inventoryImpactQty: Joi.number().integer().min(0).max(1_000_000).allow(null),
    costImpactPaise: Joi.number().integer().min(0).max(1e13).allow(null),
    evidenceKeys: Joi.array().items(Joi.string().trim().max(300)).max(6),
    expectedVersion: VERSION.required(),
  }),
};
export const approveSchema = {
  ...idParams,
  body: Joi.object({
    note: Joi.string().trim().max(500).allow(null, ''),
    expectedVersion: VERSION.required(),
  }),
};
export const reasonSchema = {
  ...idParams,
  body: Joi.object({ reason: REASON.required(), expectedVersion: VERSION.required() }),
};
export const historyQuery = {
  ...idParams,
  querystring: Joi.object({
    cursor: Joi.string().max(60),
    limit: Joi.number().integer().min(1).max(100).default(50),
  }),
};
export const ruleSchema = {
  params: Joi.object({
    type: Joi.string()
      .valid(...EX_TYPES)
      .required(),
    severity: SEVERITY.required(),
  }),
  body: Joi.object({
    ownerPermission: PERMISSION.required(),
    slaMinutes: Joi.number()
      .integer()
      .min(15)
      .max(43_200)
      .required()
      .description('Working minutes (W2.09 calendar)'),
    escalationPermission: PERMISSION.required(),
    active: Joi.boolean().default(true),
    expectedVersion: VERSION.description('Omit to create the rule; required to change it'),
  }),
};
export const analysisQuery = {
  querystring: Joi.object({ from: DATE.required(), to: DATE.required(), warehouseId: ID }),
};
