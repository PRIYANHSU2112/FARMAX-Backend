import type { Logger } from '@farmx/common/logger';

import type { AdsConfig } from '../config/index.js';
import { type InternalTarget, callInternal } from './internal-http.js';

/** What the vendor portal needs to open the gateway checkout (payment-service CheckoutView). */
export interface PaymentCheckout {
  paymentId: string;
  paymentNo: string;
  status: string;
  provider: string;
  keyId: string;
  providerOrderId: string | null;
  amountPaise: number;
  amount: string;
  currency: string;
  expiresAt: string;
}

/** payment-service PaymentView (the fields ads-service reads). */
export interface PaymentState {
  id: string;
  referenceId: string | null;
  status: string;
  amountPaise: number;
  capturedPaise: number;
  failureCode: string | null;
}

/** The gateway checkout answer the vendor portal posts back (Razorpay handler fields). */
export interface VerifyInput {
  providerOrderId: string;
  providerPaymentId: string;
  signature: string;
}

/**
 * payment-service `/internal/payments/*` + `/internal/refunds/*` (D-73). Every write is idempotent
 * there (payment keyed by the ad_payments id, close by refund state), so one retry is safe.
 */
export class PaymentClient {
  private readonly target: InternalTarget;

  constructor(deps: { config: AdsConfig; logger: Logger }) {
    this.target = {
      service: 'payment-service',
      baseUrl: deps.config.PAYMENT_SERVICE_URL,
      token: deps.config.INTERNAL_SERVICE_TOKEN,
      logger: deps.logger,
    };
  }

  create(input: {
    referenceType: 'AD_BOOKING' | 'AD_TOPUP';
    referenceId: string;
    userId: string;
    amountPaise: number;
    expiresAt: Date;
  }): Promise<PaymentCheckout> {
    return callInternal(this.target, 'POST', '/internal/payments/ads', {
      ...input,
      currency: 'INR',
      expiresAt: input.expiresAt.toISOString(),
    });
  }

  /** Signature check + capture, as the vendor who started it (another user → 404). */
  verify(paymentId: string, userId: string, input: VerifyInput): Promise<PaymentState> {
    return callInternal(this.target, 'POST', `/internal/payments/${paymentId}/verify`, {
      ...input,
      userId,
    });
  }

  /** Dev / test only: payment-service answers 404 unless its provider is `mock`. */
  mockPay(paymentId: string, userId: string, outcome: 'succeed' | 'fail'): Promise<VerifyInput> {
    return callInternal(this.target, 'POST', `/internal/payments/${paymentId}/mock/${outcome}`, {
      userId,
    });
  }

  /** Re-reads the gateway for an open payment (lost-webhook guard). */
  liveStatus(paymentId: string): Promise<PaymentState> {
    return callInternal(this.target, 'GET', `/internal/payments/${paymentId}/live-status`);
  }

  /** A refused refund (FAILED_FINAL) → CLOSED, so no admin retry can pay it twice. */
  closeRefund(refundId: string, reason: string): Promise<{ status: string }> {
    return callInternal(this.target, 'POST', `/internal/refunds/${refundId}/close`, { reason });
  }
}
