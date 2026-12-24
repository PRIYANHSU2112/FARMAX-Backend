import { firstOfNext, fyStart, istDay, lastDayOf } from '../../shared/clock.js';
import { type Gst, gstSplit, outputLegs } from '../../shared/gst.js';
import type { DocumentInput, DocumentLine } from '../documents/index.js';
import type { Leg } from '../ledger/index.js';
import type { SyncContext } from './sync.context.js';
import { ITC_LOST } from './sync.money.js';
import type {
  DebitNoteRow,
  StockLossRow,
  SupplierInvoiceRow,
  SyncSource,
  TransferInvoiceRow,
  ValuationRow,
} from './sync.types.js';

/**
 * Goods FarmX itself owns. (Vendor goods enter the books when they are sold: `sync.money.ts`.)
 * Purchases are an expense when bought; the locked month-end valuation moves what is still in stock
 * to the balance sheet, and the first day of the next month moves it back.
 */
const share = (total: number, part: number, of: number): number =>
  of === 0 ? 0 : Math.round((total * part) / of);

/** TDS on goods: on what we bought from this seller this year above the limit, consigned goods too. */
const goodsTds = async (
  ctx: SyncContext,
  vendorId: string,
  day: string,
  paise: number,
): Promise<number> => {
  if (ctx.rule('tds.vendor_enabled', day) !== true) return 0;
  const limit = Number(ctx.rule('tds.vendor_limit_paise', day));
  const before = await ctx.documents.bought(ctx.tx, vendorId, fyStart(day), day);
  const above = Math.max(before + paise - limit, 0) - Math.max(before - limit, 0);
  return Math.round((above * Number(ctx.rule('tds.vendor_bps', day))) / 10_000);
};

export const supplierInvoices: SyncSource<SupplierInvoiceRow> = {
  key: 'supplier_invoices',
  name: 'Supplier invoices',
  service: 'warehouse',
  path: '/internal/wms/accounting/supplier-invoices',
  subject: (i) => `Supplier invoice ${i.invoiceNo} (${i.docNo})`,
  async apply(ctx, i) {
    const sum = (rows: SupplierInvoiceRow['lines']) => rows.reduce((n, l) => n + l.amountPaise, 0);
    const own = i.lines.filter((l) => l.owned);
    const value = sum(own);
    if (value === 0) return;
    const partyId = await ctx.party('SUPPLIER', i.vendorId, i.vendorName, i.vendorGstin);
    const gstin = ctx.gstinOf(i.warehouseId);
    const tax = share(i.taxPaise, value, sum(i.lines));
    const known = await ctx.documents.one(ctx.tx, 'SUPPLIER_BILL', i.id);
    const tds =
      known === null
        ? await goodsTds(ctx, i.vendorId, i.invoiceDate, value)
        : (known.meta as { tdsPaise: number }).tdsPaise;
    const key = `sup:${i.id}`;
    const warehouseId = i.warehouseId;
    ctx.post({
      key,
      type: 'BILL',
      no: i.docNo,
      date: i.invoiceDate,
      text: `Goods bought: invoice ${i.invoiceNo} of ${i.vendorName ?? 'the supplier'}`,
      legs: [
        { account: 'PURCHASES', dr: value, warehouseId },
        { account: 'INPUT_GST_PENDING', dr: tax, gstin, warehouseId },
        { account: 'TDS_PAYABLE', cr: tds, partyId },
        { account: 'SUPPLIER_PAYABLE', cr: value + tax - tds, partyId, warehouseId },
      ],
    });
    await ctx.doc({
      type: 'SUPPLIER_BILL',
      refId: i.id,
      docNo: i.docNo,
      docDate: i.invoiceDate,
      status: 'APPROVED',
      partyId,
      partyName: i.vendorName,
      partyGstin: i.vendorGstin,
      gstin,
      placeOfSupply: gstin.slice(0, 2),
      warehouseId,
      taxablePaise: value,
      ...gstSplit(tax, i.vendorGstin, gstin),
      totalPaise: value + tax,
      duePaise: value + tax - tds,
      lines: own.map((l) => {
        const gst = share(tax, l.amountPaise, value);
        return {
          variantId: l.variantId,
          sku: l.sku,
          description: l.name ?? l.sku ?? 'Goods',
          qty: l.qty,
          taxablePaise: l.amountPaise,
          ...gstSplit(gst, i.vendorGstin, gstin),
          totalPaise: l.amountPaise + gst,
        };
      }),
      reference: i.invoiceNo,
      meta: { grnNos: i.grnNos, tdsPaise: tds },
      postKey: key,
    });
  },
};

/**
 * A debit note that Finance took out of a vendor payout is used up: nobody may use it a second time
 * in a supplier payment. The note and the charge come from two services in any order, so both call
 * this; the charge remembers what it used.
 */
