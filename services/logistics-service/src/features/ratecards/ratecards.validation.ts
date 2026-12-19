import Joi from 'joi';

import { DATE, ID, PAGE, VERSION } from '../../middleware/http.js';

const PAISE = Joi.number().integer().min(0).max(10_000_000);

export const rateCardsQuery = {
  querystring: Joi.object({
    warehouseId: ID,
    status: Joi.string().valid('ACTIVE', 'RETIRED'),
    on: DATE,
    ...PAGE,
  }),
};
export const rateCardParams = { params: Joi.object({ id: ID.required() }) };
export const createRateCardBody = {
  body: Joi.object({
    name: Joi.string().trim().min(3).max(80).required(),
    warehouseId: ID.allow(null).default(null),
    refrigerated: Joi.boolean().default(false),
    driverType: Joi.string().valid('EMPLOYEE', 'PARTNER', 'THREE_PL').allow(null).default(null),
    basePerTripPaise: PAISE.required(),
    perKmPaise: PAISE.required(),
    perStopPaise: PAISE.required(),
    perFailedStopPaise: PAISE.required(),
    perTransferDropPaise: PAISE.default(0),
    assetLossPaise: PAISE.default(0),
    waitingFreeMin: Joi.number().integer().min(0).max(480).default(20),
    waitingPerHourPaise: PAISE.default(0),
    effectiveFrom: DATE.required(),
    effectiveUntil: DATE,
  }),
};
export const updateRateCardBody = {
  ...rateCardParams,
  body: Joi.object({
    name: Joi.string().trim().min(3).max(80),
    effectiveUntil: DATE,
    status: Joi.string().valid('RETIRED'),
    expectedVersion: VERSION.required(),
  }).or('name', 'effectiveUntil', 'status'),
};
