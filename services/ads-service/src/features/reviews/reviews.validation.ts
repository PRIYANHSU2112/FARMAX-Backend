import Joi from 'joi';

import { EXPECTED_VERSION, PAGE, idParams } from '../../middleware/http.js';
import { REJECT_CODES } from '../creatives/index.js';

export const queueSchema = {
  querystring: Joi.object({
    gate: Joi.string().valid('AUTHORIZATION', 'VALIDATION', 'CLINICAL').required(),
    ...PAGE,
  }),
};

export const reviewIdSchema = idParams;

/** One body for all seven decisions (codes / note rules per decision are checked in the service). */
export const decisionSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    note: Joi.string().trim().min(3).max(500).description('Required to reject, return or escalate'),
    codes: Joi.array()
      .items(Joi.string().valid(...Object.keys(REJECT_CODES)))
      .max(6)
      .unique()
      .description('Return: CV codes; reject: AU or CV codes'),
    suggestedText: Joi.string()
      .trim()
      .max(500)
      .description('Return: label-safe wording offered to the vendor'),
  }),
};
