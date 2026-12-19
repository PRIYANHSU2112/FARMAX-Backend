import type { RouteDocs } from '@farmx/common/server';
import { countsSchema } from '@farmx/common/stats';
import Joi from 'joi';

import { AUTH_ADMIN, AUTH_CUSTOMER, ok } from '../../docs/shared.js';

export const MEMBERSHIP_TAG = 'Membership';
export const ADMIN_MEMBERSHIP_TAG = 'Admin Membership';

const benefit = Joi.object({
  type: Joi.string().valid(
    'PRICE_DISCOUNT_PCT',
    'FREE_FREIGHT',
    'FREE_TELE_CONSULT',
    'LAB_CREDIT',
    'CLEARANCE_EARLY_ACCESS',
    'PRIORITY_FULFILMENT',
    'CUSTOM',
  ),
  label: Joi.string(),
  lapseLabel: Joi.string().allow(null),
  percentBp: Joi.number().integer().allow(null).description('200 = 2 %'),
  amountPaise: Joi.number().integer().allow(null),
  quantity: Joi.number().integer().allow(null),
  period: Joi.string().valid('NONE', 'MONTH', 'QUARTER', 'TIER_YEAR'),
  minOrderPaise: Joi.number().integer().allow(null),
  hoursEarly: Joi.number().integer().allow(null),
  deliveryMode: Joi.string()
    .valid('FREE', 'PERCENT', 'FIXED_FEE')
    .allow(null)
    .description(
      'FREE_FREIGHT only (D-80), null = FREE. PERCENT uses percentBp, FIXED_FEE uses amountPaise. `quantity` per `period` full benefits, then afterQuotaPercentBp; no quantity = every order',
    ),
  maxWeightGrams: Joi.number().integer().allow(null).description('FREE_FREIGHT: up to this weight'),
  maxDistanceKm: Joi.number().integer().allow(null).description('FREE_FREIGHT: up to this road km'),
  coldPercentBp: Joi.number()
    .integer()
    .allow(null)
    .description('FREE_FREIGHT: off the cold-chain part (null = 0, cold is paid in full)'),
  afterQuotaPercentBp: Joi.number()
    .integer()
    .allow(null)
    .description('FREE_FREIGHT: off the normal part once the allowance is used up'),
  availability: Joi.string()
    .valid('LIVE', 'COMING_SOON')
    .description(
      'LIVE: applied by checkout / vet / warehouse or text-only CUSTOM (D-72); COMING_SOON: lab credit, clearance early access',
    ),
}).meta({ className: 'MembershipBenefit' });

const GOLD_BENEFITS = [
  {
    type: 'PRICE_DISCOUNT_PCT',
    label: '2% extra rebate on tier prices',
    lapseLabel: '2% extra discount on batch wholesale pricing',
    percentBp: 200,
    amountPaise: null,
    quantity: null,
    period: 'NONE',
    minOrderPaise: null,
    hoursEarly: null,
    deliveryMode: null,
    maxWeightGrams: null,
    maxDistanceKm: null,
    coldPercentBp: null,
    afterQuotaPercentBp: null,
    availability: 'LIVE',
  },
  {
    type: 'FREE_TELE_CONSULT',
    label: '2 free vet tele-consults per quarter',
    lapseLabel: 'Free vet tele-consults',
    percentBp: null,
    amountPaise: null,
    quantity: 2,
    period: 'QUARTER',
    minOrderPaise: null,
    hoursEarly: null,
    deliveryMode: null,
    maxWeightGrams: null,
    maxDistanceKm: null,
    coldPercentBp: null,
    afterQuotaPercentBp: null,
    availability: 'LIVE',
  },
];

const usageItem = Joi.object({
  type: Joi.string().valid('FREE_TELE_CONSULT', 'FREE_FREIGHT'),
  quantity: Joi.number().integer(),
  used: Joi.number().integer(),
  remaining: Joi.number().integer(),
  period: Joi.string().valid('NONE', 'MONTH', 'QUARTER', 'TIER_YEAR'),
  resetsOn: Joi.string().allow(null).description('IST date the allowance starts again'),
}).meta({ className: 'MembershipUsage' });

const USAGE_EXAMPLE = [
  {
    type: 'FREE_TELE_CONSULT',
    quantity: 2,
    used: 1,
    remaining: 1,
    period: 'QUARTER',
    resetsOn: '2027-01-01',
  },
];

