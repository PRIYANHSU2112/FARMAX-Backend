import type { StatsRange } from '@farmx/common/stats';
export type PaymentStatus =
  | 'CREATED'
  | 'PENDING'
  | 'FAILED'
  | 'CAPTURED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'PARTIALLY_REFUNDED'
  | 'REFUNDED';

/** Statuses in which the buyer may still pay (same gateway order). */
export const OPEN_STATUSES: readonly PaymentStatus[] = ['CREATED', 'PENDING', 'FAILED'];
/** Money was taken (refunds may follow). */
export const CAPTURED_STATUSES: readonly PaymentStatus[] = [
  'CAPTURED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
];

/** Row shape inside the service (money in paise as bigint). */
export type PaymentPurpose = 'ORDER' | 'WALLET_TOPUP' | 'VET_SERVICE' | 'ADS';
/** VET_SERVICE (D-63) and ADS (D-73): what referenceId points at. */
export type PaymentReferenceType = 'CONSULTATION' | 'LAB_BOOKING' | 'AD_BOOKING' | 'AD_TOPUP';

export interface PaymentRow {
  id: string;
  paymentNo: string;
  purpose: PaymentPurpose;
  /** ORDER payments only (CHECK). */
  orderId: string | null;
  orderNo: string | null;
  /** WALLET_TOPUP: the wallet-service top-up id. VET_SERVICE: the consultation / lab booking id. */
  referenceId: string | null;
  referenceType: PaymentReferenceType | null;
  userId: string;
  amountPaise: bigint;
  currency: string;
  capturedPaise: bigint;
  refundedPaise: bigint;
  status: PaymentStatus;
  provider: 'RAZORPAY' | 'MOCK' | 'WALLET';
  providerOrderId: string | null;
  providerPaymentId: string | null;
  method: string | null;
  vpaMasked: string | null;
  cardLast4: string | null;
  cardNetwork: string | null;
  bank: string | null;
  wallet: string | null;
  expiresAt: Date;
  capturedAt: Date | null;
  failureCode: string | null;
  failureReason: string | null;
  cancelledAt: Date | null;
  expiredAt: Date | null;
  attemptCount: number;
  amountMismatch: boolean;
  /** The bank transfer of the gateway that brought it. */
  settlementId: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/** API view: paise as numbers + rupee strings (bigint never reaches JSON). */
export interface PaymentView {
  id: string;
  paymentNo: string;
  purpose: PaymentPurpose;
  orderId: string | null;
  orderNo: string | null;
  referenceId: string | null;
  referenceType: PaymentReferenceType | null;
  status: PaymentStatus;
  provider: 'RAZORPAY' | 'MOCK' | 'WALLET';
  amountPaise: number;
  amount: string;
  currency: string;
  capturedPaise: number;
  refundedPaise: number;
  providerOrderId: string | null;
  providerPaymentId: string | null;
  method: string | null;
  vpaMasked: string | null;
  cardLast4: string | null;
  cardNetwork: string | null;
  bank: string | null;
  wallet: string | null;
  expiresAt: Date;
  capturedAt: Date | null;
  failureCode: string | null;
  failureReason: string | null;
  attemptCount: number;
  amountMismatch: boolean;
  createdAt: Date;
}

/** Row of the admin list: the payment plus whose it is. */
export interface AdminPaymentView extends PaymentView {
  userId: string;
}

/** D-76 #49: gateway attempts of one method (`unknown` = none recorded). */
export interface RailRow {
  method: string;
  ok: number;
  failed: number;
  limitFailures: number;
}

/** D-84: a payment or refund the gateway has not settled yet. */
export interface UnsettledRow {
  id: string;
  /** TXN-… or RF-… */
  no: string;
  orderNo: string | null;
  purpose: PaymentPurpose;
  provider: 'RAZORPAY' | 'MOCK';
  /** pay_… or rfnd_… */
  entityId: string;
  method: string | null;
  amountPaise: bigint;
  at: Date;
}

export interface UnsettledTotal {
  count: number;
  amountPaise: bigint;
  oldestAt: Date | null;
  lateCount: number;
  latePaise: bigint;
}

/** One group of GET /admin/payments/stats. */
export interface PaymentGroup {
  status: PaymentStatus;
  /** null = the buyer never chose one. */
  method: string | null;
  count: number;
  amountPaise: number;
  capturedPaise: number;
  refundedPaise: number;
}

interface CountAmount {
  count: number;
  amountPaise: number;
}

/** GET /admin/payments/stats. Method `UNKNOWN` = not chosen yet. */
export interface PaymentStats extends StatsRange {
  total: number;
  byStatus: Partial<Record<PaymentStatus, CountAmount>>;
  byMethod: Record<string, CountAmount>;
  capturedPaise: number;
  refundedPaise: number;
}

/** What the app needs to open the gateway checkout. */
export interface CheckoutView {
  paymentId: string;
  paymentNo: string;
  status: PaymentStatus;
  provider: 'RAZORPAY' | 'MOCK' | 'WALLET';
  /** Public gateway key for the checkout SDK. */
  keyId: string;
  providerOrderId: string | null;
  amountPaise: number;
  amount: string;
  currency: string;
  expiresAt: Date;
}

export interface CreatePaymentInput {
  orderId: string;
  orderNo: string;
  userId: string;
  amountPaise: number;
  currency: string;
  /** End of the order's payment window. */
  expiresAt: string;
  /** ONLINE (gateway checkout, default) or WALLET (paid in full from the FarmX wallet, D-54). */
  method?: 'ONLINE' | 'WALLET';
}

/** wallet-service: the payment of one wallet top-up (idempotent per topupId). */
export interface CreateTopupPaymentInput {
  topupId: string;
  topupNo: string;
  userId: string;
  amountPaise: number;
  currency: string;
  /** End of the top-up payment window. */
  expiresAt: string;
}

/** vet-service (D-63): the payment of one consultation / lab booking fee (idempotent per referenceId). */
export interface CreateVetPaymentInput {
  referenceType: PaymentReferenceType;
  referenceId: string;
  userId: string;
  amountPaise: number;
  currency: string;
  /** End of the vet-service payment window. */
  expiresAt: string;
}

/** ads-service (D-73): the payment of one booking or ad-wallet top-up (idempotent per referenceId). */
export interface CreateAdsPaymentInput {
  referenceType: 'AD_BOOKING' | 'AD_TOPUP';
  /** The ads-service ad_payments id. */
  referenceId: string;
  /** The vendor user who pays. */
  userId: string;
  amountPaise: number;
  currency: string;
  /** End of the ads-service payment window. */
  expiresAt: string;
}

export interface VerifyInput {
  providerOrderId: string;
  providerPaymentId: string;
  signature: string;
}

export interface MockPayInput {
  method?: 'upi' | 'card' | 'netbanking';
}

export interface PaymentListQuery {
  cursor?: string;
  limit: number;
  status?: PaymentStatus;
  orderId?: string;
  userId?: string;
}

export interface AttemptView {
  id: string;
  providerPaymentId: string;
  status: string;
  method: string | null;
  errorCode: string | null;
  errorReason: string | null;
  source: string;
  createdAt: Date;
}

export const rupees = (paise: bigint | number): string => {
  const p = BigInt(paise);
  const sign = p < 0n ? '-' : '';
  const abs = p < 0n ? -p : p;
  return `${sign}${String(abs / 100n)}.${String(abs % 100n).padStart(2, '0')}`;
};

export const toPaymentView = (p: PaymentRow): PaymentView => ({
  id: p.id,
  paymentNo: p.paymentNo,
  purpose: p.purpose,
  orderId: p.orderId,
  orderNo: p.orderNo,
  referenceId: p.referenceId,
  referenceType: p.referenceType,
  status: p.status,
  provider: p.provider,
  amountPaise: Number(p.amountPaise),
  amount: rupees(p.amountPaise),
  currency: p.currency,
  capturedPaise: Number(p.capturedPaise),
  refundedPaise: Number(p.refundedPaise),
  providerOrderId: p.providerOrderId,
  providerPaymentId: p.providerPaymentId,
  method: p.method,
  vpaMasked: p.vpaMasked,
  cardLast4: p.cardLast4,
  cardNetwork: p.cardNetwork,
  bank: p.bank,
  wallet: p.wallet,
  expiresAt: p.expiresAt,
  capturedAt: p.capturedAt,
  failureCode: p.failureCode,
  failureReason: p.failureReason,
  attemptCount: p.attemptCount,
  amountMismatch: p.amountMismatch,
  createdAt: p.createdAt,
});
