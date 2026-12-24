import { fromDateColumn, istDay, lastDayOf, monthOf } from '../../shared/clock.js';
import type { DocumentLine, DocumentRow } from '../documents/index.js';
import type { Fact, Leg } from '../ledger/index.js';
import type { SyncContext } from './sync.context.js';
import type { DispatchRow, DraftPurchase, SyncSource, TaxDocumentRow } from './sync.types.js';

const isVoid = (d: DocumentRow) => (d.meta as { void?: boolean }).void === true;
/** The own invoice of a delivery that failed because of the buyer (D-80). */
const isFailedDelivery = (d: DocumentRow) =>
  (d.meta as { failedDelivery?: boolean }).failedDelivery === true;
const issuedAt = (d: DocumentRow) => new Date((d.meta as { issuedAt: string }).issuedAt);

/** Output GST of a document on our GSTIN; `sign` +1 = we owe it, −1 = taken back. */
const outputGst = (d: DocumentRow, sign: 1 | -1): Leg[] =>
  (
    [
      ['OUTPUT_CGST', d.cgstPaise],
      ['OUTPUT_SGST', d.sgstPaise],
      ['OUTPUT_IGST', d.igstPaise],
    ] as const
  ).map(([account, paise]) => ({ account, cr: sign * Number(paise), gstin: d.gstin }));

const linesOf = (d: DocumentRow) => d.lines as unknown as DocumentLine[];
const taxable = (d: DocumentRow, freight: boolean) =>
  linesOf(d).reduce((sum, l) => sum + ((l.kind === 'FREIGHT') === freight ? l.taxablePaise : 0), 0);

/**
 * An invoice whose goods had not left at month end stays in that month's GSTR-1: its GST is owed for
 * that month although nothing is sold yet.
 */
export const undispatchedFact = (inv: DocumentRow): Fact => ({
  key: `undispatched:${inv.refId}`,
  type: 'MONTH_END',
  no: inv.docNo,
  date: lastDayOf(monthOf(fromDateColumn(inv.docDate))),
  text: `GST on invoice ${inv.docNo}: goods had not left by the end of the month`,
  legs: [
    { account: 'GST_UNDISPATCHED', dr: taxOf(inv), gstin: inv.gstin, warehouseId: inv.warehouseId },
    ...outputGst(inv, 1),
  ],
});
const taxOf = (d: DocumentRow) => Number(d.cgstPaise) + Number(d.sgstPaise) + Number(d.igstPaise);

const purchaseFact = async (
  ctx: SyncContext,
  p: DraftPurchase,
  s: { warehouseId: string; no: string; date: string },
): Promise<Fact> => ({
  key: `vsale:${p.allocationId}`,
  type: 'PURCHASE',
  no: s.no,
  date: s.date,
  text: `Purchase of ${String(p.qty)} × ${p.sku ?? 'goods'} from the vendor, sold on ${s.no}`,
  legs: [
    {
      account: 'CONSIGNMENT_COST',
      dr: p.grossPaise - p.commissionPaise,
      warehouseId: s.warehouseId,
    },
    {
      account: 'INPUT_GST_PENDING',
      dr: p.gstPaise,
      gstin: ctx.gstinOf(s.warehouseId),
      warehouseId: s.warehouseId,
    },
    {
      account: 'VENDOR_NOT_DUE',
      cr: p.amountPaise,
      partyId: await ctx.party('VENDOR', p.vendorId),
      warehouseId: s.warehouseId,
    },
  ],
});

const creditNoteFact = (n: DocumentRow, warehouseId: string | null): Fact => ({
  key: `cn:${n.refId}`,
  type: 'CREDIT_NOTE',
  no: n.docNo,
  date: fromDateColumn(n.docDate),
  text: `Credit note ${n.docNo}${n.orderNo === null ? '' : ` for order ${n.orderNo}`}`,
  legs: [
    { account: 'SALES_RETURNS', dr: taxable(n, false), warehouseId },
    { account: 'DELIVERY_INCOME', dr: taxable(n, true), warehouseId },
    ...outputGst(n, -1),
    { account: 'ROUND_OFF', dr: Number(n.roundOffPaise) },
    { account: 'CUSTOMER_ADVANCES', cr: Number(n.totalPaise), partyId: n.partyId },
  ],
});