const statusData = Joi.object({
  status: Joi.string().valid('ACTIVE', 'NOT_AVAILABLE'),
  programVersion: Joi.number().integer(),
  tier: Joi.object({
    code: Joi.string(),
    name: Joi.string(),
    rank: Joi.number().integer(),
    state: Joi.string().valid('ACTIVE', 'GRACE'),
    since: Joi.date().iso().allow(null),
    validUntil: Joi.date().iso().allow(null).description('23:59:59.999 IST of the last day'),
    graceUntil: Joi.date().iso().allow(null),
    benefits: Joi.array().items(benefit),
  }),
  nextTier: Joi.object({
    code: Joi.string(),
    name: Joi.string(),
    thresholdPaise: Joi.number().integer(),
    shortfallPaise: Joi.number().integer().description('"₹1,59,000 more" (settled spend only)'),
    progressBp: Joi.number().integer().description('progress bar, 10000 = full'),
    benefits: Joi.array().items(benefit),
  }).allow(null),
  spend: Joi.object({
    settledPaise: Joi.number().integer(),
    pendingPaise: Joi.number().integer().description('delivered orders still in their return hold'),
    windowMonths: Joi.number().integer(),
  }),
  usage: Joi.object({
    status: Joi.string().valid('ACTIVE'),
    items: Joi.array().items(usageItem),
  }).description('Allowances of quantity benefits (free tele-consults) in the current period'),
  lapseWarning: Joi.object({
    show: Joi.boolean().description('open the lapse modal'),
    daysLeft: Joi.number().integer().description('IST calendar days to expiresOn'),
    expiresOn: Joi.string().description('IST date'),
    retainShortfallPaise: Joi.number().integer(),
    validityMonths: Joi.number().integer(),
    fallbackTier: Joi.string(),
    benefitsAtRisk: Joi.array().items(benefit),
    remindAt: Joi.date().iso().allow(null),
  }).allow(null),
  referralRewardPoints: Joi.number().integer().allow(null),
}).meta({ className: 'MembershipStatus' });

const tierOut = Joi.object({
  code: Joi.string(),
  name: Joi.string(),
  rank: Joi.number().integer(),
  thresholdPaise: Joi.number().integer(),
  benefits: Joi.array().items(benefit),
});

const program = Joi.object({
  id: Joi.string().guid(),
  versionNo: Joi.number().integer(),
  status: Joi.string().valid('DRAFT', 'PUBLISHED', 'DISCARDED'),
  effectiveFrom: Joi.date().iso().allow(null),
  validityMonths: Joi.number().integer(),
  graceDays: Joi.number().integer(),
  lapseNoticeDays: Joi.number().integer(),
  note: Joi.string().allow(null),
  createdBy: Joi.string().guid(),
  updatedBy: Joi.string().guid(),
  publishedBy: Joi.string().guid().allow(null),
  publishedAt: Joi.date().iso().allow(null),
  version: Joi.number().integer().description('send as If-Match on PUT'),
  createdAt: Joi.date().iso(),
  updatedAt: Joi.date().iso(),
  tiers: Joi.array().items(tierOut),
}).meta({ className: 'MembershipProgram' });

const run = Joi.object({
  id: Joi.string().guid(),
  kind: Joi.string().valid('BACKFILL'),
  status: Joi.string().valid('RUNNING', 'DONE', 'FAILED'),
  processed: Joi.number().integer(),
  error: Joi.string().allow(null),
  startedBy: Joi.string().guid().allow(null),
  startedAt: Joi.date().iso(),
  finishedAt: Joi.date().iso().allow(null),
  updatedAt: Joi.date().iso(),
}).meta({ className: 'MembershipRun' });

const accountRow = Joi.object({
  id: Joi.string().guid(),
  userId: Joi.string().guid(),
  tierCode: Joi.string(),
  status: Joi.string().valid('ACTIVE', 'GRACE', 'CLOSED'),
  tierSince: Joi.date().iso(),
  validUntil: Joi.date().iso().allow(null).description('null only for the base tier'),
  graceUntil: Joi.date().iso().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.date().iso(),
  updatedAt: Joi.date().iso(),
}).meta({ className: 'MembershipAccountRow' });

const PROGRAM_EXAMPLE = {
  validityMonths: 12,
  graceDays: 30,
  lapseNoticeDays: 7,
  note: 'FY 2027 tiers',
  reason: 'Launch tiers',
  tiers: [
    { code: 'MEMBER', name: 'Member', rank: 0, thresholdPaise: 0, benefits: [] },
    {
      code: 'GOLD',
      name: 'Gold',
      rank: 1,
      thresholdPaise: 50000000,
      benefits: [
        { type: 'PRICE_DISCOUNT_PCT', label: '2% extra rebate on tier prices', percentBp: 200 },
        {
          type: 'FREE_TELE_CONSULT',
          label: '2 free tele-consults',
          quantity: 2,
          period: 'QUARTER',
        },
      ],
    },
    {
      code: 'PLATINUM',
      name: 'Platinum',
      rank: 2,
      thresholdPaise: 200000000,
      benefits: [
        { type: 'PRIORITY_FULFILMENT', label: 'Priority fulfilment' },
        {
          type: 'FREE_FREIGHT',
          label: '4 free deliveries a month',
          deliveryMode: 'FREE',
          quantity: 4,
          period: 'MONTH',
          minOrderPaise: 99900,
          maxWeightGrams: 50000,
          coldPercentBp: 2500,
          afterQuotaPercentBp: 5000,
        },
      ],
    },
  ],
};

