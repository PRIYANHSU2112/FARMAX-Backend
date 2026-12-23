import { istDay } from '../../shared/clock.js';
import type { Leg } from '../ledger/index.js';
import type { SyncContext } from './sync.context.js';
import type {
  CaptureRow,
  ItemRow,
  PayableRow,
  RefundRow,
  SyncSource,
  VendorRow,
} from './sync.types.js';

/** Marks input GST that is part of a loss: GSTR-3B shows it as reversed (section 17(5)(h)). */
export const ITC_LOST = 'Input GST not claimable, section 17(5)(h)';

/** Where the money of a payment sits: the FarmX wallet of the buyer, or on its way from Razorpay. */
const moneyLeg = (provider: string, side: 'dr' | 'cr', paise: number, partyId: string): Leg =>
  provider === 'WALLET'
    ? { account: 'CUSTOMER_WALLETS', [side]: paise, partyId }
    : { account: 'GATEWAY_CLEARING', [side]: paise };

export const vendors: SyncSource<VendorRow> = {
  key: 'vendors',
  name: 'Vendor names',
  service: 'warehouse',
  path: '/internal/wms/accounting/vendors',
  subject: (v) => `Vendor ${v.code}`,
  async apply(ctx, v) {
    await ctx.party('VENDOR', v.id, v.name, v.gstin);
  },
};

export const items: SyncSource<ItemRow> = {
  key: 'items',
  name: 'Products',
  service: 'product',
  path: '/internal/products/accounting',
  events: { 'product.variant_updated.v1': 5_000, 'product.variant_created.v1': 5_000 },
  subject: (v) => `Product ${v.sku}`,
  apply: (ctx, v) =>
    ctx.items.put(ctx.tx, {
      variantId: v.id,
      sku: v.sku,
      name: v.name.slice(0, 240),
      hsn: v.hsnCode,
      gstRateBp: v.gstRateBp,
      uqc: v.uqc,
      active: v.active,
    }),
};

export const captures: SyncSource<CaptureRow> = {
  key: 'payments',
  name: 'Customer payments',
  service: 'payment',
  path: '/internal/payments/accounting',
  events: { 'payment.captured.v1': 2_000 },
  subject: (p) => `Payment ${p.paymentNo}`,
  async apply(ctx, p) {
    if (p.purpose !== 'ORDER') return;
    const date = istDay(new Date(p.capturedAt ?? p.updatedAt));
    const partyId = await ctx.party('CUSTOMER', p.userId);
    ctx.post({
      key: `cap:${p.id}`,
      type: 'RECEIPT',
      no: p.paymentNo,
      date,
      text: `Payment ${p.paymentNo} received${p.orderNo === null ? '' : ` for order ${p.orderNo}`}${p.provider === 'WALLET' ? ' from the FarmX wallet' : ''}`,
      legs: [
        moneyLeg(p.provider, 'dr', p.capturedPaise, partyId),
        { account: 'CUSTOMER_ADVANCES', cr: p.capturedPaise, partyId },
      ],
    });
    await ctx.doc({
      type: 'RECEIPT',
      refId: p.id,
      docNo: p.paymentNo,
      docDate: date,
      status: p.status,
      partyId,
      partyName: await ctx.partyName(partyId),
      orderId: p.orderId,
      orderNo: p.orderNo,
      totalPaise: p.capturedPaise,
      meta: { provider: p.provider, method: p.method, gatewayId: p.providerPaymentId },
      postKey: `cap:${p.id}`,
    });
  },
};

export const refunds: SyncSource<RefundRow> = {
  key: 'refunds',
  name: 'Customer refunds',
  service: 'payment',
  path: '/internal/refunds/accounting',
  events: { 'payment.refund_processed.v1': 2_000 },
  subject: (r) => `Refund ${r.refundNo}`,
  async apply(ctx, r) {
    if (r.payment?.purpose !== 'ORDER') return;
    const date = istDay(new Date(r.processedAt ?? r.updatedAt));
    const partyId = await ctx.party('CUSTOMER', r.payment.userId);
    ctx.post({
      key: `ref:${r.id}`,
      type: 'REFUND',
      no: r.refundNo,
      date,
      text: `Refund ${r.refundNo}${r.payment.orderNo === null ? '' : ` for order ${r.payment.orderNo}`}`,
      legs: [
        { account: 'CUSTOMER_ADVANCES', dr: r.amountPaise, partyId },
        moneyLeg(r.payment.provider, 'cr', r.amountPaise, partyId),
      ],
    });
    await ctx.doc({
      type: 'REFUND',
      refId: r.id,
      docNo: r.refundNo,
      docDate: date,
      status: 'PROCESSED',
      partyId,
      partyName: await ctx.partyName(partyId),
      originalRef: r.paymentId,
      orderId: r.orderId,
      orderNo: r.payment.orderNo,
      totalPaise: r.amountPaise,
      meta: {
        provider: r.payment.provider,
        paymentNo: r.payment.paymentNo,
        reason: r.reason,
        gatewayId: r.providerRefundId,
      },
      postKey: `ref:${r.id}`,
    });
  },
};

