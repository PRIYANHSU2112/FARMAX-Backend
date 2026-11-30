import Joi from 'joi';

import { CONSULT_MODES } from '../../adapters/modes.js';
import { DATE, ID, idParams } from '../../middleware/http.js';

/** "HH:MM" (00:00–23:59) or "24:00" (end of day). */
const HHMM = Joi.string()
  .pattern(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/)
  .messages({ 'string.pattern.base': 'must be a time HH:MM' });

const RULES = Joi.array()
  .items(
    Joi.object({
      weekday: Joi.number().integer().min(1).max(7).required(),
      start: HHMM.required(),
      end: HHMM.required(),
      slotMinutes: Joi.number().integer().valid(10, 15, 20, 30, 45, 60, 90, 120).required(),
      modes: Joi.array()
        .items(Joi.string().valid(...CONSULT_MODES))
        .min(1)
        .unique()
        .required(),
      validFrom: DATE.allow(null),
      validTo: DATE.allow(null),
    }),
  )
  .max(50)
  .required();

const TIME_OFF = Joi.object({
  startsAt: Joi.string().isoDate().required(),
  endsAt: Joi.string().isoDate().required(),
  reason: Joi.string().trim().max(200),
});

export const vetAvailabilitySchema = idParams;
export const replaceRulesSchema = { ...idParams, body: Joi.object({ rules: RULES }) };
export const myReplaceRulesSchema = { body: Joi.object({ rules: RULES }) };
export const addTimeOffSchema = { ...idParams, body: TIME_OFF };
export const myAddTimeOffSchema = { body: TIME_OFF };
export const deleteTimeOffSchema = {
  params: Joi.object({ id: ID.required(), timeOffId: ID.required() }),
};
export const myDeleteTimeOffSchema = idParams;
export const listHolidaysSchema = { querystring: Joi.object({ from: DATE }) };
export const createHolidaySchema = {
  body: Joi.object({
    date: DATE.required(),
    name: Joi.string().trim().min(1).max(120).required(),
    nodeId: ID.allow(null),
  }),
};
export const holidayIdSchema = idParams;