const REASON_BODY = { reason: 'Checked with the business' };

export const MEMBERSHIP_DOCS = {
  status: {
    tag: MEMBERSHIP_TAG,
    summary: 'My membership (C-16b) and the lapse modal',
    description:
      'Tier, validity, progress to the next tier on the rolling 12-month **delivered** spend (settled = past the return hold; pending = still in it), benefits, free tele-consult and free delivery allowances (`usage`) and the lapse warning. `{ status: "NOT_AVAILABLE" }` until the program launches. Benefits are `LIVE` (checkout applies the member price % and the delivery benefit, vet bookings use the free consults, warehouse picks priority orders first, CUSTOM is text) or `COMING_SOON` (lab credit, clearance early access).',
    auth: AUTH_CUSTOMER,
    rateLimit: '120 per user per minute',
    success: {
      status: 200,
      description: 'Membership',
      data: statusData,
      example: ok({
        status: 'ACTIVE',
        programVersion: 1,
        tier: {
          code: 'GOLD',
          name: 'Gold',
          rank: 1,
          state: 'ACTIVE',
          since: '2026-03-31T06:12:00.000Z',
          validUntil: '2027-03-31T18:29:59.999Z',
          graceUntil: null,
          benefits: GOLD_BENEFITS,
        },
        nextTier: {
          code: 'PLATINUM',
          name: 'Platinum',
          thresholdPaise: 200000000,
          shortfallPaise: 15900000,
          progressBp: 9205,
          benefits: [],
        },
        spend: { settledPaise: 184100000, pendingPaise: 1240000, windowMonths: 12 },
        usage: { status: 'ACTIVE', items: USAGE_EXAMPLE },
        lapseWarning: {
          show: false,
          daysLeft: 116,
          expiresOn: '2027-03-31',
          retainShortfallPaise: 0,
          validityMonths: 12,
          fallbackTier: 'MEMBER',
          benefitsAtRisk: GOLD_BENEFITS,
          remindAt: null,
        },
        referralRewardPoints: null,
      }),
    },
  },
  remind: {
    tag: MEMBERSHIP_TAG,
    summary: 'Remind Me in 3 Days (lapse modal)',
    description:
      'Sets one reminder for the current expiry (default `membershipRemindDays`, never later than a day before it). Repeating it returns the pending reminder. 422 `PROGRAM_OFF` · `NO_LAPSE_WARNING` · `TOO_LATE`.',
    auth: AUTH_CUSTOMER,
    rateLimit: '10 per user per minute',
    requestExample: { days: 3 },
    success: {
      status: 200,
      description: 'Reminder set',
      data: Joi.object({ remindAt: Joi.date().iso() }),
      example: ok({ remindAt: '2026-10-10T04:00:00.000Z' }),
    },
    errors: [422],
  },
} satisfies Record<string, RouteDocs>;

