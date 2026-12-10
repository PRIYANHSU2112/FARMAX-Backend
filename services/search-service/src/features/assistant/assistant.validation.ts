import Joi from 'joi';

import { ID, LIMIT } from '../../middleware/http.js';

export const sendSchema = {
  body: Joi.object({
    conversationId: ID,
    clientMessageId: Joi.string().guid().required(),
    text: Joi.string().trim().min(1).max(500).required(),
  }),
};

export const conversationsSchema = {
  querystring: Joi.object({
    cursor: Joi.string()
      .max(200)
      .pattern(/^[A-Za-z0-9_-]+$/),
    limit: LIMIT(50, 20),
  }),
};

export const messagesSchema = {
  params: Joi.object({ id: ID.required() }),
  querystring: Joi.object({
    cursor: Joi.number().integer().min(2),
    limit: LIMIT(50, 20),
  }),
};

export const conversationIdSchema = {
  params: Joi.object({ id: ID.required() }),
};
