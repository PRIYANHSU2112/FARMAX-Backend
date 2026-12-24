import { fromDateColumn, istDay } from '../../shared/clock.js';
import { gstOf, gstr1Section, gstSplit, outputLegs } from '../../shared/gst.js';
import type { DocumentRow } from '../documents/index.js';
import { CannotPost, type SyncContext } from './sync.context.js';
import type {
  AdBookingRow,
  AdDocumentRow,
  AdPaymentRow,
  AdPayoutRow,
  AdRefundRow,
  Advertiser,
  SyncSource,
} from './sync.types.js';

/**
 * Ad money. The ad wallet account holds what a vendor paid in and has not used, without the GST that
 * was paid on it; "ad advances" holds what was booked and not shown yet. Bonus credit is not money:
 * it never enters the books.
 */
const party = (ctx: SyncContext, a: Advertiser): Promise<string> =>
  a.vendorId === null
    ? ctx.party('OTHER', a.advertiserId, a.name, a.gstin)
    : ctx.party('VENDOR', a.vendorId);

const VOUCHERS = ['RECEIPT_VOUCHER', 'REFUND_VOUCHER'];
const TEXT: Record<AdDocumentRow['kind'], string> = {
  INVOICE: 'Ad invoice',
  CREDIT_NOTE: 'Ad credit note',
  RECEIPT_VOUCHER: 'GST on an ad wallet top-up, voucher',
  REFUND_VOUCHER: 'GST of ad wallet money paid back, voucher',
};

export const adDocuments: SyncSource<AdDocumentRow> = {
  key: 'ad_invoices',
  name: 'Ad invoices',
  service: 'ads',
  path: '/internal/ads/accounting/invoices',
  events: { 'payment.ads_captured.v1': 10_000, 'ads.booking_status_changed.v1': 5_000 },
  subject: (d) => `${TEXT[d.kind]} ${d.number}`,
  async apply(ctx, d) {
    const partyId = await party(ctx, d);
    const gstin = ctx.gstinOf(null);
    const date = istDay(new Date(d.updatedAt));
    const voucher = VOUCHERS.includes(d.kind);
    const note = d.kind === 'CREDIT_NOTE';
    const sign = note || d.kind === 'REFUND_VOUCHER' ? -1 : 1;
    // The GST a top-up paid already is not owed again.
    const before =
      d.igstPaise === 0
        ? gstSplit(d.advanceTaxPaise, null, null)
        : { cgstPaise: 0, sgstPaise: 0, igstPaise: d.advanceTaxPaise };
    const gst = {
      cgstPaise: d.cgstPaise - before.cgstPaise,
      sgstPaise: d.sgstPaise - before.sgstPaise,
      igstPaise: d.igstPaise - before.igstPaise,
    };
    const value = voucher ? 0 : d.taxablePaise;
    const key = `addoc:${d.id}`;
    ctx.post({
      key,
      type: 'AD',
      no: d.number,
      date,
      text: `${TEXT[d.kind]} ${d.number}${d.bookingNo === null ? '' : ` for ${d.bookingNo}`}`,
      legs: [
        { account: 'AD_WALLET', dr: sign * (value + gstOf(gst)), partyId },
        { account: note && d.afterEnd ? 'AD_INCOME' : 'AD_ADVANCES', cr: sign * value, partyId },
        ...outputLegs(gst, gstin, sign),
      ],
    });
    await ctx.doc({
      type: note ? 'CREDIT_NOTE' : 'AD_INVOICE',
      refId: d.id,
      docNo: d.number,
      docDate: date,
      status: 'ISSUED',
      partyId,
      partyName: d.name,
      partyGstin: d.gstin,
      gstin,
      placeOfSupply: d.placeOfSupply,
      section: voucher ? d.kind : gstr1Section({ ...d, buyerGstin: d.gstin }, note),
      originalRef: d.invoiceId,
      taxablePaise: d.taxablePaise,
      cgstPaise: d.cgstPaise,
      sgstPaise: d.sgstPaise,
      igstPaise: d.igstPaise,
      totalPaise: d.totalPaise,
      lines: d.lines.map((l) => ({
        description: l.label,
        hsnSac: d.sac,
        qty: l.quantity,
        taxablePaise: l.amountPaise,
        totalPaise: l.amountPaise,
      })),
      reference: d.bookingNo,
      meta: { advanceTaxPaise: d.advanceTaxPaise, reason: d.reason },
      postKey: key,
    });
  },
};

/** payment-service says that the money came or went (its document), ads-service whose it is. */
const moneyOf = async (
  ctx: SyncContext,
  type: 'RECEIPT' | 'REFUND',
  id: string,
  a: Advertiser,
): Promise<{ doc: DocumentRow; partyId: string }> => {
  const partyId = await party(ctx, a);
  const doc = await ctx.documents.setParty(ctx.tx, type, id, partyId, a.name);
  if (doc === null)
    throw new CannotPost('payment-service has not reported this payment yet; it is tried again');
  return { doc, partyId };
};

