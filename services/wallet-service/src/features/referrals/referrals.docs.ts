import type { RouteDocs } from '@farmx/common/server';
import { countsSchema } from '@farmx/common/stats';
import Joi from 'joi';

import { AUTH_ADMIN, AUTH_CUSTOMER, ok } from '../../docs/shared.js';

export const REFERRALS_TAG = 'Refer & Earn';
export const ADMIN_REFERRALS_TAG = 'Admin Referrals';

const STATUSES = [
  'ATTACHED',
  'ON_HOLD',
  'REWARDED',
  'REVERSED',
  'EXPIRED',
  'REJECTED',
  'CANCELLED',
] as const;

const referral = Joi.object({
  id: Joi.string().guid(),
  refereeMasked: Joi.string().description('"L*** P***" — never the raw name'),
  status: Joi.string().valid(...STATUSES),
  claimedAt: Joi.date().iso(),
  qualifyBy: Joi.date().iso(),
  rewardedAt: Joi.date().iso().allow(null),
  points: Joi.number().integer().allow(null),
  valuePaise: Joi.number().integer().allow(null),
  matureAt: Joi.date().iso().allow(null).description('points usable from'),
  pointsState: Joi.string().valid('PENDING', 'AVAILABLE', 'REVERSED').allow(null),
}).meta({ className: 'Referral' });

const adminReferral = referral
  .keys({
    referrerUserId: Joi.string().guid(),
    refereeUserId: Joi.string().guid(),
    codeId: Joi.string().guid(),
    code: Joi.string().allow(null).description('the code used, e.g. FARMX-LAKSHMI-418'),
    codeStatus: Joi.string().valid('ACTIVE', 'DISABLED').allow(null),
    flags: Joi.array().items(
      Joi.string().valid('SAME_DEVICE', 'SAME_GSTIN', 'SAME_PAN', 'MONTHLY_CAP'),
    ),
    qualifyingOrderId: Joi.string().guid().allow(null),
    decidedBy: Joi.string().guid().allow(null),
    decisionReason: Joi.string().allow(null),
    decidedAt: Joi.date().iso().allow(null),
    closedAt: Joi.date().iso().allow(null),
    version: Joi.number().integer(),
    createdAt: Joi.date().iso(),
  })
  .meta({ className: 'AdminReferral' });

const REFERRAL_EXAMPLE = {
  id: '0193f2c1-7d2a-7b10-9a51-6f0e9e2b4c11',
  refereeMasked: 'R*** K***',
  status: 'REWARDED',
  claimedAt: '2026-11-02T05:10:00.000Z',
  qualifyBy: '2027-01-31T05:10:00.000Z',
  rewardedAt: '2026-11-20T09:31:00.000Z',
  points: 2000,
  valuePaise: 20000,
  matureAt: '2026-11-27T09:30:00.000Z',
  pointsState: 'PENDING',
};

const REASON_BODY = { reason: 'Checked: different farms, same family device' };

export const REFERRALS_DOCS = {
  me: {
    tag: REFERRALS_TAG,
    summary: 'My Refer & Earn card (code, share text, reward, stats)',
    description:
      'The first call creates the farmer\'s code (FARMX-NAME-NNN, never reissued). `{ status: "NOT_AVAILABLE" }` until Refer & Earn launches. The reward is reward points, usable `usableAfterDays` after the friend\'s first order is delivered (return window). `refereeOffer` is NOT_AVAILABLE until checkout supports it.',
    auth: AUTH_CUSTOMER,
    rateLimit: '120 per user per minute',
    success: {
      status: 200,
      description: 'Refer & Earn',
      data: Joi.object({
        status: Joi.string().valid('ACTIVE', 'NOT_AVAILABLE'),
        code: Joi.string(),
        codeStatus: Joi.string().valid('ACTIVE', 'DISABLED'),
        shareText: Joi.string(),
        shareUrl: Joi.string().uri().allow(null),
        reward: Joi.object({
          points: Joi.number().integer(),
          valuePaise: Joi.number().integer(),
          usableAfterDays: Joi.number().integer(),
        }),
        refereeOffer: Joi.object({ status: Joi.string().valid('NOT_AVAILABLE') }),
        stats: Joi.object({
          joinedCount: Joi.number().integer(),
          rewardedCount: Joi.number().integer(),
          earnedValuePaise: Joi.number().integer(),
          pendingValuePaise: Joi.number().integer(),
        }),
        claimed: Joi.object({ status: Joi.string(), claimedAt: Joi.date().iso() }).allow(null),
      }).meta({ className: 'ReferEarn' }),
      example: ok({
        status: 'ACTIVE',
        code: 'FARMX-LAKSHMI-418',
        codeStatus: 'ACTIVE',
        shareText:
          'Join FarmX with my farm code FARMX-LAKSHMI-418 … https://farmx.app/r/FARMX-LAKSHMI-418',
        shareUrl: 'https://farmx.app/r/FARMX-LAKSHMI-418',
        reward: { points: 2000, valuePaise: 20000, usableAfterDays: 7 },
        refereeOffer: { status: 'NOT_AVAILABLE' },
        stats: { joinedCount: 4, rewardedCount: 4, earnedValuePaise: 80000, pendingValuePaise: 0 },
        claimed: null,
      }),
    },
    errors: [503],
  },
  list: {
    tag: REFERRALS_TAG,
    summary: 'Farms I referred (View List)',
    description: 'Newest first, cursor paging. Names are masked.',
    auth: AUTH_CUSTOMER,
    rateLimit: '120 per user per minute',
    success: {
      status: 200,
      description: 'A page of referrals',
      data: referral,
      paginated: true,
      example: { success: true, data: [REFERRAL_EXAMPLE], meta: { nextCursor: null, limit: 20 } },
    },
    errors: [422],
  },
  claim: {
    tag: REFERRALS_TAG,
    summary: "Use a friend's referral code (new customers)",
    description:
      '**`Idempotency-Key` header required.** Only before the first order and within `referralClaimWindowDays` of sign-up; one code per customer, ever. 422 `PROGRAM_OFF` · `INVALID_CODE` · `CODE_DISABLED` · `SELF_REFERRAL` · `ALREADY_REFERRED` · `CYCLE` · `NOT_ELIGIBLE` (details.why: HAS_ORDERS · ACCOUNT_TOO_OLD · PHONE_REUSED · NO_PHONE · USER_UNKNOWN) · `IDEMPOTENCY_KEY_REUSED`. 503 when a FarmX service cannot be reached (retry).',
    auth: AUTH_CUSTOMER,
    rateLimit: '5 per user per minute',
    headers: { 'Idempotency-Key': { description: '8–64 of A-Z a-z 0-9 . _ : -', required: true } },
    requestExample: { code: 'FARMX-LAKSHMI-418' },
    success: {
      status: 200,
      description: 'Attached',
      data: referral,
      example: ok({
        ...REFERRAL_EXAMPLE,
        status: 'ATTACHED',
        rewardedAt: null,
        points: null,
        valuePaise: null,
        matureAt: null,
        pointsState: null,
      }),
    },
    errors: [400, 422, 503],
    errorExamples: {
      422: {
        message: 'This account cannot use a referral code',
        details: { reason: 'NOT_ELIGIBLE', why: 'HAS_ORDERS' },
      },
    },
  },
} satisfies Record<string, RouteDocs>;

