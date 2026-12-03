import Joi from 'joi';

import { statsQuery } from '@farmx/common/stats';

import { LIMIT } from '../../middleware/http.js';
import { SEARCH_TYPES } from './search.rules.js';

export const searchSchema = {
  querystring: Joi.object({
    q: Joi.string().trim().min(1).max(200).required(),
    // `types=products&types=orders` (a single value is accepted too).
    types: Joi.array()
      .items(Joi.string().valid(...SEARCH_TYPES))
      .single()
      .unique()
      .min(1),
    mode: Joi.string().valid('auto', 'exact', 'keyword', 'semantic', 'hybrid').default('auto'),
    limit: LIMIT(50, 20),
    cursor: Joi.string()
      .max(64)
      .pattern(/^[A-Za-z0-9_-]+$/),
  }),
};

export const suggestSchema = {
  querystring: Joi.object({ q: Joi.string().trim().min(2).max(100).required() }),
};

export const analyticsSchema = {
  querystring: statsQuery(),
};
