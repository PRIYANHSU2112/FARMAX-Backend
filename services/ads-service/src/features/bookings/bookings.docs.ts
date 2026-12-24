import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  ADMIN_ADS_BOOKINGS_TAG,
  ADVERTISER_HEADER,
  AUTH_ADMIN,
  AUTH_VENDOR,
  IDEMPOTENCY_HEADER,
  MONEY_IDEMPOTENCY_HEADER,
  MONEY,
  VENDOR_ADS_TAG,
  ok,
  page,
} from '../../docs/shared.js';
import { checkoutExample, checkoutSchema } from '../payments/index.js';

const moneySchema = Joi.object({
  subtotal: MONEY,
  launchDiscount: MONEY,
  bonusUsed: MONEY.description('Wallet bonus: a discount before GST'),
  taxable: MONEY,
  cgst: MONEY,
  sgst: MONEY,
  igst: MONEY,
  total: MONEY.description('Paid in cash (wallet or card), GST included'),
  totalPaise: Joi.number().integer(),
  refunded: MONEY,
  bonusRefunded: MONEY,
}).meta({ className: 'AdBookingMoney' });

const money = {
  subtotal: '15568.00',
  launchDiscount: '0.00',
  bonusUsed: '0.00',
  taxable: '15568.00',
  cgst: '1401.00',
  sgst: '1401.00',
  igst: '0.00',
  total: '18370.00',
  totalPaise: 1_837_000,
  refunded: '0.00',
  bonusRefunded: '0.00',
};

export const bookingSchema = Joi.object({
  id: Joi.string().guid(),
  bookingNo: Joi.string().example('AD-26-0318'),
  advertiserId: Joi.string().guid(),
  campaignId: Joi.string().guid(),
  objective: Joi.string(),
  productId: Joi.string().guid().allow(null),
  variantId: Joi.string().guid().allow(null),
  categoryId: Joi.string().guid().allow(null),
  brandId: Joi.string().guid().allow(null),
  audience: Joi.object({
    territoryCodes: Joi.array().items(Joi.string()),
    mandalKeys: Joi.array().items(Joi.string()),
    pinCodes: Joi.array().items(Joi.string()),
    ageBands: Joi.array().items(Joi.string()),
    productionTypes: Joi.array().items(Joi.string()),
    includeB2c: Joi.boolean(),
    farms: Joi.number().integer().allow(null),
    seatMandals: Joi.array().items(Joi.string()),
  }),
  placementCode: Joi.string().allow(null),
  days: Joi.array().items(Joi.string()),
  startDate: Joi.string().allow(null),
  endDate: Joi.string().allow(null),
  creativeId: Joi.string().guid().allow(null),
  creativeVersion: Joi.number()
    .integer()
    .allow(null)
    .description('Creative version sent to review (frozen while in review)'),
  needsClinical: Joi.boolean().description('Rx product or disease claim: Clinical Lead step'),
  destination: Joi.string().allow(null),
  status: Joi.string(),
  statusReason: Joi.string().allow(null),
  holdExpiresAt: Joi.date().iso().allow(null),
  review: Joi.object({
    gateEnteredAt: Joi.date().iso().allow(null),
    slaDueAt: Joi.date().iso().allow(null).description('Working-time SLA end of the current gate'),
    slaBreachedAt: Joi.date().iso().allow(null),
    authorizedBy: Joi.string().guid().allow(null),
    authorizedAt: Joi.date().iso().allow(null),
    validatedBy: Joi.string().guid().allow(null),
    validatedAt: Joi.date().iso().allow(null),
    clinicalBy: Joi.string().guid().allow(null),
    clinicalAt: Joi.date().iso().allow(null),
    returnCodes: Joi.array().items(Joi.string()).description('Codes of the last return'),
    returnCount: Joi.number().integer(),
  }),
  serving: Joi.object({
    pauseCauses: Joi.array()
      .items(Joi.string())
      .description(
        'Why it is stopped: STOCK_OUT · PRODUCT · RECALL · LICENCE · CREATIVE · PLACEMENT · AUDIENCE · ADMIN',
      ),
    pausedFrom: Joi.string()
      .allow(null)
      .description('Status it returns to when every cause clears'),
    conditions: Joi.object()
      .unknown()
      .description('The eight serving conditions (true = met) and when they were checked'),
    liveAt: Joi.date().iso().allow(null),
    completedAt: Joi.date().iso().allow(null),
    cancelledAt: Joi.date().iso().allow(null),
    dateChangeUsed: Joi.boolean().description('The one free date change is used'),
    resultsFinalAt: Joi.date()
      .iso()
      .allow(null)
      .description('Delivery results frozen (last day + 7 days); null = provisional'),
    makeGoodOf: Joi.string().guid().allow(null).description('The booking this make-good replaces'),
  }),
  money: moneySchema,
  paidVia: Joi.string().valid('WALLET', 'RAZORPAY').allow(null),
  paidAt: Joi.date().iso().allow(null),
  invoiceId: Joi.string().guid().allow(null),
  editVersion: Joi.number().integer(),
  version: Joi.number().integer(),
  createdAt: Joi.date().iso(),
  updatedAt: Joi.date().iso(),
}).meta({ className: 'AdBooking' });

