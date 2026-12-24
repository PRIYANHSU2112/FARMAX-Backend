import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  ADVERTISER_HEADER,
  AUTH_VENDOR,
  MONEY_IDEMPOTENCY_HEADER,
  MONEY,
  VENDOR_ADS_TAG,
  ok,
} from '../../docs/shared.js';

export const checkoutSchema = Joi.object({
  adPaymentId: Joi.string().guid().description('Verify with this id'),
  paymentId: Joi.string().guid(),
  paymentNo: Joi.string(),
  status: Joi.string(),
  provider: Joi.string().valid('razorpay', 'mock'),
  keyId: Joi.string(),
  providerOrderId: Joi.string().allow(null),
  amountPaise: Joi.number().integer(),
  amount: MONEY,
  currency: Joi.string(),
  expiresAt: Joi.date().iso(),
}).meta({ className: 'AdCheckout' });

export const checkoutExample = {
  adPaymentId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9d01',
  paymentId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9d02',
  paymentNo: 'PAY-26-004211',
  status: 'PENDING',
  provider: 'razorpay',
  keyId: 'rzp_test_xxx',
  providerOrderId: 'order_PZ1x9y',
  amountPaise: 1_837_000,
  amount: '18370.00',
  currency: 'INR',
  expiresAt: '2026-12-07T06:25:00.000Z',
};

const topupSchema = Joi.object({
  id: Joi.string().guid(),
  amount: MONEY,
  status: Joi.string().valid('PENDING', 'CAPTURED', 'FAILED', 'RETURNED'),
  bonus: MONEY.description('Earned when captured (rate card)'),
  gst: MONEY.description(
    'GST inside the amount, charged now with a receipt voucher when the rate card says so (`gstOnTopUp`); else 0',
  ),
  expiresAt: Joi.date().iso(),
  checkout: checkoutSchema.allow(null),
}).meta({ className: 'AdTopup' });

const topup = {
  id: checkoutExample.adPaymentId,
  amount: '100000.00',
  status: 'PENDING',
  bonus: '5000.00',
  gst: '0.00',
  expiresAt: checkoutExample.expiresAt,
  checkout: { ...checkoutExample, amountPaise: 10_000_000, amount: '100000.00' },
};

const VERIFY_EXAMPLE = {
  providerOrderId: 'order_PZ1x9y',
  providerPaymentId: 'pay_PZ1xA2',
  signature: '9f2c…64 hex',
};

export const PAYMENT_DOCS = {
  startTopup: {
    tag: VENDOR_ADS_TAG,
    summary: 'Top up the ad wallet (Razorpay)',
    description:
      '₹1,000 – ₹1 crore. Opens a Razorpay checkout (15 min). A top-up is a deposit (no tax invoice: the invoice comes with each booking; with `gstOnTopUp` on the rate card its GST is charged now, with a receipt voucher, and not again at the booking). At or above the rate card bonus threshold (₹1,00,000) it earns the bonus (5 %) in the bonus bucket. 409 `WALLET_CLOSED`, `ADVERTISER_SUSPENDED`.',
    auth: AUTH_VENDOR,
    permission: 'vendor_ads.manage',
    rateLimit: '60 writes per user per minute',
    headers: { ...MONEY_IDEMPOTENCY_HEADER, ...ADVERTISER_HEADER },
    requestExample: { amount: '100000' },
    success: { status: 201, description: 'Checkout opened', data: topupSchema, example: ok(topup) },
    errors: [409, 422, 503],
  },
  verifyTopup: {
    tag: VENDOR_ADS_TAG,
    summary: 'Confirm a top-up (Razorpay answer)',
    description:
      'payment-service checks the signature and captures; the wallet is credited at once (the webhook later changes nothing). A capture after the wallet closed goes back to the card / UPI.',
    auth: AUTH_VENDOR,
    permission: 'vendor_ads.manage',
    headers: { ...MONEY_IDEMPOTENCY_HEADER, ...ADVERTISER_HEADER },
    requestExample: VERIFY_EXAMPLE,
    success: {
      status: 200,
      description: 'Top-up',
      data: topupSchema,
      example: ok({ ...topup, status: 'CAPTURED', checkout: null }),
    },
    errors: [404, 409, 422, 503],
  },
  mockPay: {
    tag: VENDOR_ADS_TAG,
    summary: 'DEV ONLY: pay a checkout with the mock gateway',
    description:
      'Not in production. With payment-service on the mock provider, returns what the Razorpay handler would post back; send it to the verify route. 404 on a real gateway.',
    auth: AUTH_VENDOR,
    permission: 'vendor_ads.manage',
    headers: ADVERTISER_HEADER,
    requestExample: { outcome: 'succeed' },
    success: {
      status: 200,
      description: 'Verify body',
      data: Joi.object({
        providerOrderId: Joi.string(),
        providerPaymentId: Joi.string(),
        signature: Joi.string(),
      }),
      example: ok(VERIFY_EXAMPLE),
    },
    errors: [404],
  },
} satisfies Record<string, RouteDocs>;
