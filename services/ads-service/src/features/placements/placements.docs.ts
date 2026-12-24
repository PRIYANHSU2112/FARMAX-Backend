import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_ADMIN, IDEMPOTENCY_HEADER, ok, page } from '../../docs/shared.js';

export const ADMIN_ADS_SETUP_TAG = 'Admin Ads Setup';

const placementSchema = Joi.object({
  code: Joi.string().example('P1_HOME_HERO'),
  name: Joi.string(),
  description: Joi.string(),
  scope: Joi.string()
    .valid('MANDAL', 'CATEGORY')
    .description('Seats per mandal, or per mandal and category (P2, P3)'),
  surfaces: Joi.array().items(Joi.string()),
  formats: Joi.array().items(Joi.string()),
  status: Joi.string().valid('ACTIVE', 'PAUSED', 'LATER'),
  statusReason: Joi.string().allow(null),
  sortOrder: Joi.number().integer(),
  baseFare: Joi.string()
    .allow(null)
    .description('₹ per slot-day for 100 farms, before GST, from the rate card in force'),
  capacityPerDay: Joi.number().integer().allow(null).description('Seats per mandal per day'),
  version: Joi.number().integer(),
  updatedBy: Joi.string().guid().allow(null),
  updatedAt: Joi.date().iso(),
}).meta({ className: 'AdPlacement' });

const rateCardSchema = Joi.object({
  id: Joi.string().guid(),
  revision: Joi.number().integer(),
  status: Joi.string().valid('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'WITHDRAWN'),
  inForce: Joi.boolean().description(
    'Prices quotes today (latest APPROVED, effectiveFrom ≤ today)',
  ),
  effectiveFrom: Joi.string().example('2026-11-01'),
  config: Joi.object().description('Fares, capacity, seat tags, seasons, limits, working hours'),
  note: Joi.string(),
  proposedBy: Joi.string().guid(),
  updatedBy: Joi.string().guid(),
  decidedBy: Joi.string().guid().allow(null),
  decidedAt: Joi.date().iso().allow(null),
  decisionReason: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.date().iso(),
  updatedAt: Joi.date().iso(),
}).meta({ className: 'AdRateCard' });

const placementExample = {
  code: 'P1_HOME_HERO',
  name: 'Home hero',
  description: 'Carousel at the top of the app and website home page.',
  scope: 'MANDAL',
  surfaces: ['APP', 'WEB'],
  formats: ['STATIC', 'MOTION'],
  status: 'ACTIVE',
  statusReason: null,
  sortOrder: 1,
  baseFare: '600.00',
  capacityPerDay: 5,
  version: 0,
  updatedBy: null,
  updatedAt: '2026-12-07T05:30:00.000Z',
};

export const CONFIG_EXAMPLE = {
  placements: {
    P1_HOME_HERO: { baseFareRupees: 600, capacity: 5 },
    P2_CATEGORY_BANNER: { baseFareRupees: 350, capacity: 1 },
    P3_SPONSORED_PRODUCT: { baseFareRupees: 250, capacity: 2 },
    P4_FEED_CARD: { baseFareRupees: 300, capacity: 4 },
    P5_INTERSTITIAL: { baseFareRupees: 900, capacity: 1 },
    P6_CLEARANCE: { baseFareRupees: 200, capacity: 3 },
  },
  fillBuckets: [
    { tag: 'SAVER', upToPercent: 40, multiplier: 0.85 },
    { tag: 'STANDARD', upToPercent: 70, multiplier: 1 },
    { tag: 'FLEX', upToPercent: 90, multiplier: 1.25 },
    { tag: 'LAST_SLOTS', upToPercent: 100, multiplier: 1.5 },
  ],
  seasons: { LEAN: 0.85, NORMAL: 1, PEAK: 1.25 },
  seasonCalendar: [{ from: '2026-12-21', to: '2026-12-27', season: 'PEAK' }],
  leadTime: { earlyDays: 21, earlyMultiplier: 0.95, lateDays: 7, lateMultiplier: 1.1 },
  lastMinute: { hours: 48, multiplier: 0.7 },
  clamp: { min: 0.6, max: 2 },
  blackoutDays: [],
  minAudienceFarms: 25,
  frequencyCap: 3,
  holdMinutes: 15,
  topUpBonus: { minRupees: 100000, percent: 5 },
  gstOnTopUp: false,
  launchPartnerPercent: 25,
  workingHours: {
    timezone: 'Asia/Kolkata',
    weekdays: [1, 2, 3, 4, 5, 6],
    start: '09:30',
    end: '18:30',
  },
  holidays: ['2026-12-25'],
  reviewSlaMinutes: { authorization: 240, validation: 540, clinical: 540 },
};

const cardExample = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d6a01',
  revision: 2,
  status: 'PENDING_APPROVAL',
  inForce: false,
  effectiveFrom: '2026-12-15',
  config: CONFIG_EXAMPLE,
  note: 'Christmas week is peak; P1 base up to 600',
  proposedBy: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e31',
  updatedBy: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e31',
  decidedBy: null,
  decidedAt: null,
  decisionReason: null,
  version: 0,
  createdAt: '2026-12-07T05:30:00.000Z',
  updatedAt: '2026-12-07T05:30:00.000Z',
};

