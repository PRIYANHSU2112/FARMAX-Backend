import Joi from 'joi';

import { DATE, ID, PAGE, idParams } from '../../middleware/http.js';
import { RTC_MODES } from './rtc.types.js';

export const ringSchema = {
  ...idParams,
  body: Joi.object({
    mode: Joi.string()
      .valid(...RTC_MODES)
      .required(),
  }),
};

export const sessionSchema = {
  ...idParams,
  body: Joi.object({ sessionId: ID.required() }),
};

export const reportSchema = {
  ...idParams,
  body: Joi.object({
    setupMs: Joi.number().integer().min(0).max(120_000),
    joinFailures: Joi.number().integer().min(0).max(20),
    pstnFallback: Joi.boolean(),
  }).min(1),
};

export const adminListSchema = {
  querystring: Joi.object({
    live: Joi.boolean().default(true),
    ...PAGE,
    cursor: ID,
  }),
};

export const adminStatsSchema = {
  querystring: Joi.object({
    from: DATE,
    to: DATE,
  }),
};
