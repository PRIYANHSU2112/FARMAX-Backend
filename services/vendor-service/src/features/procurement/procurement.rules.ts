/** D-79 P6 procurement rules (pure, unit-tested). Money in integer paise; days are IST 'YYYY-MM-DD'. */

/** A quotation stands this many days unless the vendor sets validUntil. */
export const QUOTE_DAYS = 30;
/** Three-way match: a quantity / amount difference within this % is WITHIN_TOLERANCE. */
export const MATCH_TOLERANCE_PCT = 2;
/** GST e-way bill threshold: consignments over ₹50,000 need one. */
export const EWAY_LIMIT_PAISE = 5_000_000;

export const QUOTATION_STATUSES = ['DRAFT', 'SUBMITTED', 'ACCEPTED', 'RETURNED', 'REJECTED', 'WITHDRAWN', 'EXPIRED'] as const;
export type QuotationStatus = (typeof QUOTATION_STATUSES)[number];
/** The vendor may edit / submit / withdraw in these. */
export const VENDOR_EDITABLE: readonly string[] = ['DRAFT', 'RETURNED'];

export const LINE_STATES = ['SUGGESTED', 'ACCEPTED', 'AMENDED', 'REMOVED'] as const;
export type LineState = (typeof LINE_STATES)[number];
export const isKept = (state: string): boolean => state === 'ACCEPTED' || state === 'AMENDED';

export const DOC_TYPES = ['PROFORMA', 'CHALLAN', 'EWAY_BILL', 'GOODS_ON_APPROVAL'] as const;
export type DocType = (typeof DOC_TYPES)[number];
export const DOC_LABEL: Record<DocType, string> = {
  PROFORMA: 'Proforma invoice',
  CHALLAN: 'Delivery challan',
  EWAY_BILL: 'E-way bill',
  GOODS_ON_APPROVAL: 'Goods-on-approval note',
};

/** Warehouse PO states a vendor may dispatch against. */
export const OPEN_FOR_DISPATCH: readonly string[] = ['APPROVED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'];

export const toPaise = (rupees: string | number): number => Math.round(Number(rupees) * 100);
export const rupees = (paise: number): string => (paise / 100).toFixed(2);

/** A rate is quotable on `day` when it is in force (effectiveTo inclusive). */
export const rateInForce = (r: { effectiveFrom: string; effectiveTo: string | null }, day: string): boolean =>
  r.effectiveFrom <= day && (r.effectiveTo === null || day <= r.effectiveTo);

