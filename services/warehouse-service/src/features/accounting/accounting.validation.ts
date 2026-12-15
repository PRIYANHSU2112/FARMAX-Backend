import Joi from 'joi';

import { ID, REASON, VERSION } from '../../middleware/http.js';
import { INVOICE_STATUSES } from './accounting.types.js';

const IDEMPOTENCY = Joi.object({ 'idempotency-key': Joi.string().trim().min(8).max(64).required() }).unknown(true);
const PAISE = Joi.number().integer().min(0).max(1_000_000_000_000);
const NOTE = Joi.string().trim().min(3).max(500).allow(null, '');

export const idParams = { params: Joi.object({ id: ID.required() }) };

export const captureSchema = {
  ...idParams,
  headers: IDEMPOTENCY,
  body: Joi.object({
    invoiceNo: Joi.string().trim().min(1).max(40).required(),
    invoiceDate: Joi.date().iso().max('now').raw().required().description('YYYY-MM-DD'),
    taxPaise: PAISE.required().description('Total GST on the invoice, paise'),
    lines: Joi.array()
      .items(
        Joi.object({
          variantId: ID.required(),
          qty: Joi.number().integer().min(0).max(10_000_000).required(),
          ratePaise: PAISE.required().description('Rate excl. GST, paise'),
        }),
      )
      .min(1)
      .max(500)
      .unique('variantId')
      .required(),
    documents: Joi.array().items(Joi.string().trim().min(20).max(4000)).min(1).max(10).required()
      .description('media receipts (purpose wms_document); the invoice copy first'),
  }),
};

export const documentsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid(...INVOICE_STATUSES),
    q: Joi.string().trim().min(2).max(40).description('Invoice, SI, RCV or GRN number, or vendor name'),
    page: Joi.number().integer().min(1).max(50).default(1),
    limit: Joi.number().integer().min(1).max(100).default(20),
  }),
};

export const verifySchema = { ...idParams, body: Joi.object({ expectedVersion: VERSION.required(), note: NOTE }) };
export const approveSchema = verifySchema;
export const rejectSchema = { ...idParams, body: Joi.object({ expectedVersion: VERSION.required(), reason: REASON.required() }) };
