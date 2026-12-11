/**
 * Event contracts PUBLISHED by ads-service (D-73; docs/ads). Ids and amounts only, never PII.
 * Money is integer PAISE. Consumers: notification-service; payment-service (refund_requested);
 * order-service (attribution_changed, D-76 GMV by channel).
 */
import type { EventEnvelope } from '../envelope.js';
import type { AdsPaymentReferenceType } from './payment.events.js';

export const ADS_EVENT_SOURCE = 'ads-service';

export const ADS_EVENTS = {
  bookingStatusChanged: 'ads.booking_status_changed.v1',
  holdExpiring: 'ads.hold_expiring.v1',
  reviewSlaBreached: 'ads.review_sla_breached.v1',
  licenceExpiring: 'ads.licence_expiring.v1',
  adjustmentStatusChanged: 'ads.adjustment_status_changed.v1',
  reportReady: 'ads.report_ready.v1',
  refundRequested: 'ads.refund_requested.v1',
  attributionChanged: 'ads.attribution_changed.v1',
} as const;

export type AdsEventType = (typeof ADS_EVENTS)[keyof typeof ADS_EVENTS];

/** A booking moved through its state machine (one event per transition, in its transaction). */
export interface AdsBookingStatusChangedV1 {
  bookingId: string;
  /** AD-26-0318 */
  bookingNo: string;
  advertiserId: string;
  placementCode: string;
  from: string | null;
  to: string;
  /** Return / reject codes (CV-01…) or a pause cause; empty when none. */
  codes: string[];
  /** Review gate that decided (AUTHORIZATION · VALIDATION · CLINICAL), else null. */
  gate: string | null;
}

/** A seat hold ends in a few minutes and the booking is not paid yet. */
export interface AdsHoldExpiringV1 {
  bookingId: string;
  bookingNo: string;
  advertiserId: string;
  holdExpiresAt: string;
}

/** A review passed its working-time SLA without a decision (staff alert). */
export interface AdsReviewSlaBreachedV1 {
  bookingId: string;
  bookingNo: string;
  gate: 'AUTHORIZATION' | 'VALIDATION' | 'CLINICAL';
  slaDueAt: string;
}

/** An advertiser licence expires in 90 / 60 / 30 days, or has expired (daysLeft ≤ 0). */
export interface AdsLicenceExpiringV1 {
  advertiserId: string;
  licenceType: string;
  expiresOn: string;
  daysLeft: number;
}

/** A credit / make-good / wallet refund request changed status. */
export interface AdsAdjustmentStatusChangedV1 {
  adjustmentId: string;
  adjustmentNo: string;
  advertiserId: string;
  kind: 'CREDIT' | 'MAKE_GOOD' | 'WALLET_REFUND';
  from: string | null;
  to: string;
  amountPaise: number;
}

/** A scheduled performance report is ready to download (link only, never the file). */
export interface AdsReportReadyV1 {
  scheduleId: string;
  advertiserId: string;
  userId: string;
  /** `YYYY-MM-DD..YYYY-MM-DD` */
  period: string;
  format: 'xlsx' | 'pdf';
}

/**
 * Refund a captured ADS payment to its original source (gate rejection, late capture that cannot
 * apply, under-delivery or a manual credit). `sourceRef` (`ads:<sourceRefundId>`) is unique, so a
 * redelivered event never refunds twice. The outcome comes back as payment.ads_refunded.v1.
 */
export interface AdsRefundRequestedV1 {
  sourceRef: string;
  /** payment-service payment id. */
  paymentId: string;
  referenceType: AdsPaymentReferenceType;
  /** The ads-service ad_payments id (the payment's referenceId). */
  referenceId: string;
  amountPaise: number;
  reason: string;
  /** null = a system decision. */
  requestedBy: string | null;
}

/**
 * The full set of an order's ad / lead attributions after a change (attributed at payment, or a
 * line reversed by a cancellation). A snapshot, so consumers replace the order's rows: the newest
 * occurredAt wins and a redelivered or older event changes nothing.
 */
export interface AdsAttributionChangedV1 {
  orderId: string;
  lines: { variantId: string; kind: 'AD' | 'LEAD'; quantity: number; reversed: boolean }[];
}

export interface AdsEventMap {
  'ads.booking_status_changed.v1': AdsBookingStatusChangedV1;
  'ads.hold_expiring.v1': AdsHoldExpiringV1;
  'ads.review_sla_breached.v1': AdsReviewSlaBreachedV1;
  'ads.licence_expiring.v1': AdsLicenceExpiringV1;
  'ads.adjustment_status_changed.v1': AdsAdjustmentStatusChangedV1;
  'ads.report_ready.v1': AdsReportReadyV1;
  'ads.refund_requested.v1': AdsRefundRequestedV1;
  'ads.attribution_changed.v1': AdsAttributionChangedV1;
}

export type AdsEvent<T extends AdsEventType = AdsEventType> = EventEnvelope<T, AdsEventMap[T]>;