/**
 * Posts what an invoice means today. Safe to repeat, and right in whatever order the invoice, its
 * credit notes and the dispatch were read:
 *   left the warehouse  → the sale, the purchases of its draft, and its credit notes
 *   voided before that  → nothing, or the month-end GST entry and its reversal when the month changed
 */
export const settleInvoice = async (ctx: SyncContext, inv: DocumentRow): Promise<void> => {
  const shipment =
    inv.shipmentId === null ? null : await ctx.dispatches.draft(ctx.tx, inv.shipmentId);
  const notes = (await ctx.documents.correcting(ctx.tx, inv.refId)).filter(
    (n) => n.type === 'CREDIT_NOTE',
  );
  const voidNote = notes.find(isVoid);
  const docDay = fromDateColumn(inv.docDate);
  // An invoice without a shipment (before shipments existed) is a sale on its own day.
  const left = inv.shipmentId === null ? issuedAt(inv) : (shipment?.dispatchedAt ?? null);
  const current =
    left !== null &&
    (shipment === null ||
      shipment.invoiceNo === '' ||
      shipment.invoiceNo === inv.docNo ||
      issuedAt(inv) > left);

  if (left === null || !current || (voidNote !== undefined && issuedAt(voidNote) < left)) {
    if (voidNote === undefined) return;
    await ctx.documents.setStatus(ctx.tx, inv.id, 'VOID');
    if (shipment?.status === 'READY' && shipment.invoiceNo === inv.docNo)
      await ctx.dispatches.dropDraft(ctx.tx, shipment.shipmentId);
    const noteDay = fromDateColumn(voidNote.docDate);
    if (monthOf(noteDay) === monthOf(docDay) && !(await ctx.isPosted(`undispatched:${inv.refId}`)))
      return;
    ctx.post(undispatchedFact(inv), {
      key: `cn:${voidNote.refId}`,
      type: 'MONTH_END',
      no: voidNote.docNo,
      date: noteDay,
      text: `Credit note ${voidNote.docNo}: invoice ${inv.docNo} of last month never left`,
      legs: [
        {
          account: 'GST_UNDISPATCHED',
          cr: taxOf(voidNote),
          gstin: inv.gstin,
          warehouseId: inv.warehouseId,
        },
        ...outputGst(voidNote, -1),
      ],
    });
    return;
  }

  const day = istDay(left) > docDay ? istDay(left) : docDay;
  const warehouseId = shipment?.warehouseId ?? inv.warehouseId;
  // The GST of an invoice of an earlier month is booked in that month.
  const late =
    monthOf(day) !== monthOf(docDay) || (await ctx.isPosted(`undispatched:${inv.refId}`));
  if (late) ctx.post(undispatchedFact(inv));
  ctx.post({
    key: `sale:${inv.refId}`,
    type: 'SALE',
    no: inv.docNo,
    date: day,
    text: `Sale ${inv.docNo}${inv.orderNo === null ? '' : `, order ${inv.orderNo}`}`,
    legs: [
      { account: 'CUSTOMER_ADVANCES', dr: Number(inv.totalPaise), partyId: inv.partyId },
      { account: 'SALES', cr: taxable(inv, false), warehouseId },
      {
        account: isFailedDelivery(inv) ? 'FAILED_DELIVERY_INCOME' : 'DELIVERY_INCOME',
        cr: taxable(inv, true),
        warehouseId,
      },
      ...(late
        ? [
            {
              account: 'GST_UNDISPATCHED',
              cr: taxOf(inv),
              gstin: inv.gstin,
              warehouseId: inv.warehouseId,
            },
          ]
        : outputGst(inv, 1)),
      { account: 'ROUND_OFF', cr: Number(inv.roundOffPaise) },
    ],
  });
  if (shipment !== null && shipment.invoiceNo === inv.docNo)
    for (const p of shipment.purchases as unknown as DraftPurchase[])
      if (p.atDispatch)
        ctx.post(
          await purchaseFact(ctx, p, {
            warehouseId: shipment.warehouseId,
            no: shipment.shipmentNo,
            date: day,
          }),
        );
  for (const n of notes) ctx.post(creditNoteFact(n, warehouseId));
};

