import Joi from 'joi';

import { ID, RECEIPT, idParams } from '../../middleware/http.js';
import { CLIENT_MESSAGE_ID } from './chat.socket.js';
import { MESSAGES_PAGE } from './chat.types.js';

const SEQ = Joi.number().integer().min(0);

export const startSchema = {
  body: Joi.object({ farmId: ID.required(), vetId: ID.required() }),
};

export const idSchema = idParams;

export const historySchema = {
  ...idParams,
  querystring: Joi.object({
    afterSeq: SEQ.description('Catch-up: messages with seq > afterSeq (ascending)'),
    beforeSeq: SEQ.description('Scroll back: messages with seq < beforeSeq'),
    limit: Joi.number().integer().min(1).max(MESSAGES_PAGE).default(50),
  }),
};

export const sendSchema = {
  ...idParams,
  body: Joi.object({
    clientMessageId: CLIENT_MESSAGE_ID.required().description(
      'Client-generated id (8–64 chars); a retry with the same id is replayed, never duplicated',
    ),
    body: Joi.string().trim().max(4000).allow(''),
    attachments: Joi.array()
      .items(RECEIPT)
      .max(5)
      .unique()
      .description('media-service receipts (purpose vet_clinical)'),
  }),
};

export const receiptSchema = {
  ...idParams,
  body: Joi.object({
    type: Joi.string().valid('DELIVERED', 'READ').required(),
    seq: SEQ.required(),
  }),
};

/** D-81 `GET /vet/me/sync`, `GET /vet/doctor/sync`. */
export const syncAllSchema = {
  querystring: Joi.object({ since: Joi.date().iso() }),
};

export const syncSchema = {
  querystring: Joi.object({
    cursor: Joi.string().max(200),
    limit: Joi.number().integer().min(1).max(100).default(50),
  }),
};
