import Joi from 'joi';

import { ID, PAGE, idParams } from '../../middleware/http.js';

/** Tax documents: of a booking, and of money that goes in and out of the wallet with GST (D-84). */
export const INVOICE_KINDS = ['INVOICE', 'CREDIT_NOTE', 'RECEIPT_VOUCHER', 'REFUND_VOUCHER'];

/** Issue-time range, ≤ 366 days (GST register; index issuedAt, kind). */
export const listInvoicesSchema = {
  querystring: Joi.object({
    from: Joi.date().iso().required(),
    to: Joi.date().iso().greater(Joi.ref('from')).required(),
    kind: Joi.string().valid(...INVOICE_KINDS),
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