export const ADMIN_REFERRALS_DOCS = {
  list: {
    tag: ADMIN_REFERRALS_TAG,
    summary: 'Referrals',
    description:
      'Newest claims first, cursor paging. Optional claim-time range `from` / `to` (`to` exclusive); filters `status`, `referrerUserId`. `status=ON_HOLD` = the review queue (all dates). Each row carries the code text (`code`, `codeStatus`).',
    auth: AUTH_ADMIN,
    permission: 'wallet.view',
    success: {
      status: 200,
      description: 'A page of referrals',
      data: adminReferral,
      paginated: true,
    },
    errors: [422],
  },
  stats: {
    tag: ADMIN_REFERRALS_TAG,
    summary: 'Referral counts for a date range',
    description:
      'Referrals claimed between two India days (both inclusive, at most 92 days apart). `rewardedPoints` / `rewardedValuePaise`: rewards of the REWARDED ones (REVERSED were taken back). The review queue of all dates is the list with `status=ON_HOLD`.',
    auth: AUTH_ADMIN,
    permission: 'wallet.view',
    success: {
      status: 200,
      description: 'Counts',
      data: Joi.object({
        from: Joi.string(),
        to: Joi.string(),
        total: Joi.number().integer(),
        byStatus: countsSchema('Referrals per status'),
        rewardedPoints: Joi.number().integer(),
        rewardedValuePaise: Joi.number().integer(),
      }),
      example: ok({
        from: '2026-11-01',
        to: '2026-11-30',
        total: 42,
        byStatus: { ATTACHED: 12, ON_HOLD: 3, REWARDED: 20, REVERSED: 1, EXPIRED: 6 },
        rewardedPoints: 40000,
        rewardedValuePaise: 400000,
      }),
    },
    errors: [422],
  },
  get: {
    tag: ADMIN_REFERRALS_TAG,
    summary: 'One referral',
    auth: AUTH_ADMIN,
    permission: 'wallet.view',
    success: { status: 200, description: 'Referral', data: adminReferral },
    errors: [404, 422],
  },
  approve: {
    tag: ADMIN_REFERRALS_TAG,
    summary: 'Approve an ON_HOLD referral (reward the referrer)',
    description:
      "Only while the qualifying order still counts (409 `ORDER_REFUNDED`). The points stay PENDING until the order's return hold ends. 409 `NOT_ON_HOLD`.",
    auth: AUTH_ADMIN,
    permission: 'wallet.approve',
    requestExample: REASON_BODY,
    success: { status: 200, description: 'Rewarded', data: adminReferral },
    errors: [404, 409, 422],
  },
  reject: {
    tag: ADMIN_REFERRALS_TAG,
    summary: 'Reject an open referral (ATTACHED / ON_HOLD)',
    auth: AUTH_ADMIN,
    permission: 'wallet.approve',
    requestExample: { reason: 'Same farm registered twice' },
    success: { status: 200, description: 'Rejected', data: adminReferral },
    errors: [404, 409, 422],
  },
  disableCode: {
    tag: ADMIN_REFERRALS_TAG,
    summary: 'Disable a referral code (fraud)',
    description:
      'Cannot be undone (no API enables a code again). New claims get CODE_DISABLED; its open referrals (ATTACHED / ON_HOLD) are CANCELLED. Rewards already given stay. 409 `ALREADY_DISABLED`.',
    auth: AUTH_ADMIN,
    permission: 'wallet.adjust',
    requestExample: { reason: 'Code shared on a coupon site' },
    success: {
      status: 200,
      description: 'Disabled',
      data: Joi.object({
        code: Joi.string(),
        status: Joi.string().valid('DISABLED'),
        cancelled: Joi.number().integer(),
      }),
      example: ok({ code: 'FARMX-LAKSHMI-418', status: 'DISABLED', cancelled: 1 }),
    },
    errors: [404, 409, 422],
  },
} satisfies Record<string, RouteDocs>;
