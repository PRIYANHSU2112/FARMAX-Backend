import { monthQuery } from '@farmx/common/metrics';
import { statsQuery } from '@farmx/common/stats';
import Joi from 'joi';

import { ID, PAGE, idParams } from '../../middleware/http.js';
import { irnBody } from '../invoices/index.js';

export const checkoutSchema = {
  body: Joi.object({
    farmId: ID.required(),
    addressId: ID.required(),
    /** `cartVersion` from the cart the buyer reviewed (stale → 409 CART_CHANGED). */
    cartVersion: Joi.number().integer().min(0).required(),
    billToGst: Joi.boolean().default(false),
    /** WALLET = pay the whole order from the FarmX wallet (no split with the gateway). */
    paymentMethod: Joi.string().valid('ONLINE', 'WALLET').default('ONLINE'),
    /** Buyer's own purchase-order reference (B2B, optional; D-57 §6a). */
    customerPoRef: Joi.string()
      .trim()
      .max(40)
      .pattern(/^[A-Za-z0-9][A-Za-z0-9/_. -]*$/)
      .allow(null, ''),
    /** D-72: `finalPayable` of the bill the buyer reviewed; send it always (stale → 409 TOTAL_CHANGED). */
    expectedTotal: Joi.string()
      .pattern(/^\d{1,12}(\.\d{1,2})?$/)
      .description(
        'D-72: the bill total the buyer saw; a different total → 409 TOTAL_CHANGED. D-80: required while the delivery fee engine is on (missing → 422).',
      ),
  }),
};

export const listOrdersSchema = {
  querystring: Joi.object({
    ...PAGE,
    tab: Joi.string().valid('active', 'completed', 'cancelled').default('active'),
  }),
};

export const orderIdSchema = idParams;

export const statusesSchema = {
  querystring: Joi.object({
    ids: Joi.string()
      .pattern(/^[0-9a-fA-F-]{36}(,[0-9a-fA-F-]{36}){0,199}$/)
      .required(),
  }),
};

// ── Cancellation (buyer + staff) ──

export const BUYER_CANCEL_REASONS = [
  'ORDERED_BY_MISTAKE',
  'FLOCK_DELAYED',
  'LOWER_PRICE',
  'VET_ADVISED',
  'OTHER',
] as const;
export const STAFF_CANCEL_REASONS = [
  'CUSTOMER_REQUEST',
  'DUPLICATE_ORDER',
  'PRICE_ERROR',
  'SUSPECTED_FRAUD',
  'NOT_SERVICEABLE',
  'OTHER',
] as const;
export const REJECT_REASONS = [
  'OUT_OF_STOCK_PHYSICAL',
  'PRICE_ERROR',
  'SUSPECTED_FRAUD',
  'NOT_SERVICEABLE',
  'RX_INVALID',
  'AMOUNT_MISMATCH',
  'OTHER',
] as const;

const CANCEL_LINES = Joi.array()
  .items(
    Joi.object({
      variantId: ID.required(),
      qty: Joi.number().integer().min(1).max(100_000).required(),
    }),
  )
  .max(200)
  .unique('variantId');
const STAFF_REASON = Joi.string().trim().min(10).max(500);
const VERSION = Joi.number().integer().min(0);

export const quoteSchema = { ...idParams, body: Joi.object({ lines: CANCEL_LINES }).default({}) };

export const buyerCancelSchema = {
  ...idParams,
  body: Joi.object({
    lines: CANCEL_LINES,
    reasonCode: Joi.string()
      .valid(...BUYER_CANCEL_REASONS)
      .required(),
    note: Joi.string().trim().max(500),
  }),
};

// ── Admin ──