export const bookingExample = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9b01',
  bookingNo: 'AD-26-0318',
  advertiserId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d7a01',
  campaignId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9a01',
  objective: 'PRODUCT_PROMOTION',
  productId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8c01',
  variantId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8c02',
  categoryId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8d01',
  brandId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8b01',
  audience: {
    territoryCodes: ['WGD'],
    mandalKeys: [],
    pinCodes: [],
    ageBands: [],
    productionTypes: ['BROILER'],
    includeB2c: false,
    farms: 300,
    seatMandals: ['WGD:Denduluru', 'WGD:Pedavegi'],
  },
  placementCode: 'P1_HOME_HERO',
  days: ['2026-12-20', '2026-12-21'],
  startDate: '2026-12-20',
  endDate: '2026-12-21',
  creativeId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4dc001',
  creativeVersion: null,
  needsClinical: false,
  destination: 'PRODUCT_PAGE',
  status: 'HELD',
  statusReason: null,
  holdExpiresAt: '2026-12-07T06:25:00.000Z',
  review: {
    gateEnteredAt: null,
    slaDueAt: null,
    slaBreachedAt: null,
    authorizedBy: null,
    authorizedAt: null,
    validatedBy: null,
    validatedAt: null,
    clinicalBy: null,
    clinicalAt: null,
    returnCodes: [],
    returnCount: 0,
  },
  serving: {
    pauseCauses: [],
    pausedFrom: null,
    conditions: {},
    liveAt: null,
    completedAt: null,
    cancelledAt: null,
    dateChangeUsed: false,
    resultsFinalAt: null,
    makeGoodOf: null,
  },
  money,
  paidVia: null,
  paidAt: null,
  invoiceId: null,
  editVersion: 3,
  version: 5,
  createdAt: '2026-12-07T06:00:00.000Z',
  updatedAt: '2026-12-07T06:10:00.000Z',
};

const vendorDoc = ({
  money,
  ...d
}: Omit<RouteDocs, 'tag' | 'auth'> & { permission: string; money?: boolean }): RouteDocs => ({
  tag: VENDOR_ADS_TAG,
  auth: AUTH_VENDOR,
  headers:
    d.permission === 'vendor_ads.manage'
      ? {
          ...(money === true ? MONEY_IDEMPOTENCY_HEADER : IDEMPOTENCY_HEADER),
          ...ADVERTISER_HEADER,
        }
      : ADVERTISER_HEADER,
  ...(d.permission === 'vendor_ads.manage' ? { rateLimit: '60 writes per user per minute' } : {}),
  ...d,
});

const one = (description: string, example: object = bookingExample) => ({
  status: 200 as const,
  description,
  data: bookingSchema,
  example: ok(example),
});

const anyData = (description: string, example: unknown) => ({
  status: 200 as const,
  description,
  data: Joi.any(),
  example: ok(example),
});

