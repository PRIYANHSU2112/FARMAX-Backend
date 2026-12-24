import { istDay } from '../../shared/clock.js';
import { gstSplit, outputLegs } from '../../shared/gst.js';
import type { DocumentInput, DocumentLine } from '../documents/index.js';
import type { Leg } from '../ledger/index.js';
import type { SyncContext } from './sync.context.js';
import { useDebitNote } from './sync.stock.js';
import type { SyncSource, VendorBillRow, VendorDeductionRow, VendorRunRow } from './sync.types.js';

/** vendor-service tells the vendor of each of these, and with it us: bill closed, invoice checked, payout sent or returned. */
const NOTICE = { 'vendor.notice.v1': 3_000 };

/**
 * The daily bill of a vendor: the register of vendor purchases. Its goods are in the books already,
 * one entry per lot sold; the bill itself posts nothing.
 */
export const vendorBills: SyncSource<VendorBillRow> = {
  key: 'vendor_bills',
  name: 'Vendor daily bills',
  service: 'vendor',
  path: '/internal/settlements/accounting/bills',
  events: NOTICE,
  subject: (b) => `Vendor bill ${b.billNo}`,
  async apply(ctx, b) {
    const partyId = await ctx.party('VENDOR', b.vendorId);
    const { name, gstin } = await ctx.partyFacts(partyId);
    const lines = b.lines.map((l) => ({
      variantId: l.variantId,
      sku: l.sku,
      description: l.productName ?? l.sku ?? 'Vendor goods',
      hsnSac: l.hsnCode,
      qty: l.units,
      gstRateBp: l.gstBps,
      taxablePaise: l.valuePaise,
      ...gstSplit(l.gstPaise, gstin, b.buyerGstin),
      totalPaise: l.valuePaise + l.gstPaise,
    }));
    const sum = (k: 'cgstPaise' | 'sgstPaise' | 'igstPaise') => lines.reduce((n, l) => n + l[k], 0);
    await ctx.doc({
      type: 'VENDOR_BILL',
      refId: b.id,
      docNo: b.billNo,
      docDate: b.billDate.slice(0, 10),
      status: b.status,
      partyId,
      partyName: name,
      partyGstin: gstin,
      gstin: b.buyerGstin || null,
      placeOfSupply: b.buyerGstin.slice(0, 2) || null,
      section: b.kind,
      taxablePaise: b.valuePaise,
      cgstPaise: sum('cgstPaise'),
      sgstPaise: sum('sgstPaise'),
      igstPaise: sum('igstPaise'),
      totalPaise: b.valuePaise + b.gstPaise,
      lines,
      reference: b.invoice?.number ?? null,
      meta: {
        units: b.units,
        vendorInvoiceDate: b.invoice?.invoiceDate.slice(0, 10) ?? null,
        vendorInvoicePaise: b.invoice?.amountPaise ?? null,
        vendorInvoiceStatus: b.invoice?.status ?? null,
      },
    });
  },
};

/** Money that left for a vendor, came back from the bank, and the TDS kept at payment. */
export const vendorRuns: SyncSource<VendorRunRow> = {
  key: 'vendor_payouts',
  name: 'Vendor payouts',
  service: 'vendor',
  path: '/internal/settlements/accounting/runs',
  events: NOTICE,
  subject: (r) => `Vendor payout ${r.runNo}`,
  async apply(ctx, r) {
    const first = r.payments[0];
    if (first === undefined) return;
    const partyId = await ctx.party('VENDOR', r.vendorId);
    const partyName = await ctx.partyName(partyId);
    const tdsKey = `rtds:${r.id}`;
    ctx.post({
      key: tdsKey,
      type: 'TAX',
      no: r.runNo,
      date: istDay(new Date(first.paidAt)),
      text: `TDS kept from vendor payout ${r.runNo}`,
      legs: [
        { account: 'VENDOR_DUE', dr: r.tdsAtPaymentPaise, partyId },
        { account: 'TDS_PAYABLE', cr: r.tdsAtPaymentPaise, partyId },
      ],
    });
    const part = (description: string, paise: number): DocumentLine[] =>
      paise === 0 ? [] : [{ description, taxablePaise: paise, totalPaise: paise }];
    const lines = [
      ...part('Goods, less returns', r.grossPaise),
      ...part('GST of these goods', r.gstPaise),
      ...part("GST held until the vendor's invoice matches", -r.gstHeldPaise),
      ...part('GST of goods paid earlier, invoice matched since', r.gstReleasedPaise),
      ...part('Charges and recoveries', -r.deductionsPaise),
      ...part('TDS', -r.tdsPaise),
    ];
    for (const p of r.payments) {
      const no = p.attempt === 1 ? r.runNo : `${r.runNo}/${String(p.attempt)}`;
      const date = istDay(new Date(p.paidAt));
      const back = r.returns.find((x) => x.paymentId === p.id);
      const money = (side: 'paid' | 'returned'): Leg[] => {
        const paise = side === 'paid' ? p.amountPaise : -p.amountPaise;
        return [
          { account: 'VENDOR_DUE', dr: paise, partyId },
          { account: 'BANK', cr: paise },
        ];
      };
      ctx.post({
        key: `vpay:${p.id}`,
        type: 'VENDOR_PAYMENT',
        no,
        date,
        text: `Vendor payout ${no}, UTR ${p.utr}`,
        legs: money('paid'),
      });
      if (back !== undefined)
        ctx.post({
          key: `vret:${back.id}`,
          type: 'VENDOR_PAYMENT',
          no: back.returnNo,
          date: istDay(new Date(back.returnedAt)),
          text: `Vendor payout ${no} returned by the bank (UTR ${p.utr})`,
          legs: money('returned'),
        });
      await ctx.doc({
        type: 'PAYOUT',
        refId: p.id,
        docNo: no,
        docDate: date,
        status: back === undefined ? 'PAID' : 'RETURNED',
        partyId,
        partyName,
        section: 'VENDOR',
        taxablePaise: r.grossPaise,
        totalPaise: p.amountPaise,
        lines,
        reference: p.utr,
        meta: {
          keys: [...(p.attempt === 1 ? [tdsKey] : []), ...(back ? [`vret:${back.id}`] : [])],
          bankAccountEnding: p.last4,
          returnNo: back?.returnNo ?? null,
        },
        postKey: `vpay:${p.id}`,
      });
    }
  },
};

