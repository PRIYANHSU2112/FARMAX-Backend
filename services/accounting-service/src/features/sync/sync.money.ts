import { istDay } from '../../shared/clock.js';
import { type Gst, gstOf, gstSplit, outputLegs, taxInside } from '../../shared/gst.js';
import type { Leg } from '../ledger/index.js';
import { CannotPost, type SyncContext } from './sync.context.js';
import { partOf, SERVICES } from './sync.services.js';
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

const NO_GST: Gst = { cgstPaise: 0, sgstPaise: 0, igstPaise: 0 };
const PURPOSE: Record<CaptureRow['purpose'], string> = {
  ORDER: 'an order',
  WALLET_TOPUP: 'a wallet top-up',
  VET_SERVICE: 'a vet or lab service',
  ADS: 'ads',
};
/** Whose money it becomes: an advance for goods or services, or the customer's wallet. */
const heldIn = (purpose: CaptureRow['purpose']): string =>
  purpose === 'WALLET_TOPUP' ? 'CUSTOMER_WALLETS' : 'CUSTOMER_ADVANCES';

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
  events: {
    'payment.captured.v1': 2_000,
    'payment.topup_captured.v1': 2_000,
    'payment.vet_service_captured.v1': 2_000,
    'payment.ads_captured.v1': 2_000,
  },
  subject: (p) => `Payment ${p.paymentNo}`,
  async apply(ctx, p) {
    const date = istDay(new Date(p.capturedAt ?? p.updatedAt));
    const key = `cap:${p.id}`;
    // Ads: whose wallet it goes to is known in ads-service, which posts the entry (`sync.ads.ts`).
    const partyId = p.purpose === 'ADS' ? undefined : await ctx.party('CUSTOMER', p.userId);
    // An advance for a service carries GST on receipt; an advance for goods does not.
    const service = p.purpose === 'VET_SERVICE' ? SERVICES[p.referenceType ?? ''] : undefined;
    const gstRateBp = service === undefined ? 0 : Number(ctx.rule(service.gst, date));
    const gst = gstSplit(taxInside(p.capturedPaise, gstRateBp), null, null);
    const gstin = gstOf(gst) === 0 ? null : ctx.gstinOf(null);
    if (partyId !== undefined)
      ctx.post({
        key,
        type: 'RECEIPT',
        no: p.paymentNo,
        date,
        text: `Payment ${p.paymentNo} received for ${p.orderNo === null ? PURPOSE[p.purpose] : `order ${p.orderNo}`}${p.provider === 'WALLET' ? ' from the FarmX wallet' : ''}`,
        legs: [
          moneyLeg(p.provider, 'dr', p.capturedPaise, partyId),
          { account: heldIn(p.purpose), cr: p.capturedPaise - gstOf(gst), partyId },
          ...(gstin === null ? [] : outputLegs(gst, gstin)),
        ],
      });
    await ctx.doc({
      type: 'RECEIPT',
      refId: p.id,
      docNo: p.paymentNo,
      docDate: date,
      status: p.status,
      partyId,
      partyName: partyId === undefined ? undefined : await ctx.partyName(partyId),
      gstin,
      section: p.purpose,
      orderId: p.orderId,
      orderNo: p.orderNo,
      taxablePaise: p.capturedPaise - gstOf(gst),
      ...gst,
      totalPaise: p.capturedPaise,
      meta: { provider: p.provider, method: p.method, gatewayId: p.providerPaymentId, gstRateBp },
      postKey: key,
    });
  },
};

