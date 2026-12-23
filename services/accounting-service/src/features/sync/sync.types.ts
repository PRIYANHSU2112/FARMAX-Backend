import type { Upstream } from '../../adapters/upstreams.js';
import type { SyncContext } from './sync.context.js';

/** A row of an owner's change feed. */
export interface FeedRow {
  id: string;
  updatedAt: string;
}

/** One feed of another service and how its rows enter the books. `apply` may see a row again. */
export interface SyncSource<T extends FeedRow = FeedRow> {
  key: string;
  /** Name on the "Updated at" line and in Needs attention. */
  name: string;
  service: Upstream;
  path: string;
  /** Events that mean "something changed here" → how long to wait before reading (ms). */
  events?: Record<string, number>;
  /** What the row is called on the screen. */
  subject: (row: T) => string;
  apply: (ctx: SyncContext, row: T) => Promise<void>;
}

// ── rows as their owners send them (paise as numbers, dates as ISO text) ──

export interface TaxDocumentRow extends FeedRow {
  docType: 'TAX_INVOICE' | 'BILL_OF_SUPPLY' | 'CREDIT_NOTE';
  docNo: string;
  status: string;
  orderId: string;
  orderNo: string;
  shipmentId: string | null;
  originalDocId: string | null;
  userId: string;
  sellerGstin: string;
  buyerGstin: string | null;
  buyerName: string | null;
  placeOfSupply: string;
  supplyType: string;
  gstr1Section: string;
  reverseCharge: boolean;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  roundOffPaise: number;
  grandTotalPaise: number;
  idempotencyKey: string;
  reason: string | null;
  irn: string | null;
  ackNo: string | null;
  issuedAt: string;
  lines: {
    kind: string;
    variantId: string | null;
    sku: string | null;
    description: string;
    hsnSac: string;
    qty: number;
    gstRateBp: number;
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
    totalPaise: number;
  }[];
}

export interface ItemRow extends FeedRow {
  sku: string;
  name: string;
  hsnCode: string;
  gstRateBp: number;
  uqc: string | null;
  active: boolean;
}

export interface DispatchRow extends FeedRow {
  shipmentNo: string;
  orderId: string;
  warehouseId: string;
  invoiceDocNo: string | null;
  draftInvoiceNo: string | null;
  dispatchedAt: string;
}

export interface VendorRow extends FeedRow {
  code: string;
  name: string;
  gstin: string | null;
}

interface Amounts {
  grossPaise: number;
  commissionPaise: number;
  gstPaise: number;
  amountPaise: number;
}
export interface PayableRow extends FeedRow, Amounts {
  titleEventId: string;
  part: number;
  sourceId: string | null;
  kind: 'TRANSFER' | 'REVERSAL' | 'LOSS';
  vendorId: string;
  warehouseId: string | null;
  refNo: string | null;
  qty: number;
  status: string;
  occurredAt: string | null;
  accruedAt: string;
  dueAt: string | null;
  /** The whole title event: the sums of all its parts. */
  title: (Amounts & { qty: number }) | null;
}

export interface CaptureRow extends FeedRow {
  paymentNo: string;
  purpose: 'ORDER' | 'WALLET_TOPUP' | 'VET_SERVICE' | 'ADS';
  orderId: string | null;
  orderNo: string | null;
  referenceId: string | null;
  referenceType: string | null;
  userId: string;
  capturedPaise: number;
  status: string;
  provider: 'RAZORPAY' | 'MOCK' | 'WALLET';
  providerPaymentId: string | null;
  method: string | null;
  capturedAt: string | null;
}

export interface RefundRow extends FeedRow {
  refundNo: string;
  paymentId: string;
  orderId: string | null;
  referenceId: string | null;
  referenceType: string | null;
  amountPaise: number;
  reason: string | null;
  providerRefundId: string | null;
  processedAt: string | null;
  payment: Pick<CaptureRow, 'provider' | 'purpose' | 'userId' | 'orderNo' | 'paymentNo'> | null;
}

/** A vendor-owned lot priced before its shipment leaves. */
export interface DraftPurchase extends Amounts {
  allocationId: string;
  vendorId: string;
  sku: string | null;
  qty: number;
  atDispatch: boolean;
}