export const adPayments: SyncSource<AdPaymentRow> = {
  key: 'ad_payments',
  name: 'Ad payments',
  service: 'ads',
  path: '/internal/ads/accounting/payments',
  events: { 'payment.ads_captured.v1': 10_000 },
  subject: (p) => `Ad payment${p.bookingNo === null ? ' (wallet top-up)' : ` for ${p.bookingNo}`}`,
  async apply(ctx, p) {
    const { doc, partyId } = await moneyOf(ctx, 'RECEIPT', p.gatewayPaymentId, p);
    ctx.post({
      key: `cap:${p.gatewayPaymentId}`,
      type: 'RECEIPT',
      no: doc.docNo,
      date: fromDateColumn(doc.docDate),
      text: `Payment ${doc.docNo} received for ${p.kind === 'TOPUP' ? 'an ad wallet top-up' : `ad booking ${p.bookingNo ?? ''}`}`,
      legs: [
        { account: 'GATEWAY_CLEARING', dr: p.amountPaise },
        { account: 'AD_WALLET', cr: p.amountPaise, partyId },
      ],
    });
  },
};

export const adRefunds: SyncSource<AdRefundRow> = {
  key: 'ad_refunds',
  name: 'Ad refunds',
  service: 'ads',
  path: '/internal/ads/accounting/refunds',
  events: { 'payment.ads_refunded.v1': 10_000 },
  subject: (r) => `Ad refund${r.bookingNo === null ? '' : ` for ${r.bookingNo}`}`,
  async apply(ctx, r) {
    const { doc, partyId } = await moneyOf(ctx, 'REFUND', r.gatewayRefundId, r);
    ctx.post({
      key: `ref:${r.gatewayRefundId}`,
      type: 'REFUND',
      no: doc.docNo,
      date: fromDateColumn(doc.docDate),
      text: `Refund ${doc.docNo} of ad money${r.bookingNo === null ? '' : `, booking ${r.bookingNo}`}`,
      legs: [
        { account: 'AD_WALLET', dr: r.amountPaise, partyId },
        { account: 'GATEWAY_CLEARING', cr: r.amountPaise },
      ],
    });
  },
};

export const adPayouts: SyncSource<AdPayoutRow> = {
  key: 'ad_payouts',
  name: 'Ad wallet money paid back',
  service: 'ads',
  path: '/internal/ads/accounting/payouts',
  events: { 'ads.adjustment_status_changed.v1': 5_000 },
  subject: (p) => `Ad wallet refund ${p.adjustmentNo}`,
  async apply(ctx, p) {
    const partyId = await party(ctx, p);
    const date = istDay(new Date(p.updatedAt));
    const key = `adpay:${p.id}`;
    ctx.post({
      key,
      type: 'AD',
      no: p.adjustmentNo,
      date,
      text: `Ad wallet money paid back, ${p.adjustmentNo}, UTR ${p.utr ?? '–'}`,
      legs: [
        { account: 'AD_WALLET', dr: p.amountPaise, partyId },
        { account: 'BANK', cr: p.amountPaise },
      ],
    });
    await ctx.doc({
      type: 'PAYOUT',
      refId: p.id,
      docNo: p.adjustmentNo,
      docDate: date,
      status: 'PAID',
      partyId,
      partyName: p.name,
      section: 'AD_WALLET',
      taxablePaise: p.amountPaise - p.taxPaise,
      totalPaise: p.amountPaise,
      lines: [
        {
          description: 'Unused ad wallet money, GST included',
          taxablePaise: p.amountPaise - p.taxPaise,
          totalPaise: p.amountPaise,
        },
      ],
      reference: p.utr,
      postKey: key,
    });
  },
};

/** Ads are income on the day they were shown; what is left at the end of a booking is income then. */
export const adBookings: SyncSource<AdBookingRow> = {
  key: 'ad_bookings',
  name: 'Ads shown',
  service: 'ads',
  path: '/internal/ads/accounting/bookings',
  events: { 'ads.booking_status_changed.v1': 10_000 },
  subject: (b) => `Ad booking ${b.bookingNo}`,
  async apply(ctx, b) {
    // A day closed after the end is part of the rest already.
    if (await ctx.isPosted(`adend:${b.id}`)) return;
    const partyId = await party(ctx, b);
    const earned = (key: string, paise: number, date: string, text: string) => {
      ctx.post({
        key,
        type: 'AD',
        no: b.bookingNo,
        date,
        text: `${text}, booking ${b.bookingNo}`,
        legs: [
          { account: 'AD_ADVANCES', dr: paise, partyId },
          { account: 'AD_INCOME', cr: paise, partyId },
        ],
      });
    };
    for (const d of b.days) earned(`ad:${b.id}:${d.day}`, d.paise, d.day, 'Ads shown');
    if (b.endedAt !== null)
      earned(`adend:${b.id}`, b.restPaise, istDay(new Date(b.endedAt)), 'Rest of the ad money');
  },
};
