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
  /** KEPT = units that did not reach the buyer, and the vendor does not pay for it: a cost, no payable. */
  kind: 'TRANSFER' | 'REVERSAL' | 'LOSS' | 'KEPT';
  /** Who pays for a LOSS or for KEPT units; BUYER = delivered after all. */
  borneBy: 'FARMX' | 'LOGISTICS' | 'VENDOR' | 'BUYER' | null;
  vendorId: string;
  warehouseId: string | null;
  refNo: string | null;
  qty: number;
  status: string;
  occurredAt: string | null;
  accruedAt: string;
  dueAt: string | null;
  /** TDS taken when the goods left; null = taken at payment, or none. */
  tdsPaise: number | null;
  /** The whole title event: the sums of all its parts. */
  title: (Amounts & { qty: number; tdsPaise: number | null }) | null;
}

/** What FarmX bought from a vendor on one day; negative amounts = goods of earlier days came back. */
export interface VendorBillRow extends FeedRow {
  billNo: string;
  vendorId: string;
  /** '' = not known. */
  buyerGstin: string;
  billDate: string;
  kind: 'INVOICE' | 'CREDIT_NOTE';
  status: string;
  units: number;
  valuePaise: number;
  gstPaise: number;
  /** The vendor's own tax invoice for it. */
  invoice: { number: string; invoiceDate: string; status: string; amountPaise: number } | null;
  lines: {
    variantId: string | null;
    sku: string | null;
    productName: string | null;
    hsnCode: string | null;
    gstBps: number;
    units: number;
    valuePaise: number;
    gstPaise: number;
  }[];
}

export interface VendorRunRow extends FeedRow {
  runNo: string;
  vendorId: string;
  grossPaise: number;
  gstPaise: number;
  gstHeldPaise: number;
  gstReleasedPaise: number;
  deductionsPaise: number;
  tdsPaise: number;
  /** The part of `tdsPaise` that was not taken when the goods left. */
  tdsAtPaymentPaise: number;
  /** More than one = the bank returned the ones before. */
  payments: {
    id: string;
    attempt: number;
    utr: string;
    paidAt: string;
    amountPaise: number;
    last4: string | null;
  }[];
  returns: { id: string; returnNo: string; paymentId: string; returnedAt: string }[];
}

export interface VendorDeductionRow extends FeedRow {
  dedNo: string;
  vendorId: string;
  kind: string;
  sourceNo: string | null;
  amountPaise: number;
  reason: string;
  status: string;
  decidedAt: string | null;
}

/** Whose ad money it is: the vendor behind the advertiser, when it is linked to one. */
export interface Advertiser {
  advertiserId: string;
  vendorId: string | null;
  name: string;
  gstin: string | null;
}

/** An ad invoice, its credit note, or the GST voucher of wallet money (`updatedAt` = issued at). */
export interface AdDocumentRow extends FeedRow, Advertiser {
  number: string;
  kind: 'INVOICE' | 'CREDIT_NOTE' | 'RECEIPT_VOUCHER' | 'REFUND_VOUCHER';
  placeOfSupply: string;
  sac: string;
  lines: { label: string; quantity: number; amountPaise: number }[];
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
  /** The part of its GST that was paid with the top-up. */
  advanceTaxPaise: number;
  reason: string | null;
  bookingNo: string | null;
  /** The invoice a credit note lowers. */
  invoiceId: string | null;
  /** The booking was over: its money is income already. */
  afterEnd: boolean;
}

/** Card money for ads (`gatewayPaymentId` = the id in payment-service). */
export interface AdPaymentRow extends FeedRow, Advertiser {
  gatewayPaymentId: string;
  kind: 'BOOKING' | 'TOPUP';
  amountPaise: number;
  bookingNo: string | null;
}
export interface AdRefundRow extends FeedRow, Advertiser {
  gatewayRefundId: string;
  amountPaise: number;
  reason: string | null;
  bookingNo: string | null;
}
/** Wallet money paid back by bank transfer, with the GST inside. */
export interface AdPayoutRow extends FeedRow, Advertiser {
  adjustmentNo: string;
  amountPaise: number;
  taxPaise: number;
  utr: string | null;
}
export interface AdBookingRow extends FeedRow, Advertiser {
  bookingNo: string;
  endedAt: string | null;
  days: { day: string; paise: number }[];
  /** After the end: what is left of the money, e.g. kept on a late cancellation. */
  restPaise: number;
}

/** A consultation or lab booking (vet-service). */
export interface ServiceRow extends FeedRow {
  no: string;
  farmerUserId: string;
  /** null = free with the membership. */
  paymentId: string | null;
  providerId: string | null;
  providerName: string | null;
  /** FarmX staff: no fee is owed to them. */
  inHouse: boolean;
  feePaise: number;
  /** Decided, perhaps still on its way to the farmer. */
  refundPaise: number;
  done: boolean;
  closed: boolean;
  doneAt: string | null;
}

/** Wallet money without a payment behind it. */
export interface WalletEntryRow extends FeedRow {
  journalNo: string;
  kind: 'POINTS_CONVERSION' | 'ADJUSTMENT_CREDIT' | 'ADJUSTMENT_DEBIT' | 'REVERSAL';
  userId: string;
  amountPaise: number;
  title: string;
}