export const refunds: SyncSource<RefundRow> = {
  key: 'refunds',
  name: 'Customer refunds',
  service: 'payment',
  path: '/internal/refunds/accounting',
  events: {
    'payment.refund_processed.v1': 2_000,
    'payment.vet_service_refunded.v1': 2_000,
    'payment.ads_refunded.v1': 2_000,
  },
  subject: (r) => `Refund ${r.refundNo}`,
  async apply(ctx, r) {
    if (r.payment === null) return;
    const { purpose } = r.payment;
    const date = istDay(new Date(r.processedAt ?? r.updatedAt));
    const key = `ref:${r.id}`;
    const partyId = purpose === 'ADS' ? undefined : await ctx.party('CUSTOMER', r.payment.userId);
    let gst = NO_GST;
    if (purpose === 'VET_SERVICE') {
      const receipt = await ctx.documents.one(ctx.tx, 'RECEIPT', r.paymentId);
      if (receipt === null) throw new CannotPost('Its payment was not read yet; it is tried again');
      gst = partOf(receipt, r.amountPaise);
    }
    const gstin = gstOf(gst) === 0 ? null : ctx.gstinOf(null);
    if (partyId !== undefined)
      ctx.post({
        key,
        type: 'REFUND',
        no: r.refundNo,
        date,
        text: `Refund ${r.refundNo} of ${r.payment.orderNo === null ? PURPOSE[purpose] : `order ${r.payment.orderNo}`}`,
        legs: [
          { account: heldIn(purpose), dr: r.amountPaise - gstOf(gst), partyId },
          ...(gstin === null ? [] : outputLegs(gst, gstin, -1)),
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
      partyName: partyId === undefined ? undefined : await ctx.partyName(partyId),
      gstin,
      section: purpose,
      originalRef: r.paymentId,
      orderId: r.orderId,
      orderNo: r.payment.orderNo,
      taxablePaise: r.amountPaise - gstOf(gst),
      cgstPaise: gst.cgstPaise,
      sgstPaise: gst.sgstPaise,
      igstPaise: gst.igstPaise,
      totalPaise: r.amountPaise,
      meta: {
        provider: r.payment.provider,
        paymentNo: r.payment.paymentNo,
        reason: r.reason,
        gatewayId: r.providerRefundId,
      },
      postKey: key,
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
    /** TDS fixed at the purchase comes off what we owe at once. */
    const tds = (paise: number | null, account: string) => {
      ctx.post({
        ...base,
        key: `vtds:${p.titleEventId}`,
        type: 'TAX',
        text: `TDS on vendor goods${ref}`,
        legs: [owed(account, -(paise ?? 0)), { account: 'TDS_PAYABLE', cr: paise ?? 0, partyId }],
      });
    };

    if (p.kind === 'TRANSFER') {
      const whole = p.title ?? p;
      ctx.post({
        ...base,
        key: `vsale:${p.sourceId ?? p.titleEventId}`,
        type: 'PURCHASE',
        text: `Purchase of ${String(whole.qty)} units from the vendor, sold${ref}`,
        legs: [...goodsLegs(ctx, p, whole), owed('VENDOR_NOT_DUE', whole.amountPaise)],
      });
      tds(whole.tdsPaise, 'VENDOR_NOT_DUE');
      const due = p.amountPaise - (p.tdsPaise ?? 0);
      if (p.dueAt !== null)
        ctx.post({
          key: `vdue:${p.id}`,
          type: 'VENDOR_DUE',
          no: p.refNo,
          date: istDay(new Date(p.dueAt)),
          text: `Vendor payable due: ${String(p.qty)} units delivered${ref}`,
          legs: [owed('VENDOR_NOT_DUE', -due), owed('VENDOR_DUE', due)],
        });
      return;
    }
    if (p.kind === 'REVERSAL') {
      // Closed with its sale = it was never due; else it comes off what the vendor is paid next.
      const account = p.status === 'CLOSED' ? 'VENDOR_NOT_DUE' : 'VENDOR_DUE';
      tds(p.tdsPaise, account);
      ctx.post({
        ...base,
        key: `vrev:${p.titleEventId}`,
        type: 'PURCHASE',
        text: `Purchase reversed: ${String(p.qty)} units back to the vendor's stock${ref}`,
        legs: [...goodsLegs(ctx, p, p), owed(account, p.amountPaise)],
      });
      return;
    }
    // Kept units that were delivered after all: the sale stands as it is.
    if (p.kind === 'KEPT' && p.borneBy === 'BUYER') return;
    const cost = p.grossPaise - p.commissionPaise;
    const gstLost = ctx.rule('loss.gst_reversed', date) === true;
    const lost = gstLost ? cost + p.gstPaise : cost;
    const warehouseId = p.warehouseId;
    const gst = {
      dr: p.gstPaise,
      gstin: p.gstPaise === 0 ? null : ctx.gstinOf(warehouseId),
      warehouseId,
    };
    // A loss before the sale is owed to the vendor now; kept units were bought when they left.
    if (p.kind === 'LOSS') tds(p.tdsPaise, 'VENDOR_DUE');
    ctx.post({
      ...base,
      key: `vloss:${p.titleEventId}`,
      type: 'STOCK_LOSS',
      text: `Loss of ${String(p.qty)} vendor units${ref}, borne by ${p.borneBy === 'LOGISTICS' ? 'the logistics partner' : 'FarmX'}`,
      legs: [
        { account: 'STOCK_LOSS', dr: cost, warehouseId },
        ...(gstLost ? [{ account: 'STOCK_LOSS', ...gst, note: ITC_LOST }] : []),
        ...(p.kind === 'LOSS'
          ? [
              ...(gstLost ? [] : [{ account: 'INPUT_GST_PENDING', ...gst }]),
              owed('VENDOR_DUE', p.amountPaise),
            ]
          : [
              { account: 'CONSIGNMENT_COST', cr: cost, warehouseId },
              ...(gstLost ? [{ account: 'INPUT_GST_PENDING', ...gst, dr: -p.gstPaise }] : []),
            ]),
        // No GST on what a carrier pays for damaged or lost goods.
        ...(p.borneBy === 'LOGISTICS'
          ? [
              { account: 'LOGISTICS_CLAIMS', dr: lost, warehouseId },
              { account: 'LOSS_RECOVERED', cr: lost, warehouseId },
            ]
          : []),
      ],
    });
  },
};
