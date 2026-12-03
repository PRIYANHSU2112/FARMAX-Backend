import Joi from 'joi';

import { ID, PAGE, REASON, RECEIPT, VERSION } from '../../middleware/http.js';

export const tripParams = { params: Joi.object({ tripId: ID.required() }) };
export const scanBody = {
  ...tripParams,
  body: Joi.object({ code: Joi.string().trim().min(3).max(60).required() }),
};
export const unscanParams = {
  params: Joi.object({ tripId: ID.required(), packageId: ID.required() }),
};
export const conditionBody = {
  ...tripParams,
  body: Joi.object({
    checks: Joi.array()
      .items(Joi.object({ key: Joi.string().max(40).required(), ok: Joi.boolean().required() }))
      .min(1)
      .max(20)
      .unique('key')
      .required(),
  }),
};
export const issueBody = {
  ...tripParams,
  body: Joi.object({
    type: Joi.string().valid('DAMAGE', 'MISSING', 'SEAL_BROKEN', 'LEAK', 'OTHER').required(),
    packageIds: Joi.array().items(ID.required()).min(1).max(100).unique().required(),
    note: Joi.string().trim().max(500),
    photoReceipts: Joi.array().items(RECEIPT.required()).max(5),
  }),
};
export const readingBody = {
  ...tripParams,
  body: Joi.object({
    packageId: ID.required(),
    loggerSerial: Joi.string().trim().max(40).required(),
    currentC: Joi.number().min(-60).max(80).required(),
    minC: Joi.number().min(-60).max(80).allow(null),
    maxC: Joi.number().min(-60).max(80).allow(null),
    loggerStarted: Joi.boolean().required(),
    batteryPct: Joi.number().integer().min(0).max(100).allow(null),
    readAt: Joi.date().iso().raw().required(),
    source: Joi.string().valid('MANUAL', 'BLE', 'NFC').required(),
    photoReceipt: RECEIPT,
  }),
};
export const submitBody = {
  ...tripParams,
  body: Joi.object({
    mileageStartKm: Joi.number().integer().min(0).max(9_999_999).required(),
    lat: Joi.number().min(-90).max(90).required(),
    lng: Joi.number().min(-180).max(180).required(),
  }),
};

/** D-67 Phase 7: the same steps at a node drop (`stopRef` = destination warehouse id). */
const dropParams = Joi.object({ tripId: ID.required(), stopRef: ID.required() });
export const drop = {
  view: { params: dropParams },
  scan: { ...scanBody, params: dropParams },
  unscan: { params: dropParams.keys({ packageId: ID.required() }) },
  condition: { ...conditionBody, params: dropParams },
  issue: { ...issueBody, params: dropParams },
  reading: { ...readingBody, params: dropParams },
  submit: {
    params: dropParams,
    body: Joi.object({
      lat: Joi.number().min(-90).max(90).required(),
      lng: Joi.number().min(-180).max(180).required(),
    }),
  },
};

export const custodyQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('DRAFT', 'SUBMITTED', 'ACCEPTED', 'CANCELLED').default('SUBMITTED'),
    ...PAGE,
    cursor: ID,
  }),
};
export const custodyParams = { params: Joi.object({ id: ID.required() }) };
export const confirmBody = {
  ...custodyParams,
  body: Joi.object({ expectedVersion: VERSION.required() }),
};
export const rejectBody = {
  ...custodyParams,
  body: Joi.object({ reason: REASON.required(), expectedVersion: VERSION.required() }),
};
export const resolveIssueBody = {
  params: Joi.object({ id: ID.required(), issueId: ID.required() }),
  body: Joi.object({
    action: Joi.string().valid('ACCEPT_AS_IS', 'REMOVE_PACKAGES', 'REPACKED').required(),
    note: REASON.required(),
  }),
};