const VERSION_409 = {
  summary: 'Changed by someone else',
  message: 'Changed by someone else; reload and try again',
  details: { reason: 'VERSION_CONFLICT', currentVersion: 1 },
};
const NOT_PENDING_409 = {
  summary: 'Already decided',
  message: 'This rate card is already APPROVED',
  details: { reason: 'NOT_PENDING', status: 'APPROVED' },
};
const PAST_409 = {
  summary: 'Start day passed',
  message: 'effectiveFrom must be today or later (India time)',
  details: { reason: 'EFFECTIVE_FROM_PAST' },
};

const decided = (status: string, extra: object = {}) =>
  ok({ ...cardExample, status, version: 1, decidedAt: '2026-12-07T09:00:00.000Z', ...extra });

export const PLACEMENT_DOCS = {
  list: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'List the ad placements',
    description:
      'The seven placements P1–P7 in display order, with the base fare and seats per day of the rate card in force. P7 (WhatsApp / push) is a later release.',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Placements',
      data: Joi.array().items(placementSchema),
      example: ok([placementExample]),
    },
  },
  update: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'Rename, describe, pause or resume a placement',
    description:
      'PAUSED = not bookable (running bookings pause with cause PLACEMENT once serving is on). Prices and seats change only through a rate card. 409 `PLACEMENT_LATER` for P7, `VERSION_CONFLICT`. Audited.',
    auth: AUTH_ADMIN,
    permission: 'ads.configure',
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      expectedVersion: 0,
      status: 'PAUSED',
      statusReason: 'Home page redesign this week',
      reason: 'Marketing asked to hold the hero carousel',
    },
    success: {
      status: 200,
      description: 'Updated',
      data: placementSchema,
      example: ok({ ...placementExample, status: 'PAUSED', version: 1 }),
    },
    errors: [404, 409, 422],
    errorExamples: {
      409: [
        {
          summary: 'Later release',
          message: 'This placement belongs to a later release',
          details: { reason: 'PLACEMENT_LATER' },
        },
        VERSION_409,
      ],
    },
  },
} satisfies Record<string, RouteDocs>;