/** The two sides of what we owe a vendor for goods: cost and input GST that waits for the GSTR-2B match. */
const goodsLegs = (
  ctx: SyncContext,
  p: PayableRow,
  a: { grossPaise: number; commissionPaise: number; gstPaise: number },
): Leg[] => [
  { account: 'CONSIGNMENT_COST', dr: a.grossPaise - a.commissionPaise, warehouseId: p.warehouseId },
  {
    account: 'INPUT_GST_PENDING',
    dr: a.gstPaise,
    gstin: a.gstPaise === 0 ? null : ctx.gstinOf(p.warehouseId),
    warehouseId: p.warehouseId,
  },
];

/**
 * What FarmX owes the vendors, as vendor-service priced it. A purchase that posted with its dispatch
 * has the same key here, so it is never posted twice.
 */
export const payables: SyncSource<PayableRow> = {
  key: 'payables',
  name: 'Vendor payables',
  service: 'vendor',
  path: '/internal/settlements/accounting/payables',
  // vendor-service prices a title 3 s after the same event.
  events: {
    'warehouse.title_transferred.v1': 10_000,
    'warehouse.title_reversed.v1': 10_000,
    'shipment.status_changed.v1': 10_000,
  },
  subject: (p) => `Vendor payable${p.refNo === null ? '' : ` for ${p.refNo}`}`,
  async apply(ctx, p) {
    const partyId = await ctx.party('VENDOR', p.vendorId);
    const owed = (account: string, cr: number): Leg => ({
      account,
      cr,
      partyId,
      warehouseId: p.warehouseId,
    });
    const date = istDay(new Date(p.occurredAt ?? p.accruedAt));
    const ref = p.refNo === null ? '' : ` on ${p.refNo}`;
    const base = { no: p.refNo, date };

    if (p.kind === 'TRANSFER') {
      const whole = p.title ?? p;
      ctx.post({
        ...base,
        key: `vsale:${p.sourceId ?? p.titleEventId}`,
        type: 'PURCHASE',
        text: `Purchase of ${String(whole.qty)} units from the vendor, sold${ref}`,
        legs: [...goodsLegs(ctx, p, whole), owed('VENDOR_NOT_DUE', whole.amountPaise)],
      });
      if (p.dueAt !== null)
        ctx.post({
          key: `vdue:${p.id}`,
          type: 'VENDOR_DUE',
          no: p.refNo,
          date: istDay(new Date(p.dueAt)),
          text: `Vendor payable due: ${String(p.qty)} units delivered${ref}`,
          legs: [owed('VENDOR_NOT_DUE', -p.amountPaise), owed('VENDOR_DUE', p.amountPaise)],
        });
      return;
    }
    if (p.kind === 'REVERSAL') {
      // Closed with its sale = it was never due; else it comes off what the vendor is paid next.
      ctx.post({
        ...base,
        key: `vrev:${p.titleEventId}`,
        type: 'PURCHASE',
        text: `Purchase reversed: ${String(p.qty)} units back to the vendor's stock${ref}`,
        legs: [
          ...goodsLegs(ctx, p, p),
          owed(p.status === 'CLOSED' ? 'VENDOR_NOT_DUE' : 'VENDOR_DUE', p.amountPaise),
        ],
      });
      return;
    }
    const reversed = ctx.rule('loss.gst_reversed', date);
    ctx.post({
      ...base,
      key: `vloss:${p.titleEventId}`,
      type: 'STOCK_LOSS',
      text: `Loss of ${String(p.qty)} vendor units borne by FarmX${ref}`,
      legs: [
        { account: 'STOCK_LOSS', dr: p.grossPaise - p.commissionPaise, warehouseId: p.warehouseId },
        reversed === true
          ? {
              account: 'STOCK_LOSS',
              dr: p.gstPaise,
              gstin: p.gstPaise === 0 ? null : ctx.gstinOf(p.warehouseId),
              warehouseId: p.warehouseId,
              note: ITC_LOST,
            }
          : {
              account: 'INPUT_GST_PENDING',
              dr: p.gstPaise,
              gstin: p.gstPaise === 0 ? null : ctx.gstinOf(p.warehouseId),
              warehouseId: p.warehouseId,
            },
        owed('VENDOR_DUE', p.amountPaise),
      ],
    });
  },
};
