import Joi from 'joi';

import { ID } from '../../middleware/http.js';
import { PAGING } from '../../middleware/paging.js';
import { OPS_TABS } from './fulfilment.control.js';

const DATE = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .messages({ 'string.pattern.base': 'must be a date YYYY-MM-DD' });

export const idParams = { params: Joi.object({ id: ID.required() }) };
export const orderParams = { params: Joi.object({ orderId: ID.required() }) };
export const monthEndQuery = { querystring: Joi.object({ warehouseId: ID }) };
export const monthEndRun = { body: Joi.object({ warehouseId: ID.required() }) };
export const summaryQuery = { querystring: Joi.object({ warehouseId: ID, from: DATE, to: DATE }) };
export const assignSchema = {
  ...idParams,
  body: Joi.object({
    assigneeUserId: ID,
    priority: Joi.string().valid('STANDARD', 'PRIORITY'),
    deadlineAt: Joi.date().iso(),
    note: Joi.string().trim().max(500).allow(null, ''),
  }).default({}),
};
export const opsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    tab: Joi.string()
      .valid(...OPS_TABS)
      .default('all'),
    cursor: PAGING.cursor,
    limit: Joi.number().integer().min(1).max(50).default(20),
  }),
};
