import { statsQuery } from '@farmx/common/stats';
import Joi from 'joi';

import { ID, PAGE, REASON } from '../../middleware/http.js';

export const marginQuery = {
  querystring: statsQuery({
    groupBy: Joi.string().valid('month', 'warehouse', 'vehicle', 'pin', 'tier').default('month'),
  }),
};
export const suggestionsQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('OPEN', 'APPLIED', 'DISMISSED'),
    month: Joi.string()
      .pattern(/^\d{4}-(0[1-9]|1[0-2])$/)
      .description('YYYY-MM'),
    ...PAGE,
  }),
};
const idParam = { params: Joi.object({ id: ID.required() }) };
export const applySuggestionBody = {
  ...idParam,
  body: Joi.object({
    reason: REASON.required(),
    basePaise: Joi.number()
      .integer()
      .min(0)
      .max(100_000_000)
      .description('Your own base price instead of the suggested one'),
  }),
};
export const dismissSuggestionBody = {
  ...idParam,
  body: Joi.object({ reason: REASON.required() }),
};