export const useDebitNote = async (ctx: SyncContext, no: string, vendorId: string) => {
  const rows = await ctx.documents.debitNote(
    ctx.tx,
    no,
    await ctx.party('SUPPLIER', vendorId),
    await ctx.party('VENDOR', vendorId),
  );
  const note = rows.find((r) => r.section === 'SUPPLIER');
  if (note === undefined) return;
  let open = Number(note.paidPaise - note.duePaise);
  for (const charge of rows) {
    const meta = charge.meta as DocumentInput['meta'];
    if (charge.section !== 'DEBIT_NOTE' || meta?.settles !== undefined || open <= 0) continue;
    const used = { documentId: note.id, paise: -Math.min(open, Number(charge.totalPaise)) };
    await ctx.documents.settle(ctx.tx, used);
    await ctx.documents.setMeta(ctx.tx, charge.id, { ...meta, settles: [used] });
    open += used.paise;
  }
};

/**
 * A debit note lowers what we owe the supplier. Goods the vendor still owned were never bought: only
 * our handling charge on them counts.
 */
export const debitNotes: SyncSource<DebitNoteRow> = {
  key: 'debit_notes',
  name: 'Debit notes to suppliers',
  service: 'warehouse',
  path: '/internal/wms/accounting/debit-notes',
  subject: (d) => `Debit note ${d.dnNo}`,
  async apply(ctx, d) {
    const lines = d.lines.filter((l) => l.kind === 'HANDLING' || l.owned);
    const total = lines.reduce((n, l) => n + l.amountPaise + l.taxPaise, 0);
    if (total === 0) return;
    const partyId = await ctx.party('SUPPLIER', d.vendorId, d.vendorName, d.vendorGstin);
    const gstin = ctx.gstinOf(d.warehouseId);
    const date = istDay(new Date(d.decidedAt));
    const warehouseId = d.warehouseId;
    const legs: Leg[] = [{ account: 'SUPPLIER_PAYABLE', dr: total, partyId, warehouseId }];
    const sum = { taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0 };
    const shown: DocumentLine[] = [];
    for (const l of lines) {
      const gst: Gst = gstSplit(l.taxPaise, d.vendorGstin, gstin);
      if (l.kind === 'HANDLING')
        legs.push(
          { account: 'OTHER_INCOME', cr: l.amountPaise, warehouseId },
          ...outputLegs(gst, gstin),
        );
      else
        legs.push(
          { account: 'PURCHASES', cr: l.amountPaise, warehouseId },
          { account: 'INPUT_GST_PENDING', cr: l.taxPaise, gstin, warehouseId },
        );
      sum.taxablePaise += l.amountPaise;
      sum.cgstPaise += gst.cgstPaise;
      sum.sgstPaise += gst.sgstPaise;
      sum.igstPaise += gst.igstPaise;
      shown.push({
        variantId: l.variantId,
        description: l.description,
        qty: l.qty,
        gstRateBp: l.gstRateBp,
        taxablePaise: l.amountPaise,
        ...gst,
        totalPaise: l.amountPaise + l.taxPaise,
      });
    }
    const key = `dn:${d.id}`;
    ctx.post({
      key,
      type: 'BILL',
      no: d.dnNo,
      date,
      text: `Debit note ${d.dnNo} to ${d.vendorName ?? 'the supplier'}${d.reason === null ? '' : `: ${d.reason}`}`,
      legs,
    });
    await ctx.doc({
      type: 'DEBIT_NOTE',
      refId: d.id,
      docNo: d.dnNo,
      docDate: date,
      status: 'APPROVED',
      partyId,
      partyName: d.vendorName,
      partyGstin: d.vendorGstin,
      gstin,
      section: 'SUPPLIER',
      warehouseId,
      ...sum,
      totalPaise: total,
      duePaise: -total,
      lines: shown,
      meta: { reason: d.reason },
      postKey: key,
    });
    await useDebitNote(ctx, d.dnNo, d.vendorId);
  },
};

export const valuations: SyncSource<ValuationRow> = {
  key: 'valuations',
  name: 'Stock valuation',
  service: 'warehouse',
  path: '/internal/wms/accounting/valuations',
  subject: (v) => `Stock valuation ${v.period}`,
  apply(ctx, v) {
    const last = lastDayOf(v.period);
    const missing = v.warehouses.reduce((n, w) => n + w.unitsWithoutCost, 0);
    const legs = (sign: 1 | -1): Leg[] =>
      v.warehouses.flatMap(({ warehouseId, valuePaise }) => [
        { account: 'CLOSING_STOCK', dr: sign * valuePaise, warehouseId },
        { account: 'COGS', cr: sign * valuePaise, warehouseId },
      ]);
    ctx.post(
      {
        key: `val:${v.period}`,
        type: 'VALUATION',
        no: v.period,
        date: last,
        text: `Closing stock ${v.period} (${v.method === 'FIFO' ? 'first in, first out' : 'average cost'})${missing === 0 ? '' : `; ${String(missing)} units without a purchase price count as zero`}`,
        legs: legs(1),
      },
      {
        key: `valr:${v.period}`,
        type: 'VALUATION',
        no: v.period,
        date: firstOfNext(v.period),
        text: `Closing stock ${v.period} becomes the opening stock`,
        legs: legs(-1),
      },
    );
    return Promise.resolve();
  },
};