/** Stores a tax document of order-service in the register. */
export const putTaxDocument = async (ctx: SyncContext, d: TaxDocumentRow): Promise<DocumentRow> => {
  const note = d.docType === 'CREDIT_NOTE';
  const shipment = d.shipmentId === null ? null : await ctx.dispatches.draft(ctx.tx, d.shipmentId);
  return ctx.doc({
    type: note ? 'CREDIT_NOTE' : 'SALES_INVOICE',
    refId: d.id,
    docNo: d.docNo,
    docDate: istDay(new Date(d.issuedAt)),
    status: d.status,
    partyId: await ctx.party('CUSTOMER', d.userId, d.buyerName, d.buyerGstin),
    partyName: d.buyerName,
    partyGstin: d.buyerGstin,
    gstin: d.sellerGstin,
    placeOfSupply: d.placeOfSupply,
    section: d.gstr1Section,
    originalRef: d.originalDocId,
    orderId: d.orderId,
    orderNo: d.orderNo,
    shipmentId: d.shipmentId,
    ...(shipment === null ? {} : { warehouseId: shipment.warehouseId }),
    taxablePaise: d.taxablePaise,
    cgstPaise: d.cgstPaise,
    sgstPaise: d.sgstPaise,
    igstPaise: d.igstPaise,
    roundOffPaise: d.roundOffPaise,
    totalPaise: d.grandTotalPaise,
    lines: d.lines.map((l) => ({
      kind: l.kind,
      variantId: l.variantId,
      sku: l.sku,
      description: l.description,
      hsnSac: l.hsnSac,
      qty: l.qty,
      gstRateBp: l.gstRateBp,
      taxablePaise: l.taxablePaise,
      cgstPaise: l.cgstPaise,
      sgstPaise: l.sgstPaise,
      igstPaise: l.igstPaise,
      totalPaise: l.totalPaise,
    })),
    meta: {
      issuedAt: d.issuedAt,
      docType: d.docType,
      supplyType: d.supplyType,
      reverseCharge: d.reverseCharge,
      reason: d.reason,
      irn: d.irn,
      ackNo: d.ackNo,
      ...(d.idempotencyKey.startsWith('cn:void:') ? { void: true } : {}),
      ...(d.idempotencyKey.startsWith('fd:') ? { failedDelivery: true } : {}),
    },
    postKey: `${note ? 'cn' : 'sale'}:${d.id}`,
  });
};

export const taxDocuments: SyncSource<TaxDocumentRow> = {
  key: 'invoices',
  name: 'Invoices and credit notes',
  service: 'order',
  path: '/internal/invoices/accounting',
  events: { 'shipment.dispatched.v1': 1_000, 'payment.refund_initiated.v1': 5_000 },
  subject: (d) => `${d.docType === 'CREDIT_NOTE' ? 'Credit note' : 'Invoice'} ${d.docNo}`,
  async apply(ctx, d) {
    const doc = await putTaxDocument(ctx, d);
    // A credit note read before its invoice waits for it: the invoice posts its notes too.
    const inv =
      doc.type === 'SALES_INVOICE'
        ? doc
        : doc.originalRef === null
          ? null
          : await ctx.documents.one(ctx.tx, 'SALES_INVOICE', doc.originalRef);
    if (inv !== null) await settleInvoice(ctx, inv);
  },
};

export const dispatches: SyncSource<DispatchRow> = {
  key: 'dispatches',
  name: 'Shipments that left',
  service: 'warehouse',
  path: '/internal/wms/accounting/dispatches',
  events: { 'shipment.dispatched.v1': 3_000 },
  subject: (s) => `Shipment ${s.shipmentNo}`,
  async apply(ctx, s) {
    await ctx.dispatches.left(ctx.tx, {
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      orderId: s.orderId,
      warehouseId: s.warehouseId,
      invoiceNo: s.draftInvoiceNo ?? s.invoiceDocNo ?? '',
      dispatchedAt: new Date(s.dispatchedAt),
    });
    for (const inv of await ctx.documents.ofShipment(ctx.tx, s.id, s.warehouseId))
      await settleInvoice(ctx, inv);
  },
};
