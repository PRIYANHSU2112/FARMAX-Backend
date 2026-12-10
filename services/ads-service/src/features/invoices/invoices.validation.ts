import Joi from 'joi';

import { ID, PAGE, idParams } from '../../middleware/http.js';

/** Issue-time range, ≤ 366 days (GST register; index issuedAt, kind). */
export const listInvoicesSchema = {
  querystring: Joi.object({
    from: Joi.date().iso().required(),
    to: Joi.date().iso().greater(Joi.ref('from')).required(),
    kind: Joi.string().valid('INVOICE', 'CREDIT_NOTE'),
    advertiserId: ID,
    bookingId: ID,
    ...PAGE,
  }).custom((v: { from: Date; to: Date }, helpers) =>
    v.to.getTime() - v.from.getTime() > 366 * 86_400_000
      ? helpers.message({ custom: 'from → to is at most 366 days' })
      : v,
  ),
};

export const invoiceIdSchema = idParams;

/** GST register CSV: issue time in [from, to), ≤ 366 days. */
export const registerCsvSchema = {
  querystring: Joi.object({
    from: Joi.date().iso().required(),
    to: Joi.date().iso().greater(Joi.ref('from')).required(),
  }).custom((v: { from: Date; to: Date }, helpers) =>
    v.to.getTime() - v.from.getTime() > 366 * 86_400_000
      ? helpers.message({ custom: 'from → to is at most 366 days' })
      : v,
  ),
};