/** Between two GSTINs of FarmX the goods are taxed, but nothing is sold: the value nets to zero. */
export const transferInvoices: SyncSource<TransferInvoiceRow> = {
  key: 'transfer_invoices',
  name: 'Stock transfers between GSTINs',
  service: 'warehouse',
  path: '/internal/wms/accounting/transfer-invoices',
  subject: (t) => `Stock transfer ${t.trNo}, invoice ${t.docNo}`,
  async apply(ctx, t) {
    const total = t.valuePaise + t.taxPaise;
    const gst = gstSplit(t.taxPaise, t.sourceGstin, t.destGstin);
    const from = { gstin: t.sourceGstin, warehouseId: t.sourceWarehouseId };
    const to = { gstin: t.destGstin, warehouseId: t.destWarehouseId };
    const date = istDay(new Date(t.issuedAt));
    const key = `tri:${t.id}`;
    ctx.post({
      key,
      type: 'TRANSFER',
      no: t.docNo,
      date,
      text: `Stock transfer ${t.trNo} between two GSTINs, invoice ${t.docNo}`,
      legs: [
        { account: 'BRANCH_TRANSFER', dr: total, ...from },
        ...outputLegs(gst, t.sourceGstin),
        { account: 'INPUT_GST_PENDING', dr: t.taxPaise, ...to },
        { account: 'BRANCH_TRANSFER', cr: total, ...to },
      ],
    });
    await ctx.doc({
      type: 'TRANSFER',
      refId: t.id,
      docNo: t.docNo,
      docDate: date,
      status: 'ISSUED',
      partyName: 'FarmX, other registration',
      partyGstin: t.destGstin,
      gstin: t.sourceGstin,
      placeOfSupply: t.destGstin.slice(0, 2),
      section: 'B2B',
      warehouseId: t.sourceWarehouseId,
      taxablePaise: t.valuePaise,
      ...gst,
      totalPaise: total,
      reference: t.trNo,
      meta: { ewayNo: t.ewayNo },
      postKey: key,
    });
  },
};

export const stockLosses: SyncSource<StockLossRow> = {
  key: 'stock_losses',
  name: 'Losses of own stock and claims',
  service: 'warehouse',
  path: '/internal/wms/accounting/stock-losses',
  events: { 'shipment.status_changed.v1': 10_000 },
  subject: (r) =>
    `${r.kind === 'CLAIM' ? 'Claim on the logistics partner' : 'Stock loss'} ${r.no ?? ''}`,
  async apply(ctx, r) {
    const date = istDay(new Date(r.updatedAt));
    const value = r.lines.reduce((n, l) => n + l.qty * l.unitCostPaise, 0);
    const gst = r.lines.reduce(
      (n, l) => n + share(l.qty * l.unitCostPaise, l.gstRateBp, 10_000),
      0,
    );
    const units = r.lines.reduce((n, l) => n + l.qty, 0);
    const warehouseId = r.warehouseId;
    if (value === 0) {
      // Our own goods without a purchase price cost nothing in the books; a claim still has to be made.
      if (r.borneBy === 'LOGISTICS')
        await ctx.ask({
          kind: 'CLAIM',
          refKey: `${r.kind}:${r.id}`,
          subject: `Claim ${r.no ?? ''} on the logistics partner has no amount`,
          detail: `${String(units)} units (${r.lines.map((l) => l.sku ?? 'a product').join(', ')}) without a purchase price. Agree the amount and enter it as a manual journal: Logistics claims / Stock loss recovered.`,
        });
      return;
    }
    const gstLost = ctx.rule('loss.gst_reversed', date) === true ? gst : 0;
    const gstin = gstLost === 0 ? null : ctx.gstinOf(warehouseId);
    ctx.post({
      key: `wloss:${r.kind}:${r.id}`,
      type: 'STOCK_LOSS',
      no: r.no,
      date,
      text: `${r.kind === 'CLAIM' ? 'Goods damaged by the logistics partner' : 'Own stock lost'}: ${String(units)} units${r.no === null ? '' : `, ${r.no}`}${r.reason === null ? '' : ` (${r.reason})`}`,
      legs: [
        ...(r.kind === 'CLAIM'
          ? []
          : [
              { account: 'STOCK_LOSS', dr: value, warehouseId },
              { account: 'STOCK_LOSS', dr: gstLost, gstin, warehouseId, note: ITC_LOST },
              { account: 'COGS', cr: value, warehouseId },
              { account: 'INPUT_GST_PENDING', cr: gstLost, gstin, warehouseId },
            ]),
        ...(r.borneBy === 'LOGISTICS'
          ? [
              { account: 'LOGISTICS_CLAIMS', dr: value + gstLost, warehouseId },
              { account: 'LOSS_RECOVERED', cr: value + gstLost, warehouseId },
            ]
          : []),
      ],
    });
  },
};
