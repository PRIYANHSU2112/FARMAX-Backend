import Joi from 'joi';

import { ID, LIMIT, REASON } from '../../middleware/http.js';
import { INDEX_NAMES } from './indexing.indexes.js';

const TASK_TYPES = ['PRODUCT', 'DISEASE', 'WAREHOUSE', 'STOCK', 'ORDER', 'PRESCRIPTION', 'REINDEX'];

export const reindexSchema = {
  params: Joi.object({
    name: Joi.string()
      .valid(...INDEX_NAMES)
      .required(),
  }),
  body: Joi.object({ reason: REASON.required() }),
};

export const tasksSchema = {
  querystring: Joi.object({
    status: Joi.string().valid('PENDING', 'RUNNING', 'DONE', 'FAILED').default('FAILED'),
    type: Joi.string().valid(...TASK_TYPES),
    cursor: ID,
    limit: LIMIT(100, 20),
  }),
};

export const retrySchema = {
  body: Joi.object({
    ids: Joi.array().items(ID.required()).min(1).max(100).unique(),
    type: Joi.string().valid(...TASK_TYPES),
    reason: REASON.required(),
  }).xor('ids', 'type'),
};

export const retryOneSchema = {
  params: Joi.object({ id: ID.required() }),
  body: Joi.object({ reason: REASON.required() }),
};
