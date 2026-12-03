import Joi from 'joi';

import { ID, PAGE, RECEIPT } from '../../middleware/http.js';

const LAT = Joi.number().min(-90).max(90);
const LNG = Joi.number().min(-180).max(180);

export const startBody = {
  body: Joi.object({
    vehicleId: ID.required(),
    odometerKm: Joi.number().integer().min(0).max(9_999_999).required(),
    odometerPhotoReceipt: RECEIPT,
    answers: Joi.array()
      .items(
        Joi.object({
          key: Joi.string().max(40).required(),
          ok: Joi.boolean().required(),
          value: Joi.number().min(-100).max(100_000).allow(null),
        }),
      )
      .max(60)
      .unique('key')
      .required(),
    // Location is checked in the service (422 LOCATION_REQUIRED, the app shows its popup).
    lat: LAT,
    lng: LNG,
    accuracyM: Joi.number().integer().min(0).max(100_000),
  }).and('lat', 'lng'),
};

export const pingsBody = {
  body: Joi.object({
    points: Joi.array()
      .items(
        Joi.object({
          lat: LAT.required(),
          lng: LNG.required(),
          accuracyM: Joi.number().integer().min(0).max(100_000).allow(null),
          speedKmh: Joi.number().min(0).max(300).allow(null),
          at: Joi.date().iso().raw().required(),
        }),
      )
      .min(1)
      .max(200)
      .required(),
  }),
};

export const shiftsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('OPEN', 'CLOSED', 'AUTO_CLOSED'),
    driverId: ID,
    ...PAGE,
    cursor: ID,
  }),
};
export const shiftIdParams = { params: Joi.object({ id: ID.required() }) };
