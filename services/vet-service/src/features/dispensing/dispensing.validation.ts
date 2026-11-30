import Joi from 'joi';

import { ID, PAGE, REASON, idParams } from '../../middleware/http.js';

const LIST_PAGE = { ...PAGE, cursor: ID };
/** checkoutRef = the order id: UUIDv5 (Rx checkout / repeat cycle) or UUIDv7. */
const REF = Joi.string().guid();

export const reserveSchema = {
  body: Joi.object({
    checkoutRef: REF.required(),
    farmId: ID.required(),
    userId: ID.required(),
    ttlSeconds: Joi.number()
      .integer()
      .min(60)
      .max(7 * 86_400)
      .required(),
    lines: Joi.array()
      .items(
        Joi.object({
          rxId: ID.required(),
          rxItemId: ID.required(),
          variantId: ID.required(),
          packs: Joi.number().integer().min(1).max(9999).required(),
        }),
      )
      .min(1)
      .max(20)
      .unique('rxItemId')
      .required(),
  }),
};

export const releaseSchema = {
  params: Joi.object({ checkoutRef: REF.required() }),
  body: Joi.object({ reason: Joi.string().max(120).default('RELEASED') })
    .empty(Joi.valid(null, ''))
    .default({}),
};

export const idSchema = idParams;

export const exceptionsSchema = { querystring: Joi.object({ open: Joi.boolean(), ...LIST_PAGE }) };

export const resolveSchema = { ...idParams, body: Joi.object({ resolution: REASON.required() }) };

export const substitutionsSchema = { querystring: Joi.object({ rxId: ID, ...LIST_PAGE }) };
