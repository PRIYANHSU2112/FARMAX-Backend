import { statsQuery } from '@farmx/common/stats';
import Joi from 'joi';

import { CODE, ID, PAGE, REASON, idParams } from '../../middleware/http.js';

const LIST_PAGE = { ...PAGE, cursor: ID };

export const createSchema = {
  ...idParams,
  body: Joi.object({
    rating: Joi.number().integer().min(1).max(5).required(),
    tags: Joi.array().items(CODE).max(10).unique(),
    comment: Joi.string().trim().max(500),
    public: Joi.boolean(),
  }),
};

export const vetReviewsSchema = { ...idParams, querystring: Joi.object(LIST_PAGE) };

export const mineSchema = { querystring: Joi.object(LIST_PAGE) };

export const statsSchema = { querystring: statsQuery() };

export const adminListSchema = {
  querystring: Joi.object({ vetId: ID, hidden: Joi.boolean(), ...LIST_PAGE }),
};

export const hideSchema = { ...idParams, body: Joi.object({ reason: REASON.required() }) };

export const idSchema = idParams;
