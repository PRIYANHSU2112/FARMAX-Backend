import Joi from 'joi';

import { DATE, ID, idParams, PAGE } from '../../middleware/http.js';
import { FOLLOW_UP_TYPES, FOLLOW_UP_STATUSES } from './clinical.types.js';

const TEXT = (max: number) => Joi.string().trim().max(max).allow(null, '');

export const FOLLOW_UP = Joi.object({
  type: Joi.string()
    .valid(...FOLLOW_UP_TYPES)
    .required(),
  status: Joi.string().valid('CONDITIONAL', 'CONFIRMED').default('CONDITIONAL'),
  dueDate: DATE,
  condition: Joi.string().trim().max(300),
  note: Joi.string().trim().max(500),
  labTestName: Joi.string().trim().max(120),
});

export const notesSchema = {
  ...idParams,
  body: Joi.object({
    history: TEXT(4000),
    observations: TEXT(4000),
    provisionalDiagnosis: TEXT(300),
    differentials: Joi.array().items(Joi.string().trim().min(2).max(120)).max(10),
    advice: TEXT(4000),
  }).min(1),
};

export const addendumSchema = {
  ...idParams,
  body: Joi.object({ text: Joi.string().trim().min(3).max(2000).required() }),
};

export const followUpSchema = { ...idParams, body: FOLLOW_UP };

export const moveFollowUpSchema = {
  ...idParams,
  body: Joi.object({
    to: Joi.string().valid('CONFIRMED', 'NOT_NEEDED', 'DONE').required(),
    note: Joi.string().trim().max(500),
  }),
};

export const farmIdParams = { params: Joi.object({ farmId: ID.required() }) };

export const followUpListSchema = {
  querystring: Joi.object({
    status: Joi.string().valid(...FOLLOW_UP_STATUSES),
    type: Joi.string().valid(...FOLLOW_UP_TYPES),
    vetId: ID,
    farmId: ID,
    ...PAGE,
    cursor: ID,
  }),
};
