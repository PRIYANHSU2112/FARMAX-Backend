import Joi from 'joi';

import { DAY, ID, PAGE } from '../../middleware/http.js';

const MONTH = Joi.string().pattern(/^\d{4}-(0[1-9]|1[0-2])$/).messages({ 'string.pattern.base': 'must be YYYY-MM' });
const FORMAT = Joi.string().valid('XLSX', 'PDF');
const FREQUENCY = Joi.string().valid('DAILY', 'WEEKLY', 'MONTHLY');
const REPORT_KEY = Joi.string().pattern(/^[a-z-]{3,40}$/);
const RECIPIENTS = Joi.array().items(Joi.string().trim().lowercase().email({ tlds: false }).max(254).required()).min(1).max(10).unique();

export const searchSchema = { querystring: Joi.object({ q: Joi.string().trim().min(2).max(60).required() }) };
export const dashboardSchema = { querystring: Joi.object({ from: DAY, to: DAY }) };

export const skusSchema = { querystring: Joi.object({ q: Joi.string().trim().max(60).allow(''), ...PAGE }) };
export const skuParams = { params: Joi.object({ sku: ID.required() }) };
export const suggestionsSchema = { querystring: Joi.object({ status: Joi.string().valid('OPEN', 'ACCEPTED', 'REJECTED', 'EXPIRED'), ...PAGE }) };
export const rejectSchema = { params: Joi.object({ id: ID.required() }), body: Joi.object({ reason: Joi.string().trim().min(3).max(500).required() }) };

export const exportSchema = {
  params: Joi.object({ reportKey: REPORT_KEY.required() }),
  body: Joi.object({ format: FORMAT.required(), from: DAY, to: DAY, month: MONTH }),
};
export const jobParams = { params: Joi.object({ jobId: ID.required() }) };
export const createScheduleSchema = {
  body: Joi.object({ reportKey: REPORT_KEY.required(), frequency: FREQUENCY.required(), format: FORMAT.required(), recipients: RECIPIENTS.required() }),
};
export const updateScheduleSchema = {
  params: Joi.object({ id: ID.required() }),
  body: Joi.object({ reportKey: REPORT_KEY, frequency: FREQUENCY, format: FORMAT, recipients: RECIPIENTS, expectedVersion: Joi.number().integer().min(0) }).min(1),
};
