import { metricValueSchema } from '@farmx/common/metrics';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_ADMIN, AUTH_CUSTOMER, IDS, ok } from '../../docs/shared.js';
import { PAYMENT_STATUSES } from './payments.validation.js';

export const PAYMENTS_TAG = 'Payments';
export const ADMIN_PAYMENTS_TAG = 'Admin Payments';

const COUNT_AMOUNT = Joi.object().pattern(
  Joi.string(),
  Joi.object({ count: Joi.number().integer(), amountPaise: Joi.number().integer() }),
);

const paymentSchema = Joi.object({
  id: Joi.string().guid(),
  paymentNo: Joi.string().example('TXN-261121-9F3A21C4'),
  purpose: Joi.string()
    .valid('ORDER', 'WALLET_TOPUP', 'VET_SERVICE', 'ADS')
    .description(
      'ORDER (orderId / orderNo set), WALLET_TOPUP (referenceId = wallet top-up id), VET_SERVICE (referenceType + referenceId = vet consultation / lab booking, D-63) or ADS (referenceType AD_BOOKING / AD_TOPUP + referenceId = ads-service payment, D-73)',
    ),
  orderId: Joi.string().guid().allow(null),
  orderNo: Joi.string().allow(null).example('ORD-26-0091842'),
  referenceId: Joi.string().guid().allow(null),
  referenceType: Joi.string().valid('CONSULTATION', 'LAB_BOOKING').allow(null),
  status: Joi.string()
    .valid(...PAYMENT_STATUSES)
    .description(
      'PENDING → CAPTURED; FAILED = last attempt failed (retry allowed until expiresAt); CANCELLED (order closed) · EXPIRED · PARTIALLY_REFUNDED · REFUNDED',
    ),
  provider: Joi.string()
    .valid('RAZORPAY', 'MOCK', 'WALLET')
    .description('WALLET = paid in full from the FarmX wallet (no gateway order)'),
  amountPaise: Joi.number().integer().example(2782100),
  amount: Joi.string().example('27821.00'),
  currency: Joi.string().example('INR'),
  capturedPaise: Joi.number().integer(),
  refundedPaise: Joi.number().integer(),
  providerOrderId: Joi.string().allow(null).example('order_N8xYz12AbCd'),
  providerPaymentId: Joi.string().allow(null),
  method: Joi.string().allow(null).example('upi'),
  vpaMasked: Joi.string().allow(null).example('ve***@okhdfc'),
  cardLast4: Joi.string().allow(null),
  cardNetwork: Joi.string().allow(null),
  bank: Joi.string().allow(null),
  wallet: Joi.string().allow(null),
  expiresAt: Joi.date().iso(),
  capturedAt: Joi.date().iso().allow(null),
  failureCode: Joi.string().allow(null),
  failureReason: Joi.string().allow(null),
  attemptCount: Joi.number().integer(),
  amountMismatch: Joi.boolean().description('Captured amount differed from the order amount'),
  createdAt: Joi.date().iso(),
}).meta({ className: 'Payment' });

const example = {
  id: IDS.payment,
  paymentNo: 'TXN-261121-9F3A21C4',
  purpose: 'ORDER',
  orderId: IDS.order,
  orderNo: 'ORD-26-0091842',
  referenceId: null,
  referenceType: null,
  status: 'CAPTURED',
  provider: 'RAZORPAY',
  amountPaise: 2782100,
  amount: '27821.00',
  currency: 'INR',
  capturedPaise: 2782100,
  refundedPaise: 0,
  providerOrderId: 'order_N8xYz12AbCd',
  providerPaymentId: 'pay_N8xZ0q1W2e3R',
  method: 'upi',
  vpaMasked: 've***@okhdfc',
  cardLast4: null,
  cardNetwork: null,
  bank: null,
  wallet: null,
  expiresAt: '2026-11-21T09:30:00.000Z',
  capturedAt: '2026-11-21T09:02:41.000Z',
  failureCode: null,
  failureReason: null,
  attemptCount: 1,
  amountMismatch: false,
  createdAt: '2026-11-21T09:00:00.000Z',
};