/** `day` + n calendar days. */
export const plusDays = (day: string, n: number): string => {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * Papers one dispatch needs: proforma + challan always; the goods-on-approval note when any line is
 * sale-or-return; the e-way bill when the value is over ₹50,000.
 */
export const requiredDocs = (o: { saleOrReturn: boolean; valuePaise: number }): DocType[] => [
  'PROFORMA',
  'CHALLAN',
  ...(o.valuePaise > EWAY_LIMIT_PAISE ? (['EWAY_BILL'] as const) : []),
  ...(o.saleOrReturn ? (['GOODS_ON_APPROVAL'] as const) : []),
];

/** Value of qty at a rate excl. GST plus GST %, in paise. */
export const grossPaise = (qty: number, ratePaise: number, gstPct: number | null): number =>
  Math.round(qty * ratePaise * (1 + (gstPct ?? 0) / 100));

export type MatchState = 'WAITING' | 'MATCHED' | 'WITHIN_TOLERANCE' | 'VARIANCE';

/**
 * One SKU: invoiced (dispatched) qty vs GRN accepted qty, both against the PO qty. WAITING until both
 * sides exist; over the PO is always VARIANCE; variance (₹) = (invoiced − accepted) × PO rate.
 */
export const matchLine = (
  o: { poQty: number; grnQty: number | null; invoiceQty: number | null; ratePaise: number | null },
  tolerancePct = MATCH_TOLERANCE_PCT,
): { state: MatchState; variancePaise: number | null } => {
  if (o.grnQty === null || o.invoiceQty === null) return { state: 'WAITING', variancePaise: null };
  const diff = o.invoiceQty - o.grnQty;
  const variancePaise = o.ratePaise === null ? null : diff * o.ratePaise;
  if (o.invoiceQty > o.poQty || o.grnQty > o.poQty) return { state: 'VARIANCE', variancePaise };
  if (diff === 0) return { state: 'MATCHED', variancePaise };
  const pct = o.invoiceQty === 0 ? 100 : (Math.abs(diff) / o.invoiceQty) * 100;
  return { state: pct <= tolerancePct ? 'WITHIN_TOLERANCE' : 'VARIANCE', variancePaise };
};

/** Proforma total vs the expected value of what was dispatched (both incl. GST). */
export const matchAmounts = (
  proformaPaise: number | null,
  expectedPaise: number | null,
  tolerancePct = MATCH_TOLERANCE_PCT,
): { state: MatchState; variancePaise: number | null } => {
  if (proformaPaise === null || expectedPaise === null) return { state: 'WAITING', variancePaise: null };
  const diff = proformaPaise - expectedPaise;
  if (diff === 0) return { state: 'MATCHED', variancePaise: 0 };
  const pct = expectedPaise === 0 ? 100 : (Math.abs(diff) / expectedPaise) * 100;
  return { state: pct <= tolerancePct ? 'WITHIN_TOLERANCE' : 'VARIANCE', variancePaise: diff };
};

/** Overall state: any VARIANCE wins, then WAITING, then WITHIN_TOLERANCE; else MATCHED. */
export const overall = (states: readonly MatchState[]): MatchState =>
  states.includes('VARIANCE') ? 'VARIANCE' : states.includes('WAITING') || states.length === 0 ? 'WAITING' : states.includes('WITHIN_TOLERANCE') ? 'WITHIN_TOLERANCE' : 'MATCHED';

/** Vendor-facing PO status from the warehouse status and how many dispatches went out. */
export const vendorPoStatus = (status: string, dispatches: number): string => {
  if (status === 'DRAFT') return 'PREPARING';
  if (status === 'PENDING_APPROVAL') return 'AWAITING_APPROVAL';
  if (status === 'APPROVED' || status === 'IN_TRANSIT') return dispatches > 0 ? 'DISPATCHED' : 'APPROVED';
  return status;
};

/** What the vendor must do next (null = nothing). */
export const nextBlocker = (o: { status: string; missingDocs: readonly DocType[]; remainingUnits: number; failedDispatch: boolean }): string | null => {
  if (o.status === 'PREPARING') return 'FarmX is preparing the PO';
  if (o.status === 'AWAITING_APPROVAL') return 'Waiting for FarmX approval';
  if (!OPEN_FOR_DISPATCH.includes(o.status === 'DISPATCHED' ? 'APPROVED' : o.status)) return null;
  if (o.failedDispatch) return 'A dispatch was refused by the warehouse: see the PO';
  if (o.remainingUnits === 0) return 'At the warehouse: waiting for the GRN';
  if (o.missingDocs.length > 0) return `Upload ${o.missingDocs.map((d) => DOC_LABEL[d].toLowerCase()).join(', ')}`;
  return 'Ready to dispatch';
};

export interface LineEdit {
  lineId: string;
  quantity?: number;
  saleOrReturn?: boolean;
  ladder?: string | null;
  state?: LineState;
}
export interface EditableLine {
  lineNo: number;
  quantity: number;
  saleOrReturn: boolean;
  ladder: string | null;
  state: string;
}

/**
 * Applies the vendor's line edits. A kept line needs quantity ≥ 1; a ladder must be one of the agreed
 * ladders. Returns problems as [path, message] (empty = fine).
 */
export const applyEdits = <L extends EditableLine>(lines: readonly L[], edits: readonly LineEdit[], ladders: readonly string[]): { lines: L[]; problems: [string, string][] } => {
  const problems: [string, string][] = [];
  const out = lines.map((l) => ({ ...l }));
  edits.forEach((e, i) => {
    const l = out.find((x) => String(x.lineNo) === e.lineId);
    if (l === undefined) {
      problems.push([`lines.${String(i)}.lineId`, 'is not a line of this quotation']);
      return;
    }
    if (e.quantity !== undefined) l.quantity = e.quantity;
    if (e.saleOrReturn !== undefined) l.saleOrReturn = e.saleOrReturn;
    if (e.ladder !== undefined) l.ladder = e.ladder;
    if (e.state !== undefined) l.state = e.state;
    if (l.ladder !== null && !ladders.includes(l.ladder)) problems.push([`lines.${String(i)}.ladder`, 'is not an agreed ladder']);
    if (isKept(l.state) && l.quantity < 1) problems.push([`lines.${String(i)}.quantity`, 'must be at least 1 for a kept line']);
  });
  return { lines: out, problems };
};