const STATUS = [
  'PENDING_ADMIN_CONFIRMATION',
  'CONFIRMED',
  'IN_FULFILMENT',
  'PARTIALLY_DELIVERED',
  'DELIVERED',
  'COMPLETED',
  'REJECTED',
  'CANCELLED',
  'FAILED',
] as const;
const PAYMENT = ['PENDING', 'FAILED', 'PAID', 'EXPIRED', 'PARTIALLY_REFUNDED', 'REFUNDED'] as const;
const STOCK = [
  'PENDING',
  'RESERVED',
  'COMMITTED',
  'RELEASE_REQUESTED',
  'RELEASED',
  'FAILED',
  'REJECTED',
] as const;
const REFUND = [
  'NONE',
  'REQUESTED',
  'IN_PROGRESS',
  'COMPLETED',
  'PARTIALLY_COMPLETED',
  'ACTION_REQUIRED',
] as const;

export const adminListSchema = {
  querystring: Joi.object({
    ...PAGE,
    status: Joi.string().valid(...STATUS),
    paymentStatus: Joi.string().valid(...PAYMENT),
    stockStatus: Joi.string().valid(...STOCK),
    refundStatus: Joi.string().valid(...REFUND),
    orderNo: Joi.string().trim().max(20),
    farmId: ID,
    userId: ID,
    placedFrom: Joi.date().iso(),
    placedTo: Joi.date().iso(),
    priceVerified: Joi.boolean().description(
      'K1 drill: false = a line was not charged its published price',
    ),
    inGmv: Joi.boolean()
      .valid(true)
      .description('true = only orders counted in GMV (paid, not rejected / cancelled / failed)'),
    channel: Joi.string()
      .valid('APP', 'WEB', 'ASSISTED')
      .description('K9 drill: ASSISTED = placed by staff'),
    pharma: Joi.boolean()
      .valid(true)
      .description(
        'K4 drill: orders with a prescription-only line or a line in the pharma categories',
      ),
  }),
};

export const salesReportSchema = { querystring: statsQuery() };
export const growthSchema = { querystring: monthQuery() };
const MONTH = Joi.string().pattern(/^\d{4}-(0[1-9]|1[0-2])$/);
export const farmRowsSchema = {
  querystring: monthQuery({
    cohort: MONTH.description('Only farms whose first order was in this month'),
    cursor: Joi.string()
      .pattern(/^\d{1,12}(\.\d{1,2})?_[0-9a-f-]{36}$/)
      .description('nextCursor of the previous page'),
    limit: Joi.number().integer().min(1).max(100).default(50),
  }),
};
export const noQuerySchema = { querystring: Joi.object({}) };

export const exceptionsSchema = {
  querystring: Joi.object({
    type: Joi.string()
      .valid('refund_failed', 'stock_release_pending', 'amount_mismatch', 'late_payment')
      .required(),
  }),
};

export const confirmSchema = {
  ...idParams,
  body: Joi.object({ expectedVersion: VERSION.required(), note: Joi.string().trim().max(500) }),
};

export const rejectSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    reasonCode: Joi.string()
      .valid(...REJECT_REASONS)
      .required(),
    reason: STAFF_REASON.required(),
  }),
};

export const bulkConfirmSchema = {
  body: Joi.object({
    orderIds: Joi.array().items(ID.required()).min(1).max(200).unique().required(),
  }),
};

export const adminCancelSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: VERSION.required(),
    lines: CANCEL_LINES,
    reasonCode: Joi.string()
      .valid(...STAFF_CANCEL_REASONS)
      .required(),
    note: STAFF_REASON.required(),
  }),
};

export const noteSchema = {
  ...idParams,
  body: Joi.object({ body: Joi.string().trim().min(2).max(2000).required() }),
};

const refundParams = Joi.object({ id: ID.required(), refundId: ID.required() });
export const refundRetrySchema = {
  params: refundParams,
  body: Joi.object({ reason: STAFF_REASON.required() }),
};
export const refundOfflineSchema = {
  params: refundParams,
  body: Joi.object({
    reason: STAFF_REASON.required(),
    bankReference: Joi.string().trim().min(4).max(80).required(),
  }),
};

