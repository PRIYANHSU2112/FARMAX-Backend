import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  ADMIN_ADS_MONEY_TAG,
  AUTH_ADMIN,
  MONEY_IDEMPOTENCY_HEADER,
  MONEY,
  ok,
  page,
} from '../../docs/shared.js';

const adjustmentSchema = Joi.object({
  id: Joi.string().guid(),
  adjustmentNo: Joi.string(),
  advertiserId: Joi.string().guid(),
  kind: Joi.string().valid('CREDIT', 'MAKE_GOOD', 'WALLET_REFUND'),
  bookingId: Joi.string().guid().allow(null),
  amount: MONEY,
  taxPaid: MONEY.description(
    'WALLET_REFUND, once approved: GST already paid inside the amount, given back with a refund voucher',
  ),
  target: Joi.string().valid('WALLET', 'SOURCE').allow(null),
  days: Joi.array().items(Joi.string()),
  reason: Joi.string(),
  source: Joi.string().allow(null).description('UNDER_DELIVERY when the system raised it'),
  status: Joi.string().valid('PENDING_APPROVAL', 'APPROVED', 'PAID', 'REJECTED', 'CANCELLED'),
  requestedBy: Joi.string().guid().allow(null),
  decidedBy: Joi.string().guid().allow(null),
  decidedAt: Joi.date().iso().allow(null),
  decisionNote: Joi.string().allow(null),
  utr: Joi.string().allow(null),
  paidBy: Joi.string().guid().allow(null),
  paidAt: Joi.date().iso().allow(null),
  cancelledBy: Joi.string().guid().allow(null),
  cancelledAt: Joi.date().iso().allow(null),
  version: Joi.number().integer(),
  createdAt: Joi.date().iso(),
  updatedAt: Joi.date().iso(),
}).meta({ className: 'AdAdjustment' });

const example = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c01',
  adjustmentNo: 'ADJ-26-0041',
  advertiserId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e01',
  kind: 'CREDIT',
  bookingId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9b01',
  amount: '1180.00',
  taxPaid: '0.00',
  target: 'WALLET',
  days: [],
  reason: 'Banner image broken on Android for half a day',
  source: null,
  status: 'PENDING_APPROVAL',
  requestedBy: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d0a01',
  decidedBy: null,
  decidedAt: null,
  decisionNote: null,
  utr: null,
  paidBy: null,
  paidAt: null,
  cancelledBy: null,
  cancelledAt: null,
  version: 0,
  createdAt: '2026-12-08T05:30:00.000Z',
  updatedAt: '2026-12-08T05:30:00.000Z',
};

const one = (
  summary: string,
  description: string,
  permission: string,
  errors: RouteDocs['errors'],
): RouteDocs => ({
  tag: ADMIN_ADS_MONEY_TAG,
  summary,
  description,
  auth: AUTH_ADMIN,
  permission,
  headers: MONEY_IDEMPOTENCY_HEADER,
  success: {
    status: 200,
    description: 'Money request',
    data: adjustmentSchema,
    example: ok(example),
  },
  errors,
});

export const ADJUSTMENT_DOCS = {
  list: {
    tag: ADMIN_ADS_MONEY_TAG,
    summary: 'List money requests (credits and wallet refunds)',
    description: 'Newest first; filter by status, kind, advertiser or booking.',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Money requests',
      data: Joi.array().items(adjustmentSchema),
      paginated: true,
      example: page([example]),
    },
  },
  get: {
    tag: ADMIN_ADS_MONEY_TAG,
    summary: 'One money request',
    auth: AUTH_ADMIN,
    permission: 'ads.view',
    success: {
      status: 200,
      description: 'Money request',
      data: adjustmentSchema,
      example: ok(example),
    },
    errors: [404],
  },
  create: {
    ...one(
      'Raise a money request',
      '`CREDIT`: whole rupees (GST included) on a paid booking, at most what is left (total − refunded); `target` WALLET = ad wallet cash, SOURCE = back to the card / UPI that paid (Razorpay bookings only). `WALLET_REFUND`: wallet cash paid out by bank transfer, at most the cash now. Nothing moves until someone else approves.',
      'ads.adjust',
      [404, 409, 422],
    ),
    requestExample: {
      kind: 'CREDIT',
      bookingId: example.bookingId,
      amount: '1180.00',
      target: 'WALLET',
      reason: example.reason,
    },
    success: { status: 201, description: 'Raised', data: adjustmentSchema, example: ok(example) },
  },
  approve: {
    ...one(
      'Approve a money request (moves the money)',
      'Not the requester (403 SAME_PERSON). CREDIT: a credit note for exactly the amount (GST in the invoice proportion), then wallet cash or a refund to the card / UPI. WALLET_REFUND: the cash leaves the wallet now; mark it paid after the bank transfer. 409: NOT_PENDING, VERSION_CONFLICT, OVER_CREDIT, INSUFFICIENT_FUNDS, WALLET_CLOSED.',
      'ads.adjust_approve',
      [403, 404, 409, 422],
    ),
    requestExample: { expectedVersion: 0, note: 'Checked the crash report' },
  },
  reject: {
    ...one(
      'Reject a money request',
      'Not the requester; a note is required.',
      'ads.adjust_approve',
      [403, 404, 409, 422],
    ),
    requestExample: { expectedVersion: 0, note: 'Delivery was fine on those days' },
  },
  markPaid: {
    ...one(
      'Mark a wallet refund paid',
      'After the bank transfer: the UTR from the bank statement. Only an APPROVED wallet refund.',
      'ads.adjust_approve',
      [404, 409, 422],
    ),
    requestExample: { expectedVersion: 1, utr: 'HDFC2612081234567' },
  },
  cancel: {
    ...one(
      'Cancel a money request',
      'A request waiting for approval (`ads.adjust`), or an approved wallet refund not yet paid (needs `ads.adjust_approve`; the cash goes back to the wallet).',
      'ads.adjust or ads.adjust_approve',
      [403, 404, 409, 422],
    ),
    requestExample: { expectedVersion: 0, reason: 'Raised on the wrong booking' },
  },
} satisfies Record<string, RouteDocs>;
