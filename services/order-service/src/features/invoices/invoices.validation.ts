import { feedQuery } from '@farmx/common/feeds';
import { statsQuery } from '@farmx/common/stats';
import Joi from 'joi';

import { ID, PAGE } from '../../middleware/http.js';

const DAY = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .messages({ 'string.pattern.base': 'must be a date YYYY-MM-DD (IST)' });

const DOC_TYPE = Joi.string().valid('TAX_INVOICE', 'BILL_OF_SUPPLY', 'CREDIT_NOTE');
const DOC_STATUS = Joi.string().valid('ISSUED', 'PARTIALLY_CREDITED', 'CREDITED');
const PDF_STATUS = Joi.string().valid('PENDING', 'RENDERING', 'READY', 'FAILED');

export const orderParams = { params: Joi.object({ id: ID.required() }) };
export const orderDocParams = { params: Joi.object({ id: ID.required(), docId: ID.required() }) };
export const docParams = { params: Joi.object({ id: ID.required() }) };

export const searchSchema = {
  querystring: Joi.object({
    q: Joi.string().trim().min(3).max(20).description('Exact document no. or order no.'),
    orderId: ID,
    userId: ID,
    farmId: ID,
    docType: DOC_TYPE,
    status: DOC_STATUS,
    pdfStatus: PDF_STATUS,
    b2b: Joi.boolean().description('true: buyer has a GSTIN · false: unregistered'),
    from: DAY,
    to: DAY,
    ...PAGE,
  }),
};

export const accountingFeedSchema = { querystring: feedQuery };
export const accountingOneSchema = {
  querystring: Joi.object({ no: Joi.string().trim().max(16).required() }),
};

export const retrySchema = {
  ...docParams,
  body: Joi.object({ reason: Joi.string().trim().min(5).max(300).required() }),
};

/** D-77 W20.02 e-invoices. */
export const einvoiceListSchema = {
  querystring: Joi.object({
    status: Joi.string().valid('DRAFT', 'PENDING', 'GENERATED', 'FAILED', 'CANCELLED'),
    q: Joi.string().trim().min(3).max(20).description('Exact document no. or buyer GSTIN'),
    ...PAGE,
  }),
};
export const einvoiceVersionSchema = {
  ...docParams,
  body: Joi.object({ expectedVersion: Joi.number().integer().min(0).required() }),
};
/** D-84: the IRN of a document that staff uploaded on the government portal themselves. */
export const irnBody = Joi.object({
  irn: Joi.string()
    .trim()
    .lowercase()
    .pattern(/^[0-9a-f]{64}$/)
    .required()
    .messages({ 'string.pattern.base': 'The IRN has 64 characters: 0-9 and a-f' })
    .description('64 characters, as printed on the e-invoice'),
  ackNo: Joi.string()
    .trim()
    .pattern(/^\d{10,20}$/)
    .required()
    .messages({ 'string.pattern.base': 'The acknowledgement number has only digits' }),
  ackDate: Joi.date().iso().required().description('Acknowledgement date and time'),
  signedQr: Joi.string()
    .trim()
    .min(100)
    .max(4000)
    .required()
    .description('The text of the signed QR code (scan it, or copy it from the portal file)'),
});
export const einvoiceEnterSchema = {
  ...docParams,
  body: irnBody.keys({ expectedVersion: Joi.number().integer().min(0).required() }),
};
export const einvoiceCancelSchema = {
  ...docParams,
  body: Joi.object({
    expectedVersion: Joi.number().integer().min(0).required(),
    reason: Joi.string().trim().min(5).max(300).required(),
  }),
};

export const exportSchema = {
  querystring: Joi.object({ from: DAY.required(), to: DAY.required() }),
};

export const statsSchema = { querystring: statsQuery() };

/** D-74 internal lookup (exact number, e.g. FX/2627/0000123). */
export const lookupSchema = {
  querystring: Joi.object({
    no: Joi.string()
      .trim()
      .uppercase()
      .max(16)
      .pattern(/^[A-Z0-9/-]+$/)
      .required(),
  }),
};