/** Internal (warehouse W3.10 prepaid settlement): refund of units not delivered. */
/** D-61 internal: issue the shipment's invoice before gate-out (lines = order line + packed qty). */
export const shipmentInvoiceSchema = {
  params: Joi.object({ id: ID.required(), shipmentId: ID.required() }),
  body: Joi.object({
    lines: Joi.array()
      .items(
        Joi.object({
          lineNo: Joi.number().integer().min(1).required(),
          qty: Joi.number().integer().min(1).max(1_000_000).required(),
        }),
      )
      .min(1)
      .max(200)
      .unique('lineNo')
      .required(),
    /** The warehouse's own hash of the lines: must match ours (same algorithm both sides). */
    linesHash: Joi.string()
      .pattern(/^[0-9a-f]{16}$/)
      .required(),
    by: ID.allow(null).default(null),
    /** D-80 phase 7: the warehouse the goods leave from = seller state and GSTIN of the invoice. */
    shipFrom: Joi.object({
      warehouseCode: Joi.string().max(20).required(),
      stateCode: Joi.string()
        .pattern(/^\d{2}$/)
        .required(),
      gstin: Joi.string().length(15).allow(null).required(),
      address: Joi.string().max(300).required(),
    }),
  }),
};

/** D-84 month end: void only, and only while it is still that GST month. */
export const shipmentVoidSchema = {
  params: Joi.object({ id: ID.required(), shipmentId: ID.required() }),
  body: Joi.object({
    month: Joi.string()
      .pattern(/^\d{4}-(0[1-9]|1[0-2])$/)
      .required(),
    reason: Joi.string().trim().min(5).max(300).required(),
    by: ID.allow(null).default(null),
  }),
};

/** D-84: the IRN the warehouse typed in for a shipment's active invoice. */
export const shipmentIrnSchema = {
  params: Joi.object({ id: ID.required(), shipmentId: ID.required() }),
  body: irnBody.keys({ by: ID.required() }),
};

export const shipmentPdfSchema = {
  params: Joi.object({ id: ID.required(), shipmentId: ID.required() }),
};

export const shortageRefundSchema = {
  ...idParams,
  body: Joi.object({
    shipmentId: ID.required(),
    lines: Joi.array()
      .items(
        Joi.object({
          lineNo: Joi.number().integer().min(1).required(),
          qty: Joi.number().integer().min(1).required(),
        }),
      )
      .min(1)
      .max(200)
      .required(),
  }),
};

/** Internal (warehouse compliance, D-57 §2a.7). */
export const complianceRejectSchema = {
  ...idParams,
  body: Joi.object({ reason: Joi.string().trim().min(5).max(500).required() }),
};

/** D-57b W3.14 partial ship: the warehouse cancels short units (refund + reservation release). */
export const cancelLinesSchema = {
  ...idParams,
  body: Joi.object({
    lines: CANCEL_LINES.min(1).required(),
    reasonCode: Joi.string()
      .valid(...STAFF_CANCEL_REASONS)
      .default('OTHER'),
    note: STAFF_REASON.required(),
    by: ID.allow(null),
  }),
};

/** D-57b W3.15: delivery details before picking (same state; GST does not change). */
const DELIVERY_FIELDS = {
  contactName: Joi.string().trim().min(2).max(120),
  contactPhone: Joi.string()
    .trim()
    .pattern(/^\+?[0-9]{10,13}$/),
  line1: Joi.string().trim().min(2).max(200),
  line2: Joi.string().trim().max(200).allow(null, ''),
  landmark: Joi.string().trim().max(120).allow(null, ''),
  village: Joi.string().trim().max(80).allow(null, ''),
  mandal: Joi.string().trim().max(80).allow(null, ''),
  district: Joi.string().trim().min(2).max(80),
  pinCode: Joi.string().pattern(/^[1-9][0-9]{5}$/),
  latitude: Joi.number().min(-90).max(90).allow(null),
  longitude: Joi.number().min(-180).max(180).allow(null),
  deliveryPromise: Joi.string()
    .pattern(/^\d{4}-\d{2}-\d{2}$/)
    .allow(null),
};
export const deliverySchema = {
  ...idParams,
  body: Joi.object({
    ...DELIVERY_FIELDS,
    reason: STAFF_REASON.required(),
    expectedVersion: VERSION.required(),
  }).or(...Object.keys(DELIVERY_FIELDS)),
};
export const internalDeliverySchema = {
  ...idParams,
  body: Joi.object({
    ...DELIVERY_FIELDS,
    reason: STAFF_REASON.required(),
    by: ID.required(),
  }).or(...Object.keys(DELIVERY_FIELDS)),
};