export const PAYMENT_DOCS = {
  get: {
    tag: PAYMENTS_TAG,
    summary: 'Payment status ("Check Status Now")',
    description: 'Own payments only; any other id answers 404.',
    auth: AUTH_CUSTOMER,
    success: { status: 200, description: 'Payment', data: paymentSchema, example: ok(example) },
    errors: [404, 422],
  },
  verify: {
    tag: PAYMENTS_TAG,
    summary: 'Verify the gateway checkout result',
    description:
      'Send the Razorpay Checkout handler response. The server checks `signature` = HMAC-SHA256(`providerOrderId|providerPaymentId`, key secret) in constant time, then **re-reads the payment from the gateway** (the client is never trusted for status or amount). Idempotent: calling it again, or the webhook arriving first, gives the same result. A failed attempt answers 200 with status FAILED (pay again until `expiresAt`).',
    auth: AUTH_CUSTOMER,
    rateLimit: '20 per user per minute',
    requestExample: {
      providerOrderId: 'order_N8xYz12AbCd',
      providerPaymentId: 'pay_N8xZ0q1W2e3R',
      signature: '0f6e1c2b8a…64 hex chars',
    },
    success: {
      status: 200,
      description: 'Payment after verification',
      data: paymentSchema,
      example: ok(example),
    },
    errors: [400, 404, 422, 503],
    errorExamples: {
      400: [
        { message: 'Invalid payment signature', details: { reason: 'SIGNATURE_INVALID' } },
        {
          message: 'This payment was not found at the payment gateway',
          details: { reason: 'GATEWAY_PAYMENT_NOT_FOUND' },
        },
      ],
    },
  },
  refresh: {
    tag: PAYMENTS_TAG,
    summary: 'Refresh payment status from the gateway ("Check Status Now")',
    description:
      'Recovery after the checkout callback was lost (app closed, network drop, verify timeout): for an OPEN payment the server re-reads every attempt on its gateway order and applies it through the same idempotent path as verify / webhooks / the reconcile job (captured wins over failed; never double-applies). A closed payment is returned as stored. Own payments only; any other id answers 404.',
    auth: AUTH_CUSTOMER,
    rateLimit: '20 per user per minute',
    success: {
      status: 200,
      description: 'Payment after refresh',
      data: paymentSchema,
      example: ok(example),
    },
    errors: [404, 422, 429, 503],
  },
  mockSucceed: {
    tag: PAYMENTS_TAG,
    summary: 'MOCK: pay successfully (dev / test only)',
    description:
      'Exists only when `PAYMENT_PROVIDER=mock` (never in production). Simulates the buyer paying in the gateway checkout: returns exactly what Razorpay Checkout returns to the app (`providerOrderId`, `providerPaymentId`, `signature`) — send it to `POST /v1/payments/{id}/verify` — and also stores the signed `payment.captured` webhook, so both real paths run.',
    auth: AUTH_CUSTOMER,
    rateLimit: '20 per user per minute',
    requestExample: { method: 'upi' },
    success: { status: 200, description: 'Checkout callback' },
    errors: [404, 409, 422],
  },
  mockFail: {
    tag: PAYMENTS_TAG,
    summary: 'MOCK: fail the payment attempt (dev / test only)',
    description:
      'Exists only when `PAYMENT_PROVIDER=mock`. Simulates a declined attempt (stores the signed `payment.failed` webhook). The payment becomes FAILED; paying again is allowed until `expiresAt`.',
    auth: AUTH_CUSTOMER,
    rateLimit: '20 per user per minute',
    success: { status: 200, description: 'Gateway error callback' },
    errors: [404, 409, 422],
  },
  adminList: {
    tag: ADMIN_PAYMENTS_TAG,
    summary: 'List payments',
    description: 'Newest first. Filters: `status`, `orderId`, `userId`.',
    auth: AUTH_ADMIN,
    permission: 'payments.view',
    success: {
      status: 200,
      description: 'A page of payments, each with its `userId`',
      data: paymentSchema,
      paginated: true,
    },
    errors: [422],
  },
  adminStats: {
    tag: ADMIN_PAYMENTS_TAG,
    summary: 'Payment totals for a date range',
    description:
      'Payments created between two India days (both inclusive, at most 92 days apart): count and amount per status and per method (`UNKNOWN` = the buyer never chose one), captured and refunded paise.',
    auth: AUTH_ADMIN,
    permission: 'payments.view',
    success: {
      status: 200,
      description: 'Totals',
      data: Joi.object({
        from: Joi.string(),
        to: Joi.string(),
        total: Joi.number().integer(),
        byStatus: COUNT_AMOUNT.description('Per payment status'),
        byMethod: COUNT_AMOUNT.description('Per payment method'),
        capturedPaise: Joi.number().integer(),
        refundedPaise: Joi.number().integer(),
      }),
    },
    errors: [422],
  },
  adminMetrics: {
    tag: ADMIN_PAYMENTS_TAG,
    summary: 'Payment success by rail (#49) and UPI limit failures',
    description:
      'Gateway attempts first seen between two India days (both inclusive, at most 92 apart), each against the period of the same length just before; one attempt per gateway payment id. Success = captured (or later refunded) ÷ attempts that ended (captured or failed); attempts still open are left out. FarmX wallet debits are not a rail. `upiLimitFailures` = failed UPI attempts whose gateway code or reason mentions a limit. NEFT / RTGS bank transfers are not built. Cached 60 s, or 1 h for a range wholly in the past.',
    auth: AUTH_ADMIN,
    permission: 'payments.view',
    success: {
      status: 200,
      description: 'Metrics',
      data: Joi.object({
        from: Joi.string().example('2026-11-11'),
        to: Joi.string().example('2026-12-10'),
        previous: Joi.object({ from: Joi.string(), to: Joi.string() }),
        metrics: Joi.array().items(metricValueSchema),
        byRail: Joi.array().items(
          Joi.object({
            method: Joi.string().example('upi'),
            attempts: Joi.number().integer(),
            ok: Joi.number().integer(),
            failed: Joi.number().integer(),
            pct: Joi.number().allow(null).example(96.4),
          }),
        ),
        asOf: Joi.string().isoDate(),
      }).meta({ className: 'PaymentRailMetrics' }),
    },
    errors: [422],
  },
  adminGet: {
    tag: ADMIN_PAYMENTS_TAG,
    summary: 'Payment detail with attempts, refunds and webhooks',
    auth: AUTH_ADMIN,
    permission: 'payments.view',
    success: { status: 200, description: 'Payment detail' },
    errors: [404, 422],
  },
  reconcile: {
    tag: ADMIN_PAYMENTS_TAG,
    summary: 'Re-check a payment with the gateway now',
    description:
      'For "customer paid but the order still shows unpaid": re-reads every attempt of the gateway order and applies any capture or failure (idempotent). Audited.',
    auth: AUTH_ADMIN,
    permission: 'payments.reconcile',
    rateLimit: '60 writes per user per minute',
    success: { status: 200, description: 'Payment after the check', data: paymentSchema },
    errors: [404, 422, 503],
  },
} satisfies Record<string, RouteDocs>;
