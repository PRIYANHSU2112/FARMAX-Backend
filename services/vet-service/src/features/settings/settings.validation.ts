import Joi from 'joi';

/** The value is checked against the key's own rule in the service (422 with that rule). */
export const putSettingSchema = {
  params: Joi.object({ key: Joi.string().max(64).required() }),
  body: Joi.object({ value: Joi.alternatives(Joi.number(), Joi.string().max(100)).required() }),
};
