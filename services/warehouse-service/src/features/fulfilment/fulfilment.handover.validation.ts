import Joi from 'joi';

import { EWAY_NO, EWAY_NO_TEXT, ID, REASON } from '../../middleware/http.js';

const ISO = Joi.string().isoDate();
const RECEIPT = Joi.string().trim().min(20).max(4000);

export const idParams = { params: Joi.object({ id: ID.required() }) };
export const docParams = { params: Joi.object({ id: ID.required(), docId: ID.required() }) };

/** W11.05: e-way bill (12 or 14 digits + validity) or LR copy, with an optional photo / PDF receipt. */
export const addDocument = {
  ...idParams,
  body: Joi.object({
    docType: Joi.string().valid('EWAY_BILL', 'LR_COPY').required(),
    // Base types with .when (not Joi.when): the admin form keeps a text / date input.
    refNo: Joi.string()
      .trim()
      .max(40)
      .when('docType', {
        is: 'EWAY_BILL',
        then: Joi.string().pattern(EWAY_NO).message(EWAY_NO_TEXT),
        otherwise: Joi.string().pattern(/^[A-Za-z0-9/-]{3,40}$/),
      })
      .required(),
    validUntil: ISO.when('docType', {
      is: 'EWAY_BILL',
      then: Joi.required(),
      otherwise: Joi.allow(null),
    }),
    receipt: RECEIPT.allow(null).description(
      'Upload first: `POST /v1/upload?purpose=wms_document`.',
    ),
    note: Joi.string().trim().max(300).allow(null, ''),
  }),
};

/** D-84: the same checks again in order-service, which owns the invoice. */
export const enterIrn = {
  ...idParams,
  body: Joi.object({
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
    ackDate: ISO.required().description('Acknowledgement date and time'),
    signedQr: Joi.string()
      .trim()
      .min(100)
      .max(4000)
      .required()
      .description('The text of the signed QR code (scan it, or copy it from the portal file)'),
  }),
};

export const cancelDocument = { ...docParams, body: Joi.object({ reason: REASON.required() }) };

export const notify = {
  ...idParams,
  body: Joi.object({
    template: Joi.string().valid('shipment.dispatched', 'shipment.slot_confirmed').required(),
    channel: Joi.string().valid('SMS', 'PUSH').default('SMS'),
  }),
};

export const trackParams = {
  params: Joi.object({ token: Joi.string().trim().min(10).max(64).required() }),
};
