import Joi from 'joi';

import { ID } from '../../middleware/http.js';
import { NUDGE_ID } from './nudges.types.js';

const nudgeParams = { params: Joi.object({ id: Joi.string().pattern(NUDGE_ID).required() }) };

export const listSchema = { querystring: Joi.object({ farmId: ID.required() }) };

export const dismissSchema = nudgeParams;

export const snoozeSchema = {
  ...nudgeParams,
  body: Joi.object({ until: Joi.date().iso().required() }),
};