export const RATE_CARD_DOCS = {
  list: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'List rate cards',
    description: 'Newest first; `inForce` marks the card that prices quotes today.',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Rate cards',
      data: Joi.array().items(rateCardSchema),
      paginated: true,
      example: page([cardExample]),
    },
  },
  get: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'Get one rate card',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Rate card',
      data: rateCardSchema,
      example: ok(cardExample),
    },
    errors: [404],
  },
  propose: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'Propose a new rate card',
    description:
      'Starts PENDING_APPROVAL; it prices nothing until a Super Admin who did not propose or edit it approves it. Never changes existing bookings (they keep their fares). Every rule is checked (4 seat tags in order ending at 100 %, multipliers with ≤ 2 decimals, no overlapping season ranges, minimum audience ≥ 25 …). 409 `EFFECTIVE_FROM_PAST`. Audited with the whole price list.',
    auth: AUTH_ADMIN,
    permission: 'ads.configure',
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      effectiveFrom: '2026-12-15',
      config: CONFIG_EXAMPLE,
      note: 'Christmas week is peak; P1 base up to 600',
    },
    success: {
      status: 201,
      description: 'Proposed',
      data: rateCardSchema,
      example: ok(cardExample),
    },
    errors: [409, 422],
    errorExamples: { 409: PAST_409 },
  },
  update: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'Edit a pending rate card',
    description:
      'Only while PENDING_APPROVAL. The editor may not approve it either. 409 `NOT_PENDING`, `VERSION_CONFLICT`, `EFFECTIVE_FROM_PAST`. Audited.',
    auth: AUTH_ADMIN,
    permission: 'ads.configure',
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { expectedVersion: 0, effectiveFrom: '2026-12-16' },
    success: {
      status: 200,
      description: 'Updated',
      data: rateCardSchema,
      example: ok({ ...cardExample, effectiveFrom: '2026-12-16', version: 1 }),
    },
    errors: [404, 409, 422],
    errorExamples: { 409: [NOT_PENDING_409, VERSION_409, PAST_409] },
  },
  approve: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'Approve a rate card (Super Admin)',
    description:
      'Prices every quote from `effectiveFrom` (IST) until a later approved card takes over. 403 `SAME_PERSON` when the caller proposed or last edited it. 409 `NOT_PENDING`, `VERSION_CONFLICT`, `EFFECTIVE_FROM_PAST`. Audited.',
    auth: AUTH_ADMIN,
    permission: 'ads.rates_approve',
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { expectedVersion: 0, reason: 'Checked against the anchor vendor plan' },
    success: {
      status: 200,
      description: 'Approved',
      data: rateCardSchema,
      example: decided('APPROVED', { decidedBy: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e99' }),
    },
    errors: [404, 409, 422],
    errorExamples: { 409: [NOT_PENDING_409, VERSION_409, PAST_409] },
  },
  reject: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'Reject a rate card (Super Admin)',
    description:
      'Reason required. 403 `SAME_PERSON`; 409 `NOT_PENDING`, `VERSION_CONFLICT`. Audited.',
    auth: AUTH_ADMIN,
    permission: 'ads.rates_approve',
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { expectedVersion: 0, reason: 'P5 base too high for launch' },
    success: {
      status: 200,
      description: 'Rejected',
      data: rateCardSchema,
      example: decided('REJECTED', { decisionReason: 'P5 base too high for launch' }),
    },
    errors: [404, 409, 422],
    errorExamples: { 409: [NOT_PENDING_409, VERSION_409] },
  },
  withdraw: {
    tag: ADMIN_ADS_SETUP_TAG,
    summary: 'Withdraw a pending rate card',
    description:
      'Ad Ops takes a card back before a decision. 409 `NOT_PENDING`, `VERSION_CONFLICT`. Audited.',
    auth: AUTH_ADMIN,
    permission: 'ads.configure',
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { expectedVersion: 0, reason: 'Wrong P2 capacity; will re-propose' },
    success: {
      status: 200,
      description: 'Withdrawn',
      data: rateCardSchema,
      example: decided('WITHDRAWN'),
    },
    errors: [404, 409, 422],
    errorExamples: { 409: [NOT_PENDING_409, VERSION_409] },
  },
} satisfies Record<string, RouteDocs>;
