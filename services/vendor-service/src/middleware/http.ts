import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '@farmx/database';
import Joi from 'joi';

/** Joi primitives shared by vendor-service routes. */
export const ID = Joi.string().guid({ version: ['uuidv7', 'uuidv4'] });
export const PAGE = {
  cursor: Joi.string().guid({ version: ['uuidv7', 'uuidv4'] }),
  limit: Joi.number().integer().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
};
export const idParams = { params: Joi.object({ id: ID.required() }) };
/** Optimistic concurrency: the `version` the caller last read. */
export const EXPECTED_VERSION = Joi.number().integer().min(0).required();
/** Why a sensitive change was made (audited). */
export const REASON = Joi.string().trim().min(5).max(500);
export const NOTE = Joi.string().trim().max(500).allow(null, '');
/** Integer paise (₹1 crore max per row). */
export const PAISE = Joi.number().integer().min(1).max(1_000_000_000);
/** A real calendar day (IST) `YYYY-MM-DD`. */
export const DAY = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .custom((value: string) => {
    if (new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) throw new Error('is not a calendar day');
    return value;
  });
