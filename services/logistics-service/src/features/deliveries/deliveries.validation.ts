import Joi from 'joi';

import { ID } from '../../middleware/http.js';

export const deliveriesQuery = {
  querystring: Joi.object({
    status: Joi.string()
      .valid('ALL', 'IN_DELIVERY', 'COMPLETED', 'PENDING', 'CANCELLED')
      .default('ALL'),
    q: Joi.string().trim().min(2).max(60),
    cursor: Joi.string().max(200),
    limit: Joi.number().integer().min(1).max(100).default(20),
  }),
};
export const deliveryParams = { params: Joi.object({ shipmentId: ID.required() }) };
export const scanParams = {
  params: Joi.object({ code: Joi.string().trim().min(3).max(120).required() }),
};