/** An approved day of a driver. What was carried over stays in the driver's balance. */
export interface DriverStatementRow extends FeedRow {
  statementNo: string;
  date: string;
  status: string;
  driverId: string;
  driverName: string | null;
  warehouseId: string | null;
  lines: { label: string; qty: number; amountPaise: number }[];
  adjustmentsPaise: number;
  earnedPaise: number;
  tdsPaise: number;
  tdsSection: string | null;
  payablePaise: number;
  /** More than one = the bank returned the ones before. */
  payments: {
    attempt: number;
    amountPaise: number;
    utr: string | null;
    method: string;
    paidAt: string;
    returnedOn: string | null;
    returnReference: string | null;
  }[];
}

/** `owned` = FarmX's own goods; what a vendor owns enters the books when it is sold. */
export interface SupplierInvoiceRow extends FeedRow {
  docNo: string;
  vendorId: string;
  vendorName: string | null;
  vendorGstin: string | null;
  warehouseId: string;
  invoiceNo: string;
  invoiceDate: string;
  grnNos: string[];
  taxPaise: number;
  lines: {
    variantId: string;
    sku: string | null;
    name: string | null;
    qty: number;
    amountPaise: number;
    owned: boolean;
  }[];
}
export interface DebitNoteRow extends FeedRow {
  dnNo: string;
  vendorId: string;
  vendorName: string | null;
  vendorGstin: string | null;
  warehouseId: string;
  reason: string | null;
  decidedAt: string;
  lines: {
    kind: string;
    variantId: string | null;
    description: string;
    qty: number;
    gstRateBp: number;
    amountPaise: number;
    taxPaise: number;
    owned: boolean;
  }[];
}
/** The locked value of FarmX's own stock at the end of a month. */
export interface ValuationRow extends FeedRow {
  period: string;
  method: string;
  warehouses: {
    warehouseId: string;
    units: number;
    unitsWithoutCost: number;
    valuePaise: number;
  }[];
}
/** Goods sent to a warehouse with another GSTIN, on a tax invoice. */
export interface TransferInvoiceRow extends FeedRow {
  docNo: string;
  trNo: string;
  sourceWarehouseId: string;
  destWarehouseId: string;
  sourceGstin: string;
  destGstin: string;
  valuePaise: number;
  taxPaise: number;
  issuedAt: string;
  ewayNo: string | null;
}
/** Own goods that are gone, or (CLAIM) goods the logistics partner must pay for. */
export interface StockLossRow extends FeedRow {
  kind: 'LOSS' | 'CLAIM';
  no: string | null;
  reason: string | null;
  warehouseId: string;
  borneBy: 'FARMX' | 'LOGISTICS';
  lines: {
    variantId: string;
    sku: string | null;
    qty: number;
    unitCostPaise: number;
    gstRateBp: number;
  }[];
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

/** A bank transfer of the gateway. Payments came in (plus), refunds and disputes went out (minus). */
export interface SettlementRow extends FeedRow {
  provider: string;
  providerSettlementId: string;
  status: 'CREATED' | 'PROCESSED' | 'FAILED';
  amountPaise: number;
  utr: string | null;
  settledAt: string;
  paymentsPaise: number;
  paymentsCount: number;
  refundsPaise: number;
  refundsCount: number;
  otherPaise: number;
  otherCount: number;
  feePaise: number;
  taxPaise: number;
  source: 'API' | 'FILE';
}
interface Unsettled {
  count: number;
  amountPaise: number;
  oldestAt: string | null;
  lateCount: number;
  latePaise: number;
}
/** Where the customers' money is, as payment-service knows it. */
export interface GatewaySummary {
  provider: string;
  lateAfterDays: number;
  payments: Unsettled;
  refunds: Unsettled;
  /** Reported and not in the bank yet; booked = our payments less refunds inside. */
  onTheWay: { count: number; amountPaise: number; bookedPaise: number };
  /** Promised to customers, not with them yet. */
  refundsOwed: { count: number; amountPaise: number };
}
export interface UnmatchedSettlementLine {
  id: string;
  settlementNo: string;
  settledAt: string;
  entityId: string;
  type: string;
  grossPaise: number;
  /** null = not a payment or refund of ours. */
  expectedPaise: number | null;
  description: string | null;
  disputeId: string | null;
}
export interface GatewayAttention {
  unmatched: UnmatchedSettlementLine[];
  failed: SettlementRow[];
}

/** A person of the staff, as auth-service knows them. */
export interface StaffRow {
  id: string;
  fullName: string;
  email: string | null;
  status: string;
  lastLoginAt: string | null;
  mfa: boolean;
}

/** Invoiced shipments of a warehouse that have not left (warehouse-service). */
export interface MonthEndNode {
  warehouseId: string;
  warehouseName: string;
  month: string;
  lastDay: boolean;
  paused: boolean;
  voiding: boolean;
  cutoff: string;
  shipments: {
    id: string;
    shipmentNo: string;
    orderId: string;
    warehouseId: string;
    invoiceDocNo: string;
    invoiceIssuedAt: string;
    invoiceMonth: string | null;
    late: boolean;
  }[];
}
export interface MonthEndResult {
  voided: number;
  failed: { shipmentId: string; shipmentNo: string; warehouseId: string; error: string }[];
}

/** A vendor-owned lot priced before its shipment leaves. */
export interface DraftPurchase extends Amounts {
  allocationId: string;
  vendorId: string;
  sku: string | null;
  qty: number;
  atDispatch: boolean;
}
