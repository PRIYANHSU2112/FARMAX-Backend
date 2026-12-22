import Joi from 'joi';

import { ID, idParams } from '../../middleware/http.js';

export const idSchema = idParams;
export const farmIdSchema = { params: Joi.object({ farmId: ID.required() }) };

export const analyticsSchema = {
  querystring: Joi.object({ days: Joi.number().integer().valid(7, 30, 90).default(7) }),
};

export const quickRepliesSchema = {
  body: Joi.object({
    items: Joi.array()
      .items(
        Joi.object({
          id: Joi.string()
            .pattern(/^[A-Za-z0-9_-]{1,40}$/)
            .required(),
          en: Joi.string().trim().min(1).max(200).required(),
          hi: Joi.string().trim().min(1).max(200).required(),
        }),
      )
      .max(50)
      .required(),
  }),
};
