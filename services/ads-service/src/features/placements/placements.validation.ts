import Joi from 'joi';

import { DAY, EXPECTED_VERSION, PAGE, REASON, idParams } from '../../middleware/http.js';
import {
  FILL_TAGS,
  PLACEMENT_CODES,
  PRICED_CODES,
  type RateCardConfig,
} from './placements.types.js';

/** A multiplier with at most 2 decimals (the fare engine works in hundredths); never rounded. */
const MULTIPLIER = Joi.number().min(0.1).max(5).precision(2).strict();
const HHMM = Joi.string().pattern(/^([01]\d|2[0-3]):[0-5]\d$/);
const MINUTES = Joi.number().integer().min(1).max(10_080);

const price = Joi.object({
  baseFareRupees: Joi.number().integer().min(1).max(100_000).required(),
  capacity: Joi.number().integer().min(1).max(50).required(),
});

/** Every rate-card rule, checked before a card is stored (propose and edit). */
export const rateCardConfigSchema = Joi.object<RateCardConfig>({
  placements: Joi.object(Object.fromEntries(PRICED_CODES.map((code) => [code, price.required()])))
    .required()
    .description('P1–P6: base fare per slot-day for 100 farms (₹, before GST) and seats per day'),
  fillBuckets: Joi.array()
    .items(
      Joi.object({
        tag: Joi.string()
          .valid(...FILL_TAGS)
          .required(),
        upToPercent: Joi.number().integer().min(1).max(100).required(),
        multiplier: MULTIPLIER.required(),
      }),
    )
    .length(FILL_TAGS.length)
    .required()
    .custom((buckets: RateCardConfig['fillBuckets']) => {
      buckets.forEach((bucket, i) => {
        if (bucket.tag !== FILL_TAGS[i])
          throw new Error(`must list ${FILL_TAGS.join(', ')} in order`);
        const previous = buckets[i - 1];
        if (previous !== undefined && bucket.upToPercent <= previous.upToPercent)
          throw new Error('upToPercent must rise');
      });
      if (buckets.at(-1)?.upToPercent !== 100) throw new Error('the last bucket must end at 100');
      return buckets;
    }),
  seasons: Joi.object({
    LEAN: MULTIPLIER.required(),
    NORMAL: MULTIPLIER.required(),
    PEAK: MULTIPLIER.required(),
  }).required(),
  seasonCalendar: Joi.array()
    .items(
      Joi.object({
        from: DAY.required(),
        to: DAY.required(),
        season: Joi.string().valid('LEAN', 'PEAK').required(),
      }),
    )
    .max(100)
    .required()
    .custom((ranges: RateCardConfig['seasonCalendar']) => {
      const sorted = [...ranges].sort((a, b) => (a.from < b.from ? -1 : 1));
      sorted.forEach((range, i) => {
        if (range.to < range.from) throw new Error(`${range.from}: "to" is before "from"`);
        const next = sorted[i + 1];
        if (next !== undefined && next.from <= range.to)
          throw new Error(`${range.from}..${range.to} overlaps ${next.from}..${next.to}`);
      });
      return ranges;
    }),
  leadTime: Joi.object({
    earlyDays: Joi.number().integer().min(2).max(365).required(),
    earlyMultiplier: MULTIPLIER.required(),
    lateDays: Joi.number().integer().min(1).max(364).less(Joi.ref('earlyDays')).required(),
    lateMultiplier: MULTIPLIER.required(),
  }).required(),
  lastMinute: Joi.object({
    hours: Joi.number().integer().min(1).max(168).required(),
    multiplier: MULTIPLIER.required(),
  }).required(),
  clamp: Joi.object({
    min: MULTIPLIER.max(1).required(),
    max: MULTIPLIER.min(1).required(),
  }).required(),
  blackoutDays: Joi.array().items(DAY).unique().max(366).required(),
  // 25 is the privacy floor (no audience or report under 25 farms); a card may only raise it.
  minAudienceFarms: Joi.number().integer().min(25).max(10_000).required(),
  frequencyCap: Joi.number().integer().min(1).max(20).required(),
  holdMinutes: Joi.number().integer().min(5).max(60).required(),
  topUpBonus: Joi.object({
    minRupees: Joi.number().integer().min(0).max(10_000_000).required(),
    percent: Joi.number().min(0).max(50).precision(2).strict().required(),
  }).required(),
  gstOnTopUp: Joi.boolean()
    .strict()
    .default(false)
    .description(
      'GST at the wallet top-up, with a receipt voucher; a booking paid from that money is not taxed again. Only on the word of the CA',
    ),
  launchPartnerPercent: Joi.number().min(0).max(90).precision(2).strict().required(),
  workingHours: Joi.object({
    timezone: Joi.string().valid('Asia/Kolkata').required(),
    weekdays: Joi.array().items(Joi.number().integer().min(1).max(7)).unique().min(1).required(),
    start: HHMM.required(),
    end: HHMM.required(),
  })
    .required()
    .custom((hours: RateCardConfig['workingHours']) => {
      if (hours.end <= hours.start) throw new Error('"end" must be after "start"');
      return hours;
    }),
  holidays: Joi.array().items(DAY).unique().max(100).required(),
  reviewSlaMinutes: Joi.object({
    authorization: MINUTES.required(),
    validation: MINUTES.required(),
    clinical: MINUTES.required(),
  }).required(),
});

const CODE = Joi.string().valid(...PLACEMENT_CODES);

export const updatePlacementSchema = {
  params: Joi.object({ code: CODE.required() }),
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    reason: REASON.required(),
    name: Joi.string().trim().min(3).max(60),
    description: Joi.string().trim().min(3).max(300),
    status: Joi.string()
      .valid('ACTIVE', 'PAUSED')
      .description('PAUSED: not bookable; running bookings pause (cause PLACEMENT)'),
    statusReason: Joi.string()
      .trim()
      .max(300)
      .allow(null)
      .description('Note shown with the status; left out on a pause = the reason'),
  }).or('name', 'description', 'status', 'statusReason'),
};

export const listRateCardsSchema = {
  querystring: Joi.object({
    status: Joi.string().valid('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'WITHDRAWN'),
    ...PAGE,
  }),
};

export const getRateCardSchema = idParams;

export const proposeRateCardSchema = {
  body: Joi.object({
    effectiveFrom: DAY.required().description('First IST day it prices; today or later'),
    config: rateCardConfigSchema.required(),
    note: Joi.string().trim().min(3).max(500).required(),
  }),
};

export const updateRateCardSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    effectiveFrom: DAY,
    config: rateCardConfigSchema,
    note: Joi.string().trim().min(3).max(500),
  }).or('effectiveFrom', 'config', 'note'),
};

export const approveRateCardSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: EXPECTED_VERSION, reason: REASON }),
};

export const rejectRateCardSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: EXPECTED_VERSION, reason: REASON.required() }),
};

export const withdrawRateCardSchema = approveRateCardSchema;
