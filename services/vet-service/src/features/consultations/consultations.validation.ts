import { statsQuery } from '@farmx/common/stats';
import Joi from 'joi';

import { CONSULT_MODES } from '../../adapters/modes.js';
import { CODE, DATE, ID, PAGE, REASON, RECEIPT, idParams } from '../../middleware/http.js';
import { FOLLOW_UP } from '../clinical/index.js';
import { CONSULTATION_STATUSES } from './consultations.types.js';

const MODE = Joi.string().valid(...CONSULT_MODES);
const LIST_PAGE = { ...PAGE, cursor: ID.description('nextCursor of the previous page') };

/** Context ids ("Ask a vet about this order", "Book a technical call", "Ask for Review"). */
const CONTEXT = Joi.object({
  orderId: ID,
  consignmentNo: Joi.string().trim().max(40),
  variantId: ID,
  batchNo: Joi.string().trim().max(40),
  rxId: ID,
  repeatPlanId: ID,
});

export const holdSchema = {
  body: Joi.object({
    farmId: ID.required(),
    vetId: ID.allow(null).required().description('null = "Any vet"'),
    mode: MODE.required(),
    flockId: ID,
    slotStart: Joi.string().isoDate().required().description('A `start` from GET /vets/{id}/slots'),
    whatsappReminder: Joi.boolean().default(false),
    context: CONTEXT,
    language: CODE.description('"Any vet" ranking chip'),
    speciality: CODE.description('"Any vet" ranking chip'),
  }),
};

export const prepareSchema = {
  ...idParams,
  body: Joi.object({
    observation: Joi.string().trim().max(2000).allow(null, ''),
    attachments: Joi.array()
      .items(RECEIPT)
      .max(6)
      .unique()
      .description('media-service receipts (purpose vet_clinical); replaces the current set'),
    sharePurchasesAndRx: Joi.boolean().required(),
  }),
};

export const confirmSchema = {
  ...idParams,
  body: Joi.object({ feeQuoteVersion: Joi.number().integer().min(0).required() }),
};

export const instantSchema = {
  body: Joi.object({
    farmId: ID.required(),
    mode: MODE.required(),
    flockId: ID,
    question: Joi.string().trim().max(1000),
    context: CONTEXT,
    shareRxHistory: Joi.boolean().default(false),
    whatsappReminder: Joi.boolean().default(false),
  }),
};

export const idSchema = idParams;

/** D-81: a case file the vet adds (snapshot, photo, PDF). */
export const caseFileSchema = {
  ...idParams,
  body: Joi.object({ receipt: RECEIPT.required() }),
};

export const myListSchema = {
  querystring: Joi.object({
    scope: Joi.string().valid('UPCOMING', 'PAST', 'ALL').default('ALL'),
    farmId: ID,
    ...LIST_PAGE,
  }),
};

export const cancelSchema = {
  ...idParams,
  body: Joi.object({ reason: Joi.string().trim().min(3).max(300) })
    .empty(Joi.valid(null, ''))
    .default({}),
};

export const rescheduleSchema = {
  ...idParams,
  body: Joi.object({ slotStart: Joi.string().isoDate().required() }),
};

export const modeSchema = {
  ...idParams,
  body: Joi.object({ mode: MODE.required() }),
};

export const vetContextSchema = {
  params: Joi.object({ orderId: ID.required() }),
  querystring: Joi.object({
    farmId: ID.required(),
    variantId: ID,
    batchNo: Joi.string().trim().max(40),
  }),
};

export const doctorListSchema = {
  querystring: Joi.object({
    date: DATE.description('IST day of the slot'),
    status: Joi.string().valid(...CONSULTATION_STATUSES),
    ...LIST_PAGE,
  }),
};

export const statsSchema = { querystring: statsQuery() };

export const adminListSchema = {
  querystring: Joi.object({
    status: Joi.string().valid(...CONSULTATION_STATUSES),
    vetId: ID,
    farmId: ID,
    from: DATE,
    to: DATE,
    ...LIST_PAGE,
  }),
};

export const completeSchema = {
  ...idParams,
  body: Joi.object({ followUps: Joi.array().items(FOLLOW_UP).max(5) })
    .empty(Joi.valid(null, ''))
    .default({}),
};

export const reassignSchema = {
  ...idParams,
  body: Joi.object({ vetId: ID.required(), reason: REASON.required() }),
};

export const adminCancelSchema = {
  ...idParams,
  body: Joi.object({ reason: REASON.required() }),
};
