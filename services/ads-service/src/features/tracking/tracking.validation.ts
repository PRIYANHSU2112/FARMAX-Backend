import Joi from 'joi';

import { ID } from '../../middleware/http.js';

export const eventsSchema = {
  body: Joi.object({
    events: Joi.array()
      .items(
        Joi.object({
          eventId: ID.required().description('Made on the phone (uuid); a resend is ignored'),
          serveToken: Joi.string().max(2000).required(),
          type: Joi.string().valid('IMPRESSION', 'CLICK', 'ADD_TO_CART').required(),
          at: Joi.date().iso().required().description('When it happened on the phone'),
        }),
      )
      .min(1)
      .max(50)
      .required(),
  }),
};
