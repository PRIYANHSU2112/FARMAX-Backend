import Joi from 'joi';

import { ID, PAGE, dayRange, idParams } from '../../middleware/http.js';

const FILTERS = {
  campaignId: ID,
  territoryCode: Joi.string()
    .trim()
    .pattern(/^[A-Z0-9_-]{1,20}$/),
};

export const performanceSchema = { querystring: dayRange(FILTERS) };
export const exportSchema = {
  querystring: dayRange({ ...FILTERS, format: Joi.string().valid('xlsx', 'pdf').default('xlsx') }),
};
export const scheduleSchema = {
  body: Joi.object({
    cadence: Joi.string().valid('WEEKLY', 'MONTHLY').required(),
    format: Joi.string().valid('xlsx', 'pdf').required(),
    ...FILTERS,
  }),
};
export const schedulesPageSchema = { querystring: Joi.object(PAGE) };
export const scheduleIdSchema = idParams;
