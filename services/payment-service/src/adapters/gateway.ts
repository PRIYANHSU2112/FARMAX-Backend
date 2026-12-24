import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The payment gateway port (D-37). payment-service is the ONLY FarmX code that talks to a gateway;
 * everything else goes through this interface (RazorpayGateway in prod, MockGateway in dev/test).
 * Amounts are integer paise.
 */

export type GatewayPaymentStatus = 'created' | 'authorized' | 'captured' | 'refunded' | 'failed';
export type GatewayRefundStatus = 'pending' | 'processed' | 'failed';

export interface GatewayPayment {
  id: string;
  orderId: string | null;
  amountPaise: number;
  currency: string;
  status: GatewayPaymentStatus;
  method: string | null;
  /** Masked before it is stored (see maskVpa). */
  vpa: string | null;
  cardLast4: string | null;
  cardNetwork: string | null;
  bank: string | null;
  wallet: string | null;
  errorCode: string | null;
  errorReason: string | null;
}

export interface GatewayRefund {
  id: string;
  paymentId: string;
  amountPaise: number;
  status: GatewayRefundStatus;
  arn: string | null;
  /** Our refund id (sent as notes.refundId) — used to adopt a refund after a crash. */
  refundId: string | null;
}

/** One bank transfer of the gateway to FarmX (D-84). */
export interface GatewaySettlement {
  id: string;
  status: 'CREATED' | 'PROCESSED' | 'FAILED';
  amountPaise: number;
  utr: string | null;
  at: Date;
}

/** What a settlement is made of: payments, refunds, disputes … */
export interface GatewaySettlementLine {
  /** pay_… · rfnd_… · adj_… */
  entityId: string;
  type: string;
  /** + came from the customer, − went back. */
  grossPaise: number;
  /** Charges without GST, and the GST on them. */
  feePaise: number;
  taxPaise: number;
  at: Date;
  method: string | null;
  description: string | null;
  disputeId: string | null;
}

/**
 * One row of a gateway report, whose "fee" column holds GST or not depending on the report. The charge
 * is therefore what is missing between the amount and what was really credited or debited.
 */
export const settlementLine = (r: {
  entityId: string;
  type: string;
  amountPaise: number;
  debitPaise: number;
  creditPaise: number;
  taxPaise: number;
  at: Date;
  method: string | null;
  description: string | null;
  disputeId: string | null;
}): GatewaySettlementLine => {
  const net = r.creditPaise - r.debitPaise;
  const minus = r.type === 'refund' || (r.type !== 'payment' && net < 0);
  const grossPaise = minus ? -r.amountPaise : r.amountPaise;
  return {
    entityId: r.entityId,
    type: r.type,
    grossPaise,
    feePaise: grossPaise - net - r.taxPaise,
    taxPaise: r.taxPaise,
    at: r.at,
    method: r.method,
    description: r.description,
    disputeId: r.disputeId,
  };
};

/** A gateway call failed. `retryable` = network / timeout / 5xx / 429 (try again later). */
export class GatewayError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export interface PaymentGateway {
  readonly name: 'RAZORPAY' | 'MOCK';
  /** Public key the app passes to the gateway checkout SDK. */
  readonly keyId: string;
  createOrder(input: {
    amountPaise: number;
    currency: string;
    receipt: string;
    notes: Record<string, string>;
  }): Promise<{ id: string }>;
  /** Checkout callback: HMAC_SHA256(orderId + "|" + paymentId, key secret). */
  verifyCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean;
  /** Webhook: HMAC_SHA256(raw body, webhook secret). */
  verifyWebhookSignature(rawBody: Buffer, signature: string): boolean;
  fetchPayment(paymentId: string): Promise<GatewayPayment>;
  fetchOrderPayments(orderId: string): Promise<GatewayPayment[]>;
  refund(input: {
    paymentId: string;
    amountPaise: number;
    refundId: string;
    receipt: string;
  }): Promise<GatewayRefund>;
  fetchRefund(paymentId: string, providerRefundId: string): Promise<GatewayRefund>;
  listRefunds(paymentId: string): Promise<GatewayRefund[]>;
  /** Settlements made between two moments, oldest first. */
  settlements(from: Date, to: Date): Promise<GatewaySettlement[]>;
  /** What the settlements of one day (IST, `YYYY-MM-DD`) are made of, per settlement id. */
  settlementLines(day: string): Promise<Map<string, GatewaySettlementLine[]>>;
}

export const hmacHex = (secret: string, data: string | Buffer): string =>
  createHmac('sha256', secret).update(data).digest('hex');

/** Constant-time compare of two hex signatures (no early exit, no length leak beyond length). */
export const safeEqualHex = (expected: string, given: string): boolean => {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
};

/** "venkatesh.r@okhdfc" → "ve***@okhdfc" (never store a full VPA). */
export const maskVpa = (vpa: string | null): string | null => {
  if (vpa === null) return null;
  const at = vpa.indexOf('@');
  if (at < 0) return '***';
  return `${vpa.slice(0, Math.min(2, at))}***${vpa.slice(at)}`.slice(0, 80);
};
