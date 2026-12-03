import Joi from 'joi';

import { ID, PAGE, RECEIPT } from '../../middleware/http.js';

export const driverIdParams = { params: Joi.object({ driverId: ID.required() }) };
export const vehicleIdParams = { params: Joi.object({ vehicleId: ID.required() }) };

export const driversQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    eligible: Joi.boolean(),
    app: Joi.boolean().description('true = drivers with a driver-app login'),
    ...PAGE,
    cursor: ID,
  }),
};

export const vehiclesQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    eligible: Joi.boolean(),
    refrigerated: Joi.boolean(),
    ...PAGE,
    cursor: ID,
  }),
};

export const consentBody = {
  body: Joi.object({
    type: Joi.string().valid('LOCATION_TRACKING').required(),
    version: Joi.number().integer().min(1).required(),
  }),
};

export const mePatch = { body: Joi.object({ photoReceipt: RECEIPT.required() }) };