export const ADMIN_MEMBERSHIP_DOCS = {
  programs: {
    tag: ADMIN_MEMBERSHIP_TAG,
    summary: 'Program versions',
    description:
      'Newest first (max 100). Optional `status` filter (`DRAFT` = waiting to be published). The version in force = latest PUBLISHED with effectiveFrom ≤ now.',
    auth: AUTH_ADMIN,
    permission: 'wallet.view',
    success: { status: 200, description: 'Versions', data: Joi.array().items(program) },
  },
  program: {
    tag: ADMIN_MEMBERSHIP_TAG,
    summary: 'One program version with tiers and benefits',
    auth: AUTH_ADMIN,
    permission: 'wallet.view',
    success: { status: 200, description: 'Version', data: program },
    errors: [404, 422],
  },
  create: {
    tag: ADMIN_MEMBERSHIP_TAG,
    summary: 'New DRAFT (clones the version in force when `tiers` is omitted)',
    description:
      'One DRAFT at a time: 409 `DRAFT_EXISTS`. Ranks 0…n without gaps, rank 0 = threshold 0, thresholds rising, codes UPPERCASE. 422 `NOTHING_TO_CLONE`.',
    auth: AUTH_ADMIN,
    permission: 'wallet.configure',
    rateLimit: '60 writes per user per minute',
    requestExample: PROGRAM_EXAMPLE,
    success: { status: 201, description: 'Draft created', data: program },
    errors: [409, 422],
  },
  update: {
    tag: ADMIN_MEMBERSHIP_TAG,
    summary: 'Edit the DRAFT (full replace of the given fields)',
    description: '`If-Match: <version>` → 409 `VERSION_CONFLICT` when stale. 409 `NOT_DRAFT`.',
    auth: AUTH_ADMIN,
    permission: 'wallet.configure',
    headers: { 'If-Match': { description: 'The draft `version` you edited', required: false } },
    requestExample: { graceDays: 45, reason: 'Business asked for 45 days' },
    success: { status: 200, description: 'Draft saved', data: program },
    errors: [404, 409, 422],
  },
  discard: {
    tag: ADMIN_MEMBERSHIP_TAG,
    summary: 'Discard the DRAFT',
    auth: AUTH_ADMIN,
    permission: 'wallet.configure',
    requestExample: REASON_BODY,
    success: { status: 200, description: 'Discarded', data: program },
    errors: [404, 409, 422],
  },
  publish: {
    tag: ADMIN_MEMBERSHIP_TAG,
    summary: 'Publish the DRAFT (second person)',
    description:
      "The publisher may not be the creator or the last editor (403). Rules: graceDays ≥ pointsHoldDays, the previous version's tier codes kept, effectiveFrom ≥ now (default now). Published versions never change. Customers see nothing until `membershipLaunched`.",
    auth: AUTH_ADMIN,
    permission: 'wallet.approve',
    requestExample: { effectiveFrom: '2027-04-01T00:00:00+05:30', reason: 'Approved FY27 tiers' },
    success: { status: 200, description: 'Published', data: program },
    errors: [404, 409, 422],
  },
  accounts: {
    tag: ADMIN_MEMBERSHIP_TAG,
    summary: 'Membership accounts',
    description:
      'Newest first, cursor paging. Filters: `tierCode`, `status`. The detail (`/accounts/:userId`) adds spend, usage and history.',
    auth: AUTH_ADMIN,
    permission: 'wallet.view',
    success: {
      status: 200,
      description: 'A page of accounts',
      data: accountRow,
      paginated: true,
    },
    errors: [422],
  },
  account: {
    tag: ADMIN_MEMBERSHIP_TAG,
    summary:
      'One owner: account, rolling spend, retain shortfall, free tele-consult usage, last 20 tier changes',
    auth: AUTH_ADMIN,
    permission: 'wallet.view',
    success: { status: 200, description: 'Account', data: Joi.object().unknown(true) },
    errors: [404, 422],
  },
  stats: {
    tag: ADMIN_MEMBERSHIP_TAG,
    summary: 'Accounts per tier / status, facts waiting for a tier check, backfill run',
    description:
      'All accounts (one per owner), no date range. `unevaluatedFacts` = delivered orders whose tier check has not run yet. Backfill progress is `backfill.processed`.',
    auth: AUTH_ADMIN,
    permission: 'wallet.view',
    success: {
      status: 200,
      description: 'Stats',
      data: Joi.object({
        total: Joi.number().integer(),
        byTier: countsSchema('Accounts per tier code'),
        byStatus: countsSchema('Accounts per status'),
        accounts: Joi.array().items(
          Joi.object({
            tierCode: Joi.string(),
            status: Joi.string().valid('ACTIVE', 'GRACE', 'CLOSED'),
            count: Joi.number().integer(),
          }),
        ),
        unevaluatedFacts: Joi.number().integer(),
        backfill: run.allow(null),
      }),
    },
  },
  backfill: {
    tag: ADMIN_MEMBERSHIP_TAG,
    summary: 'Start / resume the launch backfill (14 months of delivered orders)',
    description:
      'Reads order-service page by page into spend facts; the evaluate job then sets tiers silently (no notifications before launch). One run ever: 409 `BACKFILL_RUNNING` / `BACKFILL_DONE`; a FAILED run resumes at its cursor.',
    auth: AUTH_ADMIN,
    permission: 'wallet.configure',
    requestExample: REASON_BODY,
    success: { status: 200, description: 'Run', data: run },
    errors: [409, 422],
  },
  backfillStatus: {
    tag: ADMIN_MEMBERSHIP_TAG,
    summary: 'Backfill run status (null = never started)',
    auth: AUTH_ADMIN,
    permission: 'wallet.view',
    success: { status: 200, description: 'Run', data: run.allow(null) },
  },
} satisfies Record<string, RouteDocs>;