export const BOOKING_DOCS = {
  objectives: vendorDoc({
    summary: 'Step 1: objectives',
    description:
      'The four objectives, what each needs and where a tap can go. Clearance waits for a clearance-offer source (`available: false`).',
    permission: 'vendor_ads.view',
    success: anyData('Objectives', [
      {
        objective: 'PRODUCT_PROMOTION',
        available: true,
        reason: null,
        needs: ['productId', 'variantId'],
        destinations: ['PRODUCT_PAGE', 'BRAND_STORE'],
      },
    ]),
  }),
  eligibleProducts: vendorDoc({
    summary: 'Step 1: products I can advertise',
    description:
      'PUBLISHED products of the advertiser’s brands with every active pack (`isB2cEligible` per pack). Hidden categories are left out, so a page may be short.',
    permission: 'vendor_ads.view',
    success: {
      status: 200,
      description: 'Products',
      data: Joi.array().items(Joi.object()),
      paginated: true,
      example: page([
        {
          id: bookingExample.productId,
          name: 'Enrocin 10%',
          categoryId: bookingExample.categoryId,
          variants: [
            {
              id: bookingExample.variantId,
              name: '1 L',
              isB2cEligible: false,
              mrp: '1450.00',
              sellingPrice: '1320.00',
            },
          ],
        },
      ]),
    },
  }),
  placements: vendorDoc({
    summary: 'Step 3: placements I can book',
    description:
      'Active, priced placements with the base fare (100 farms, one slot-day) and seats per mandal per day.',
    permission: 'vendor_ads.view',
    success: anyData('Placements', [
      {
        code: 'P1_HOME_HERO',
        name: 'Home hero',
        baseFare: '600.00',
        capacityPerDay: 5,
        status: 'ACTIVE',
      },
    ]),
  }),
  calendar: vendorDoc({
    summary: 'Step 3: seat calendar of a month',
    description:
      'For the draft’s audience: per day available or why not (PAST, TOO_FAR, BLACKOUT, FULL), seats left, the seat tag and the fare as if booked alone. 409 `NO_AUDIENCE`, `NO_CATEGORY` (P2/P3), `NO_RATE_CARD`.',
    permission: 'vendor_ads.view',
    success: anyData('Calendar', {
      placementCode: 'P1_HOME_HERO',
      month: '2026-12',
      audienceFarms: 300,
      mandals: 2,
      days: [
        {
          day: '2026-12-20',
          available: true,
          reason: null,
          seatsLeft: 8,
          fillTag: 'STANDARD',
          fare: '1445.00',
          launchDiscount: '0.00',
        },
      ],
    }),
    errors: [404, 409, 422],
  }),
  quote: vendorDoc({
    summary: 'Step 3: fare quote (nothing held)',
    description:
      'Fares per day and totals for the draft’s audience (bonus as of now). `fullDays` lists days with no seat.',
    permission: 'vendor_ads.view',
    requestExample: {
      bookingId: bookingExample.id,
      placementCode: 'P1_HOME_HERO',
      days: ['2026-12-20', '2026-12-21'],
    },
    success: anyData('Quote', {
      placementCode: 'P1_HOME_HERO',
      rateCardRevision: 1,
      audienceFarms: 300,
      fullDays: [],
      days: [
        {
          day: '2026-12-20',
          fare: '1445.00',
          launchDiscount: '0.00',
          fillTag: 'STANDARD',
          season: 'NORMAL',
          leadDays: 13,
          lastMinute: false,
        },
      ],
      money,
    }),
    errors: [404, 409, 422],
  }),
  create: vendorDoc({
    summary: 'Step 1: start a booking (draft)',
    description:
      'A new or existing campaign (`campaignId` xor `campaignName`, same objective). PRODUCT_PROMOTION needs `productId` + `variantId` of the advertiser’s brands; the other objectives need `brandId`. 409 `OBJECTIVE_UNAVAILABLE` (clearance), `ADVERTISER_SUSPENDED`.',
    permission: 'vendor_ads.manage',
    requestExample: {
      campaignName: 'Winter broiler push',
      objective: 'PRODUCT_PROMOTION',
      productId: bookingExample.productId,
      variantId: bookingExample.variantId,
    },
    success: {
      ...one('Draft', {
        ...bookingExample,
        status: 'DRAFT',
        placementCode: null,
        days: [],
        holdExpiresAt: null,
      }),
      status: 201,
    },
    errors: [404, 409, 422],
  }),
  list: vendorDoc({
    summary: 'My bookings',
    description: 'Newest first; filter by status, campaign or placement.',
    permission: 'vendor_ads.view',
    success: {
      status: 200,
      description: 'Bookings',
      data: Joi.array().items(bookingSchema),
      paginated: true,
      example: page([bookingExample]),
    },
  }),
  get: vendorDoc({
    summary: 'One of my bookings',
    description: 'With slot-days, timeline, payments, refunds and tax documents.',
    permission: 'vendor_ads.view',
    success: anyData('Booking', {
      ...bookingExample,
      slotDays: [],
      timeline: [],
      payments: [],
      refunds: [],
      documents: [],
    }),
    errors: [404],
  }),
  update: vendorDoc({
    summary: 'Steps 1–4: edit a draft',
    description:
      'Partial, with `expectedVersion`. Audience changes are recounted (farms, seat mandals). A HELD booking’s seats are released first (back to DRAFT). 409 `PAYMENT_IN_PROGRESS` while a card payment is open, `NOT_EDITABLE`, `VERSION_CONFLICT`. 422 on B2C for an Rx product or a pack not sold to B2C.',
    permission: 'vendor_ads.manage',
    requestExample: {
      expectedVersion: 2,
      audience: { territoryCodes: ['WGD'], productionTypes: ['BROILER'] },
      placementCode: 'P1_HOME_HERO',
      days: ['2026-12-20', '2026-12-21'],
    },
    success: one('Draft', { ...bookingExample, status: 'DRAFT', holdExpiresAt: null }),
    errors: [404, 409, 422],
  }),
  remove: vendorDoc({
    summary: 'Delete a draft',
    description: 'DRAFT or HELD (seats are released). 409 `PAYMENT_IN_PROGRESS`, `NOT_EDITABLE`.',
    permission: 'vendor_ads.manage',
    success: {
      status: 200,
      description: 'Deleted',
      data: Joi.object({ deleted: Joi.boolean() }),
      example: ok({ deleted: true }),
    },
    errors: [404, 409],
  }),
  hold: vendorDoc({
    summary: 'Step 4: hold the seats (15 min)',
    description:
      'Recounts the audience, then takes one seat per audience mandal per day, all or nothing, priced by the card in force (each day’s fare is kept). 409 `NOT_READY` with `problems` (NO_PLACEMENT, NO_DAYS, AUDIENCE_TOO_SMALL …), `SEATS_TAKEN` with `days`, `NOT_DRAFT`, `CHANGED`.',
    permission: 'vendor_ads.manage',
    success: one('Held'),
    errors: [404, 409],
  }),
  release: vendorDoc({
    summary: 'Let the hold go',
    description: 'HELD → DRAFT; seats back. 409 `PAYMENT_IN_PROGRESS`.',
    permission: 'vendor_ads.manage',
    success: one('Draft', { ...bookingExample, status: 'DRAFT', holdExpiresAt: null }),
    errors: [404, 409],
  }),
  destinations: vendorDoc({
    summary: 'Step 4: where a tap goes',
    permission: 'vendor_ads.view',
    success: anyData('Destinations', [
      {
        destination: 'PRODUCT_PAGE',
        selected: true,
        available: true,
        reason: null,
        needs: 'productId',
      },
    ]),
    errors: [404],
  }),
  review: vendorDoc({
    summary: 'Step 5: review before paying',
    description:
      'Slot-day fares, totals with the bonus the wallet gives now, whether the wallet covers it (`shortBy`), and what still blocks a draft.',
    permission: 'vendor_ads.view',
    success: anyData('Review', {
      booking: bookingExample,
      slotDays: [],
      money,
      byCard: money,
      wallet: { cash: '81630.00', bonus: '0.00' },
      payFromWallet: { possible: true, shortBy: '0.00' },
      problems: [],
    }),
    errors: [404],
  }),
  pay: vendorDoc({
    money: true,
    summary: 'Step 5: pay (wallet or Razorpay)',
    description:
      'WALLET: cash (+ bonus) debited, seats sold, tax invoice issued, booking → PENDING_AUTHORIZATION, at once. RAZORPAY: bonus reserved, a 15-minute checkout opened (hold kept 2 min past it); paying again while it is open returns the same checkout. A capture after the window still books the same seats if free, else it is refunded in full. 409 `NOT_HELD`, `HOLD_EXPIRED`, `INSUFFICIENT_FUNDS` (`shortBy`), `WALLET_CLOSED`, `USE_WALLET`, `PAYMENT_IN_PROGRESS`.',
    permission: 'vendor_ads.manage',
    requestExample: { method: 'RAZORPAY' },
    success: {
      status: 200,
      description: 'Booking (+ checkout for RAZORPAY)',
      data: Joi.object({ booking: bookingSchema, checkout: checkoutSchema.allow(null) }),
      example: ok({ booking: bookingExample, checkout: checkoutExample }),
    },
    errors: [404, 409, 422, 503],
  }),
  verify: vendorDoc({
    money: true,
    summary: 'Step 6: confirm a Razorpay payment',
    description:
      'payment-service checks the signature and captures; the booking is paid at once (or refunded in full when it can no longer take the payment).',
    permission: 'vendor_ads.manage',
    requestExample: {
      providerOrderId: 'order_PZ1x9y',
      providerPaymentId: 'pay_PZ1xA2',
      signature: '9f2c…64 hex',
    },
    success: one('Booking', {
      ...bookingExample,
      status: 'PENDING_AUTHORIZATION',
      paidVia: 'RAZORPAY',
    }),
    errors: [404, 409, 422, 503],
  }),
  campaigns: vendorDoc({
    summary: 'My campaigns',
    permission: 'vendor_ads.view',
    success: {
      status: 200,
      description: 'Campaigns',
      data: Joi.array().items(Joi.object()),
      paginated: true,
      example: page([
        {
          id: bookingExample.campaignId,
          name: 'Winter broiler push',
          objective: 'PRODUCT_PROMOTION',
        },
      ]),
    },
  }),
  campaign: vendorDoc({
    summary: 'One campaign with its bookings',
    permission: 'vendor_ads.view',
    success: anyData('Campaign', {
      id: bookingExample.campaignId,
      name: 'Winter broiler push',
      objective: 'PRODUCT_PROMOTION',
      bookings: [bookingExample],
    }),
    errors: [404],
  }),
  adminList: {
    tag: ADMIN_ADS_BOOKINGS_TAG,
    summary: 'List ad bookings',
    description:
      'Newest first; filter by status, advertiser, campaign or placement (P3 = Sponsored products).',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Bookings',
      data: Joi.array().items(bookingSchema),
      paginated: true,
      example: page([bookingExample]),
    },
  },
  resubmit: vendorDoc({
    summary: 'Resubmit a returned booking',
    description:
      'After fixing the creative (or with another READY creative of yours that has this placement size): back to content validation, a new working-time SLA. 409: NOT_RETURNED, CREATIVE_NOT_READY (with problems), CREATIVE_UNCHANGED.',
    permission: 'vendor_ads.manage',
    requestExample: { creativeId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4dc002' },
    success: one('Back in review'),
    errors: [404, 409, 422],
  }),
  refundQuote: vendorDoc({
    summary: 'What cancelling would refund now',
    description:
      'Rule 19 on what is still invoiced: ≥ 7 days before the first day 90 %, 48 h – 7 days 50 %, under 48 h or once live nothing (the unused future seats are still given back). Cash part to the ad wallet, bonus part to the bonus bucket. `allowed` false: the booking cannot be cancelled (not paid yet, or finished).',
    permission: 'vendor_ads.view',
    success: anyData('Refund quote', {
      allowed: true,
      tier: 'EARLY',
      percent: 90,
      releaseDays: ['2026-12-21', '2026-12-22'],
      refund: '16533.00',
      bonusBack: '0.00',
      to: 'WALLET',
    }),
    errors: [404],
  }),
  cancel: vendorDoc({
    money: true,
    summary: 'Cancel a paid booking',
    description:
      'Refunds the share the refund quote shows (credit note issued), frees the future seats, booking → CANCELLED. 409 `NOT_CANCELLABLE`.',
    permission: 'vendor_ads.manage',
    success: one('Cancelled'),
    errors: [404, 409, 422],
  }),
  changeDates: vendorDoc({
    money: true,
    summary: 'Change the dates (once, free)',
    description:
      'Send the new full set of days. Allowed once, at least 7 days before the first day and before the ad runs. The invoice is credited in full to the ad wallet, removed days give their seats back, added days take seats at today’s fares (kept days keep theirs) and one new invoice is paid from wallet cash. 409 `DATE_CHANGE_USED`, `TOO_LATE`, `NOT_CHANGEABLE`, `SEATS_TAKEN` (days), `TOP_UP_NEEDED` (needed).',
    permission: 'vendor_ads.manage',
    requestExample: { days: ['2026-12-28', '2026-12-29', '2026-12-30'] },
    success: one('Dates changed'),
    errors: [404, 409, 422],
  }),
  makeGood: vendorDoc({
    money: true,
    summary: 'Take free days instead of an under-delivery credit',
    description:
      'When a booking under-delivered (below 90 % for FarmX-side reasons), FarmX raises a credit. Instead, choose free days (at most the booking’s day count): the request becomes a make-good for Finance to approve, and the seats are taken then. 409 `NO_MAKE_GOOD_DUE`, `SEATS_TAKEN` (days: choose others).',
    permission: 'vendor_ads.manage',
    requestExample: { days: ['2027-01-12', '2027-01-13'] },
    success: anyData('Make-good request', {
      id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4da001',
      kind: 'MAKE_GOOD',
      status: 'PENDING_APPROVAL',
      days: ['2027-01-12', '2027-01-13'],
    }),
    errors: [404, 409, 422],
  }),
  adminPause: {
    tag: ADMIN_ADS_BOOKINGS_TAG,
    summary: 'Pause an ad (staff)',
    description:
      'Adds the ADMIN pause cause (e.g. pulled on a recall or complaint): a SCHEDULED or LIVE booking → PAUSED at once and leaves the app within a minute. Only a staff resume removes it. Minutes paused by FarmX count as under-delivery. 409 `NOT_SERVING`, `ALREADY_PAUSED`.',
    auth: AUTH_ADMIN,
    permission: 'ads.authorize',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { reason: 'Pulled while the batch recall is checked' },
    success: one('Paused'),
    errors: [404, 409, 422],
  },
  adminResume: {
    tag: ADMIN_ADS_BOOKINGS_TAG,
    summary: 'Resume an ad paused by staff',
    description:
      'Removes the ADMIN cause (and a batch recall, which staff confirm is handled), then re-checks the serving conditions: the ad runs again only when no other cause is left (stock, licence, placement …). 409 `NOT_PAUSED_BY_STAFF`.',
    auth: AUTH_ADMIN,
    permission: 'ads.authorize',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { reason: 'Recall checked: batch not on sale' },
    success: one('Resumed, or still paused for another cause'),
    errors: [404, 409, 422],
  },
  adminGet: {
    tag: ADMIN_ADS_BOOKINGS_TAG,
    summary: 'One ad booking',
    description: 'With slot-days, timeline, payments, refunds and tax documents.',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: anyData('Booking', {
      ...bookingExample,
      slotDays: [],
      timeline: [],
      payments: [],
      refunds: [],
      documents: [],
    }),
    errors: [404],
  },
} satisfies Record<string, RouteDocs>;