/** D-63 internal: a direct order (auto-repeat cycle). */
/** D-79 P9 call-service assisted order: price explicit lines for a customer's farm (no order). */
export const directQuoteSchema = {
  body: Joi.object({
    userId: Joi.string().guid().required(),
    farmId: Joi.string().guid().required(),
    addressId: Joi.string().guid(),
    lines: Joi.array()
      .items(
        Joi.object({
          variantId: Joi.string().guid().required(),
          qty: Joi.number().integer().min(1).max(9999).required(),
        }),
      )
      .min(1)
      .max(20)
      .required(),
  }),
};

export const directOrderSchema = {
  body: Joi.object({
    userId: Joi.string().guid().required(),
    farmId: Joi.string().guid().required(),
    addressId: Joi.string().guid().required(),
    key: Joi.string()
      .pattern(/^[A-Za-z0-9_.:-]{8,64}$/)
      .required(),
    billToGst: Joi.boolean().default(false),
    expectedTotal: Joi.string().pattern(/^\d{1,12}(\.\d{1,2})?$/),
    lines: Joi.array()
      .items(
        Joi.object({
          variantId: Joi.string().guid().required(),
          qty: Joi.number().integer().min(1).max(9999).required(),
          rxId: Joi.string().guid(),
          rxItemId: Joi.string().guid(),
        }),
      )
      .min(1)
      .max(20)
      .required(),
  }),
};

/** D-63 internal: cancel an unpaid order / refund one prescription line. */
const serviceReason = Joi.string()
  .pattern(/^[A-Z_]{3,40}$/)
  .required();
const orderIdParam = Joi.object({ id: Joi.string().guid().required() });

export const cancelUnpaidSchema = {
  params: orderIdParam,
  body: Joi.object({ userId: Joi.string().guid().required(), reasonCode: serviceReason }),
};

export const rxLineCancelSchema = {
  params: orderIdParam,
  body: Joi.object({
    lines: Joi.array()
      .items(
        Joi.object({
          variantId: Joi.string().guid().required(),
          qty: Joi.number().integer().min(1).max(9999).required(),
        }),
      )
      .min(1)
      .max(20)
      .required(),
    sourceRef: Joi.string().min(8).max(100).required(),
    reasonCode: serviceReason,
  }),
};

/** D-71 internal: wallet-service membership backfill page. */
export const loyaltyFactsSchema = {
  querystring: Joi.object({
    placedFrom: Joi.date().iso().required(),
    cursor: Joi.string()
      .max(80)
      .pattern(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\|[0-9a-f-]{36}$/),
    limit: Joi.number().integer().min(1).max(200).default(200),
  }),
};

/** D-71 internal: referral eligibility of one user. */
export const orderHistorySchema = { params: Joi.object({ userId: ID.required() }) };

/** D-79 P10 internal: buyer farm + district of up to 500 orders (vendor-service territory off-take). */
export const orderGeoSchema = {
  body: Joi.object({ ids: Joi.array().items(ID.required()).min(1).max(500).unique().required() }),
};

export const deliveryFeesSchema = {
  body: Joi.object({ ids: Joi.array().items(ID.required()).min(1).max(100).unique().required() }),
};

/** D-66 internal: search-service hydration (`ids` ≤ 100, or reindex paging with `after`). */
export const searchDocsSchema = {
  querystring: Joi.object({
    kind: Joi.string().valid('order').required(),
    ids: Joi.array().items(ID.required()).single().min(1).max(100),
    after: ID,
    limit: Joi.number().integer().min(1).max(200).default(200),
  }).oxor('ids', 'after'),
};
