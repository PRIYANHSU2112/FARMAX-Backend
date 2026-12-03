import Joi from 'joi';

import { ID, PAGE, REASON, RECEIPT } from '../../middleware/http.js';

const LAT = Joi.number().min(-90).max(90);
const LNG = Joi.number().min(-180).max(180);
const AT = Joi.date().iso().raw();

export const stopParams = { params: Joi.object({ shipmentId: ID.required() }) };

export const arriveBody = {
  ...stopParams,
  body: Joi.object({
    lat: LAT.required(),
    lng: LNG.required(),
    accuracyM: Joi.number().integer().min(0).max(100_000),
  }),
};
export const otpBody = {
  ...stopParams,
  body: Joi.object({
    otp: Joi.string()
      .pattern(/^\d{6}$/)
      .required(),
  }),
};
export const overrideRequestBody = {
  ...stopParams,
  body: Joi.object({
    reason: Joi.string().valid('NO_PHONE', 'OTP_LOCKED', 'NO_NETWORK', 'OTHER').required(),
    note: Joi.string().trim().max(500),
  }),
};
export const sealsBody = {
  ...stopParams,
  body: Joi.object({
    packages: Joi.array()
      .items(
        Joi.object({
          packageId: ID.required(),
          result: Joi.string().valid('OK', 'BROKEN', 'MISSING', 'MISMATCH').required(),
        }),
      )
      .min(1)
      .max(200)
      .unique('packageId')
      .required(),
    noDamageLeakShortage: Joi.boolean().required(),
  }),
};
export const photoBody = {
  params: Joi.object({
    shipmentId: ID.required(),
    slot: Joi.string()
      .pattern(/^[a-z][a-z0-9_]{1,19}$/)
      .required(),
  }),
  body: Joi.object({
    receipt: RECEIPT.required(),
    sha256: Joi.string()
      .pattern(/^[0-9a-fA-F]{64}$/)
      .required(),
    lat: LAT,
    lng: LNG,
    capturedAt: AT.required(),
  }),
};
export const linesBody = {
  ...stopParams,
  body: Joi.object({
    lines: Joi.array()
      .items(
        Joi.object({
          lineNo: Joi.number().integer().min(1).required(),
          delivered: Joi.number().integer().min(0).required(),
          short: Joi.number().integer().min(0).required(),
          damaged: Joi.number().integer().min(0).required(),
          refused: Joi.number().integer().min(0).required(),
          reason: Joi.string().trim().max(200).allow(null),
        }),
      )
      .min(1)
      .max(200)
      .unique('lineNo')
      .required(),
    rxConfirmedLineNos: Joi.array()
      .items(Joi.number().integer().min(1))
      .max(200)
      .unique()
      .required(),
  }),
};
export const temperatureBody = {
  ...stopParams,
  body: Joi.object({
    readings: Joi.array()
      .items(
        Joi.object({
          packageId: ID.required(),
          loggerSerial: Joi.string().trim().max(40).required(),
          currentC: Joi.number().min(-60).max(80).required(),
          minC: Joi.number().min(-60).max(80).allow(null).required(),
          maxC: Joi.number().min(-60).max(80).allow(null).required(),
          readAt: AT.required(),
          source: Joi.string().valid('MANUAL', 'BLE', 'NFC').required(),
        }),
      )
      .min(1)
      .max(50)
      .required(),
  }),
};
export const confirmBody = {
  ...stopParams,
  body: Joi.object({
    receiverName: Joi.string().trim().min(2).max(120).required(),
    handoverPoint: Joi.string().trim().max(120),
    signatureReceipt: RECEIPT,
    capturedAt: AT.required(),
  }),
};
export const contactBody = {
  ...stopParams,
  body: Joi.object({
    channel: Joi.string().valid('CALL', 'SMS', 'WHATSAPP', 'DOOR').required(),
    outcome: Joi.string()
      .valid('NO_ANSWER', 'BUSY', 'SWITCHED_OFF', 'WRONG_NUMBER', 'REACHED')
      .required(),
  }),
};
export const failBody = {
  ...stopParams,
  body: Joi.object({
    reasonCode: Joi.string().max(10).required(),
    note: Joi.string().trim().max(500),
    photoReceipts: Joi.array().items(RECEIPT.required()).max(5),
    lat: LAT,
    lng: LNG,
  }),
};

export const visitsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid(
      'STARTED',
      'ARRIVED',
      'VERIFIED',
      'AWAITING_OVERRIDE',
      'CONFIRMING',
      'OVERRIDE_PENDING',
      'SYNC_REJECTED',
      'DELIVERED',
      'FAILING',
      'FAILED',
    ),
    tripId: ID,
    ...PAGE,
    cursor: ID,
  }),
};
export const visitParams = { params: Joi.object({ id: ID.required() }) };
export const overrideDeliverBody = {
  ...stopParams,
  body: Joi.object({ reason: REASON.required() }),
};
export const liveQuery = { querystring: Joi.object({ warehouseId: ID }) };
