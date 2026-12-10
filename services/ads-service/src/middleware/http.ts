import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '@farmx/database';
import Joi from 'joi';

/** Joi primitives shared by every ads-service feature. */
export const ID = Joi.string().guid({ version: ['uuidv7', 'uuidv4'] });
export const PAGE = {
  cursor: ID,
  limit: Joi.number().integer().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
};
export const idParams = { params: Joi.object({ id: ID.required() }) };
/** Optimistic concurrency on a PATCH or decision: the `version` the caller last read. */
export const EXPECTED_VERSION = Joi.number().integer().min(0).required();
/** Why a sensitive change was made (audited). */
export const REASON = Joi.string().trim().min(3).max(500);
/** A real calendar day (IST) `YYYY-MM-DD`. */
export const DAY = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .custom((value: string) => {
    if (new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value)
      throw new Error('is not a calendar day');
    return value;
  });
/** Rupees as a decimal string, at most 2 decimals ("18370", "18370.50"). */
export const AMOUNT = Joi.string().pattern(/^\d{1,9}(\.\d{1,2})?$/);
/** Razorpay checkout answer (payment-service verifies the signature). */
export const VERIFY_BODY = Joi.object({
  providerOrderId: Joi.string().trim().max(64).required(),
  providerPaymentId: Joi.string().trim().max(64).required(),
  signature: Joi.string()
    .trim()
    .pattern(/^[a-f0-9]{64}$/)
    .required(),
});
/** IST day range `from`..`to` (inclusive), at most 366 days: stats and reports on growing tables. */
export const dayRange = (extra: Joi.PartialSchemaMap = {}) =>
  Joi.object({ from: DAY.required(), to: DAY.required(), ...extra }).custom(
    (v: { from: string; to: string }, helpers) => {
      const days = (Date.parse(v.to) - Date.parse(v.from)) / 86_400_000;
      if (days < 0) return helpers.message({ custom: 'to must not be before from' });
      if (days > 365) return helpers.message({ custom: 'from → to is at most 366 days' });
      return v;
    },
  );
