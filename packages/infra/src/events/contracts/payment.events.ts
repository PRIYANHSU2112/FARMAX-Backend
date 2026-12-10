/**
 * Event contracts PUBLISHED by payment-service (D-37, D-45; docs/oms/06-events.md).
 * Consumers: order-service (paymentStatus, refund lifecycle), wallet-service (top-ups), vet-service
 * (vet fees, D-63), ads-service (ad bookings and ad-wallet top-ups, D-73), notifications (future).
 * Money is integer PAISE. Only masked instrument data; never card / bank details or secrets.
 */
import type { EventEnvelope } from '../envelope.js';

export const PAYMENT_EVENT_SOURCE = 'payment-service';

export const PAYMENT_EVENTS = {
  captured: 'payment.captured.v1',
  failed: 'payment.failed.v1',
  expired: 'payment.expired.v1',
  refundInitiated: 'payment.refund_initiated.v1',
  refundProcessed: 'payment.refund_processed.v1',
  refundFailed: 'payment.refund_failed.v1',
  topupCaptured: 'payment.topup_captured.v1',
  topupFailed: 'payment.topup_failed.v1',
  topupExpired: 'payment.topup_expired.v1',
  vetServiceCaptured: 'payment.vet_service_captured.v1',
  vetServiceFailed: 'payment.vet_service_failed.v1',
  vetServiceRefunded: 'payment.vet_service_refunded.v1',
  adsCaptured: 'payment.ads_captured.v1',
  adsFailed: 'payment.ads_failed.v1',
  adsRefunded: 'payment.ads_refunded.v1',
  payoutStatusChanged: 'payout.status_changed.v1',
  fundAccountStatusChanged: 'payout.fund_account_status_changed.v1',
} as const;

export type PaymentEventType = (typeof PAYMENT_EVENTS)[keyof typeof PAYMENT_EVENTS];

/** Money was captured. Sent once per payment, even if the order was already closed (R5). */
export interface PaymentCapturedV1 {
  paymentId: string;
  orderId: string;
  orderNo: string;
  /** What was actually captured (compare with the order total: mismatch → R8). */
  amountPaise: number;
  currency: string;
  /** The amount the payment was created for. */
  expectedPaise: number;
  method: string | null;
  providerPaymentId: string;
}

/** An attempt failed; the buyer may retry until the payment expires. */
export interface PaymentFailedV1 {
  paymentId: string;
  orderId: string;
  errorCode: string | null;
  errorReason: string | null;
}

/** Never paid before expiresAt (after a live gateway check). */
export interface PaymentExpiredV1 {
  paymentId: string;
  orderId: string;
}

/** The gateway accepted the refund (money not yet back with the buyer). */
export interface RefundInitiatedV1 {
  refundId: string;
  sourceRef: string;
  paymentId: string;
  orderId: string;
  amountPaise: number;
  providerRefundId: string;
  expectedBy: string;
}

/** The refund completed (bank reference when the gateway gives one). */
export interface RefundProcessedV1 {
  refundId: string;
  sourceRef: string;
  paymentId: string;
  orderId: string;
  amountPaise: number;
  arn: string | null;
  /** Payment totals after this refund. */
  refundedPaise: number;
  capturedPaise: number;
}

/** Retries are exhausted or the gateway refused for good: needs a person. */
export interface RefundFailedV1 {
  refundId: string;
  sourceRef: string;
  paymentId: string;
  orderId: string;
  amountPaise: number;
  reason: string;
}

// ── Wallet top-ups (purpose WALLET_TOPUP, D-54). Consumer: wallet-service. Never order events. ──

/** Money for a wallet top-up was captured (once per payment). wallet-service credits it. */
export interface PaymentTopupCapturedV1 {
  paymentId: string;
  paymentNo: string;
  /** The wallet-service top-up id (payment referenceId). */
  topupId: string;
  userId: string;
  /** Actually captured: this is what the wallet is credited with. */
  amountPaise: number;
  expectedPaise: number;
  currency: string;
  method: string | null;
  /** Masked instrument only. */
  bank: string | null;
  cardLast4: string | null;
  cardNetwork: string | null;
  vpaMasked: string | null;
  providerPaymentId: string;
}

/** A top-up attempt failed; the customer may retry until it expires. */
export interface PaymentTopupFailedV1 {
  paymentId: string;
  topupId: string;
  userId: string;
  errorCode: string | null;
  errorReason: string | null;
}

/** A top-up was not paid in time (after a live gateway check). */
export interface PaymentTopupExpiredV1 {
  paymentId: string;
  topupId: string;
  userId: string;
}

// ── vet-service fees (purpose VET_SERVICE, D-63). Consumer: vet-service. Never order events. ──

