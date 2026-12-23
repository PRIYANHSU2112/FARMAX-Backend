import { isValidGstin } from '@farmx/common/gst';
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '@farmx/database';
import Joi from 'joi';

/** Joi primitives shared by accounting-service routes. */
export const ID = Joi.string().guid({ version: ['uuidv7', 'uuidv4'] });
export const LIMIT = Joi.number().integer().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT);
export const PAGE = { cursor: ID, limit: LIMIT };
export const idParams = { params: Joi.object({ id: ID.required() }) };
/** Optimistic concurrency: the `version` the caller last read. */
export const EXPECTED_VERSION = Joi.number().integer().min(0).required();
/** Why a sensitive change was made (audited). */
export const REASON = Joi.string().trim().min(5).max(500);
/** Integer paise, ₹1,000 crore at most per line. */
export const PAISE = Joi.number().integer().min(1).max(1_000_000_000_000);
/** Custom checks read as a sentence: `"gstin" is not a valid GSTIN`. */
const PLAIN = { 'any.custom': '{{#label}} {{#error.message}}' };
/** A real calendar day (IST) `YYYY-MM-DD`. */
export const DAY = Joi.string()
  .pattern(/^20\d{2}-\d{2}-\d{2}$/)
  .custom((value: string) => {
    const date = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value)
      throw new Error('is not a calendar day');
    return value;
  })
  .messages(PLAIN);
export const PERIOD = Joi.string().pattern(/^20\d{2}-(0[1-9]|1[0-2])$/);
export const GSTIN = Joi.string()
  .trim()
  .uppercase()
  .custom((value: string) => {
    if (!isValidGstin(value)) throw new Error('is not a valid GSTIN');
    return value;
  })
  .messages(PLAIN);
export const SEARCH = Joi.string().trim().min(2).max(60);
