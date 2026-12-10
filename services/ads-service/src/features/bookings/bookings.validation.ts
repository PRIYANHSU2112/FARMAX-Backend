import Joi from 'joi';

import { PRICED_CODES, PLACEMENT_CODES } from '../placements/index.js';
import { DAY, EXPECTED_VERSION, ID, PAGE, VERIFY_BODY, idParams } from '../../middleware/http.js';
import {
  AGE_BANDS,
  BOOKING_STATUSES,
  DESTINATIONS,
  OBJECTIVES,
  PRODUCTION_TYPES,
} from './bookings.types.js';

/** Places are a union (territory, mandal `TTT:Name`, pin); age and production type narrow. */
export const AUDIENCE = Joi.object({
  territoryCodes: Joi.array()
    .items(Joi.string().pattern(/^[A-Z]{3}$/))
    .max(50)
    .unique()
    .default([]),
  mandalKeys: Joi.array()
    .items(Joi.string().pattern(/^[A-Z]{3}:.{1,80}$/))
    .max(500)
    .unique()
    .default([]),
  pinCodes: Joi.array()
    .items(Joi.string().pattern(/^\d{6}$/))
    .max(500)
    .unique()
    .default([]),
  ageBands: Joi.array()
    .items(Joi.string().valid(...AGE_BANDS))
    .unique()
    .default([]),
  productionTypes: Joi.array()
    .items(Joi.string().valid(...PRODUCTION_TYPES))
    .unique()
    .default([]),
  includeB2c: Joi.boolean().default(false),
}).custom((v: { territoryCodes: string[]; mandalKeys: string[]; pinCodes: string[] }, helpers) =>
  v.territoryCodes.length + v.mandalKeys.length + v.pinCodes.length > 0
    ? v
    : helpers.message({ custom: 'choose at least one territory, mandal or pin code' }),
);

export const createBookingSchema = {
  body: Joi.object({
    campaignId: ID,
    campaignName: Joi.string().trim().min(2).max(80),
    objective: Joi.string()
      .valid(...OBJECTIVES)
      .required(),
    productId: ID,
    variantId: ID,
    brandId: ID,
    categoryId: ID,
  }).xor('campaignId', 'campaignName'),
};

export const updateBookingSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    productId: ID,
    variantId: ID,
    brandId: ID,
    categoryId: ID.allow(null),
    audience: AUDIENCE,
    placementCode: Joi.string().valid(...PRICED_CODES),
    days: Joi.array().items(DAY).min(1).max(90).unique(),
    destination: Joi.string().valid(...DESTINATIONS),
    creativeId: ID.allow(null).description(
      'A creative of yours (READY with this placement size to hold)',
    ),
  }).or(
    'productId',
    'variantId',
    'brandId',
    'categoryId',
    'audience',
    'placementCode',
    'days',
    'destination',
    'creativeId',
  ),
};

export const resubmitSchema = {
  ...idParams,
  body: Joi.object({
    creativeId: ID.description('Another creative of yours; default: the fixed one already on it'),
  }),
};

export const listBookingsSchema = {
  querystring: Joi.object({
    status: Joi.string().valid(...BOOKING_STATUSES),
    campaignId: ID,
    placementCode: Joi.string().valid(...PLACEMENT_CODES),
    ...PAGE,
  }),
};

export const adminListBookingsSchema = {
  querystring: listBookingsSchema.querystring.keys({ advertiserId: ID }),
};

export const calendarSchema = {
  params: Joi.object({
    code: Joi.string()
      .valid(...PRICED_CODES)
      .required(),
  }),
  querystring: Joi.object({
    month: Joi.string()
      .pattern(/^\d{4}-(0[1-9]|1[0-2])$/)
      .required(),
    bookingId: ID.required(),
  }),
};

export const quoteSchema = {
  body: Joi.object({
    bookingId: ID.required(),
    placementCode: Joi.string().valid(...PRICED_CODES),
    days: Joi.array().items(DAY).min(1).max(90).unique(),
  }),
};

export const paySchema = {
  ...idParams,
  body: Joi.object({ method: Joi.string().valid('WALLET', 'RAZORPAY').required() }),
};

export const verifySchema = { ...idParams, body: VERIFY_BODY };

export const pageSchema = { querystring: Joi.object(PAGE) };

export const bookingIdSchema = idParams;

/** A new full set of days (change) or the free days of a make-good. */
export const daysSchema = {
  ...idParams,
  body: Joi.object({ days: Joi.array().items(DAY).min(1).max(90).unique().required() }),
};

/** Staff pause / resume: why (shown on the timeline and to the vendor). */
export const servingControlSchema = {
  ...idParams,
  body: Joi.object({ reason: Joi.string().trim().min(3).max(500).required() }),
};