/** What a VET_SERVICE payment pays for (vet-service routes on it). */
export type VetPaymentReferenceType = 'CONSULTATION' | 'LAB_BOOKING';

/** A vet fee was captured (once per payment, even after the consult / booking timed out). */
export interface PaymentVetServiceCapturedV1 {
  paymentId: string;
  paymentNo: string;
  referenceType: VetPaymentReferenceType;
  /** The consultation / lab booking id (payment referenceId). */
  referenceId: string;
  userId: string;
  /** Actually captured (compare with expectedPaise). */
  amountPaise: number;
  expectedPaise: number;
  currency: string;
  method: string | null;
  providerPaymentId: string;
}

/**
 * An attempt failed (final = false: the farmer may retry) or the payment expired / was never
 * paid (final = true, after a live gateway check).
 */
export interface PaymentVetServiceFailedV1 {
  paymentId: string;
  referenceType: VetPaymentReferenceType;
  referenceId: string;
  userId: string;
  final: boolean;
  errorCode: string | null;
  errorReason: string | null;
}

/** Outcome of a vet.refund_requested.v1 (PROCESSED, or FAILED for good: needs a person). */
export interface PaymentVetServiceRefundedV1 {
  refundId: string;
  sourceRef: string;
  paymentId: string;
  referenceType: VetPaymentReferenceType;
  referenceId: string;
  amountPaise: number;
  status: 'PROCESSED' | 'FAILED';
  arn: string | null;
  reason: string | null;
}

// ── ads-service (purpose ADS, D-73). Consumer: ads-service. Same shapes as the vet events. ──

/** What an ADS payment pays for: the ads-service ad_payments row of a booking or a top-up. */
export type AdsPaymentReferenceType = 'AD_BOOKING' | 'AD_TOPUP';

type WithAdsReference<T> = Omit<T, 'referenceType'> & { referenceType: AdsPaymentReferenceType };

/** Captured (once per payment, even after the checkout window: ads-service decides). */
export type PaymentAdsCapturedV1 = WithAdsReference<PaymentVetServiceCapturedV1>;
/** An attempt failed (final = false) or the payment expired / was never paid (final = true). */
export type PaymentAdsFailedV1 = WithAdsReference<PaymentVetServiceFailedV1>;
/** Outcome of an ads.refund_requested.v1 (PROCESSED, or FAILED for good). */
export type PaymentAdsRefundedV1 = WithAdsReference<PaymentVetServiceRefundedV1>;

/** D-67: a payout moved (ranked: QUEUED < PROCESSING < PROCESSED / FAILED < REVERSED). */
export interface PayoutStatusChangedV1 {
  payoutId: string;
  sourceType: string;
  /** The caller's key, e.g. `lgx-stmt:{statementId}:{attempt}`. */
  sourceRef: string;
  status: 'QUEUED' | 'PROCESSING' | 'PROCESSED' | 'FAILED' | 'REVERSED';
  /** Provider reason (`low_balance` while QUEUED, failure text). */
  reason: string | null;
  utr: string | null;
  amountPaise: number;
  at: string;
}

/** D-67: a fund account's validation (penny drop + name match) finished. */
export interface FundAccountStatusChangedV1 {
  fundAccountId: string;
  ownerType: string;
  ownerId: string;
  status: 'VERIFIED' | 'FAILED';
  nameMatch: boolean | null;
  failureReason: string | null;
  at: string;
}

export interface PaymentEventMap {
  'payout.status_changed.v1': PayoutStatusChangedV1;
  'payout.fund_account_status_changed.v1': FundAccountStatusChangedV1;
  'payment.captured.v1': PaymentCapturedV1;
  'payment.failed.v1': PaymentFailedV1;
  'payment.expired.v1': PaymentExpiredV1;
  'payment.refund_initiated.v1': RefundInitiatedV1;
  'payment.refund_processed.v1': RefundProcessedV1;
  'payment.refund_failed.v1': RefundFailedV1;
  'payment.topup_captured.v1': PaymentTopupCapturedV1;
  'payment.topup_failed.v1': PaymentTopupFailedV1;
  'payment.topup_expired.v1': PaymentTopupExpiredV1;
  'payment.vet_service_captured.v1': PaymentVetServiceCapturedV1;
  'payment.vet_service_failed.v1': PaymentVetServiceFailedV1;
  'payment.vet_service_refunded.v1': PaymentVetServiceRefundedV1;
  'payment.ads_captured.v1': PaymentAdsCapturedV1;
  'payment.ads_failed.v1': PaymentAdsFailedV1;
  'payment.ads_refunded.v1': PaymentAdsRefundedV1;
}

export type PaymentEvent<T extends PaymentEventType = PaymentEventType> = EventEnvelope<
  T,
  PaymentEventMap[T]
>;
