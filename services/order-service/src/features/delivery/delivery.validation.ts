import Joi from 'joi';

export const checkQuery = {
  querystring: Joi.object({
    pin: Joi.string()
      .pattern(/^[1-9]\d{5}$/)
      .required(),
    variantId: Joi.string().guid({ version: ['uuidv7', 'uuidv4'] }),
  }),
};
