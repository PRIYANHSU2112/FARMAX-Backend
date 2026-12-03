import Joi from 'joi';

import { DATE, ID, PAGE, REASON, RECEIPT, VERSION } from '../../middleware/http.js';
import { DOC_TYPES } from '../settings/index.js';

const submit = {
  docType: Joi.string()
    .valid(...DOC_TYPES)
    .required(),
  number: Joi.string().trim().max(30).description('Document number (not for AADHAAR)'),
  aadhaarLast4: Joi.string()
    .pattern(/^\d{4}$/)
    .description('AADHAAR only: the last 4 digits (the full number is never accepted)'),
  validUntil: DATE.description('Valid until (YYYY-MM-DD); required for documents that expire'),
  receipt: RECEIPT.required().description(
    'Receipt of `POST /v1/upload?purpose=driver_document` (JPEG / PNG / WebP / PDF ≤ 10 MB)',
  ),
};

export const driverSubmitBody = { body: Joi.object(submit) };
export const staffSubmitBody = { body: Joi.object({ ...submit, ownerId: ID.required() }) };

export const documentIdParams = { params: Joi.object({ id: ID.required() }) };

export const documentsQuery = {
  querystring: Joi.object({
    status: Joi.string().valid('UNDER_REVIEW', 'VERIFIED', 'REJECTED', 'EXPIRED', 'SUPERSEDED'),
    docType: Joi.string().valid(...DOC_TYPES),
    ownerType: Joi.string().valid('DRIVER', 'VEHICLE'),
    ownerId: ID,
    warehouseId: ID,
    ...PAGE,
    cursor: ID,
  }),
};

export const approveBody = {
  ...documentIdParams,
  body: Joi.object({ expectedVersion: VERSION.required() }),
};
export const rejectBody = {
  ...documentIdParams,
  body: Joi.object({ reason: REASON.required(), expectedVersion: VERSION.required() }),
};