/** What a charge or recovery taken from a vendor is for FarmX. GST can be inside the first three. */
const CHARGE: Record<string, { account: string; name: string; gst: boolean }> = {
  STORAGE: { account: 'OTHER_INCOME', name: 'Storage charge', gst: true },
  OTHER: { account: 'OTHER_INCOME', name: 'Other charge', gst: true },
  RTV_FREIGHT: { account: 'FREIGHT_RECOVERED', name: 'Return freight', gst: true },
  WRITE_OFF: { account: 'LOSS_RECOVERED', name: "Vendor's share of a write-off", gst: false },
  REVERSAL: { account: 'CONSIGNMENT_COST', name: 'Payout taken back', gst: false },
};

const chargeLegs = async (ctx: SyncContext, d: VendorDeductionRow, date: string) => {
  // A debit note for goods FarmX owned: the supplier account pays it with the vendor's money.
  if (d.kind === 'DEBIT_NOTE')
    return {
      name: 'Debit note taken from the payout',
      tax: 0,
      legs: [
        {
          account: 'SUPPLIER_PAYABLE',
          cr: d.amountPaise,
          partyId: await ctx.party('SUPPLIER', d.vendorId),
        },
      ],
    };
  const charge = CHARGE[d.kind] ?? { account: 'OTHER_INCOME', name: d.kind, gst: true };
  const bps = charge.gst ? Number(ctx.rule('gst.vendor_charges_bps', date)) : 0;
  const value = Math.round((d.amountPaise * 10_000) / (10_000 + bps));
  const tax = d.amountPaise - value;
  const legs: Leg[] = [{ account: charge.account, cr: value }];
  if (tax !== 0) {
    const ours = ctx.gstinOf(null);
    const { gstin } = await ctx.partyFacts(await ctx.party('VENDOR', d.vendorId));
    legs.push(...outputLegs(gstSplit(tax, ours, gstin), ours));
  }
  return { name: charge.name, tax, legs };
};

/** Approved charges and recoveries: they lower what the vendor gets, from the day of approval. */
export const vendorDeductions: SyncSource<VendorDeductionRow> = {
  key: 'vendor_charges',
  name: 'Vendor charges',
  service: 'vendor',
  path: '/internal/settlements/accounting/deductions',
  subject: (d) => `Vendor charge ${d.dedNo}`,
  async apply(ctx, d) {
    const partyId = await ctx.party('VENDOR', d.vendorId);
    const { name: partyName, gstin: partyGstin } = await ctx.partyFacts(partyId);
    const date = istDay(new Date(d.decidedAt ?? d.updatedAt));
    const { name, tax, legs } = await chargeLegs(ctx, d, date);
    const key = `vded:${d.id}`;
    const known = await ctx.documents.one(ctx.tx, 'DEBIT_NOTE', d.id);
    ctx.post({
      key,
      type: 'DEDUCTION',
      no: d.dedNo,
      date,
      text: `${name}: ${d.reason}`,
      legs: [{ account: 'VENDOR_DUE', dr: d.amountPaise, partyId }, ...legs],
    });
    await ctx.doc({
      type: 'DEBIT_NOTE',
      refId: d.id,
      docNo: d.dedNo,
      docDate: date,
      status: d.status,
      partyId,
      partyName,
      partyGstin,
      section: d.kind,
      taxablePaise: d.amountPaise - tax,
      totalPaise: d.amountPaise,
      lines: [
        {
          description: `${name}: ${d.reason}`,
          taxablePaise: d.amountPaise - tax,
          totalPaise: d.amountPaise,
        },
      ],
      reference: d.sourceNo,
      meta: (known?.meta ?? {}) as DocumentInput['meta'],
      postKey: key,
    });
    if (d.kind === 'DEBIT_NOTE' && d.sourceNo !== null)
      await useDebitNote(ctx, d.sourceNo, d.vendorId);
  },
};
