/** D-77 W12 / W21.08 transfer rules (pure, unit-tested). */
import { EWAY_NO } from '../../middleware/http.js';

export type DocKind = 'DC' | 'STI';
export type Treatment = 'SAME_GSTIN' | 'INTER_GSTIN';

/**
 * Same GSTIN on both ends = a delivery challan (movement inside one registration); different GSTINs
 * = a stock-transfer invoice (a supply between distinct persons, CGST Act Sch. I). null = a GSTIN
 * is missing (the document cannot be issued: 409 GSTIN_MISSING).
 */
export const docKindFor = (
  sourceGstin: string | null,
  destGstin: string | null,
): { kind: DocKind; treatment: Treatment } | null => {
  if (sourceGstin === null || destGstin === null) return null;
  return sourceGstin === destGstin
    ? { kind: 'DC', treatment: 'SAME_GSTIN' }
    : { kind: 'STI', treatment: 'INTER_GSTIN' };
};

/** E-way bill needed above the configured consignment value (Rule 138, ₹50,000 default). */
export const ewayRequired = (valuePaise: number, thresholdPaise: number): boolean =>
  valuePaise > thresholdPaise;

/** A NIC e-way bill number: 12 digits, or 14 from 1 Jan 2027. */
export const isEwayNo = (s: string): boolean => EWAY_NO.test(s);

/** GST on a stock-transfer invoice line (paise, half-up); a challan carries no tax. */
export const lineTax = (valuePaise: number, gstRate: number | null, kind: DocKind): number =>
  kind === 'DC' || gstRate === null ? 0 : Math.round((valuePaise * gstRate) / 100);

export interface Lane {
  sourceMinQty: number;
  destReorderPoint: number;
  destTargetQty: number;
  ruleType: 'REORDER_POINT' | 'DEMAND';
  coverDays: number;
}

/**
 * W12.09 / W21.08: when the destination (available + inbound) is at or below its reorder point,
 * top it up to the target (DEMAND: at least 30-day issues / 30 × cover days), never taking the
 * source below its minimum. 0 = nothing to suggest.
 */
export const suggestQty = (
  lane: Lane,
  f: { destAvailable: number; inbound: number; sourceAvailable: number; issued30: number },
): { targetQty: number; qty: number } => {
  const demand = lane.ruleType === 'DEMAND' ? Math.ceil((f.issued30 / 30) * lane.coverDays) : 0;
  const targetQty = Math.max(lane.destTargetQty, demand);
  const have = f.destAvailable + f.inbound;
  if (have > lane.destReorderPoint) return { targetQty, qty: 0 };
  const spare = f.sourceAvailable - lane.sourceMinQty;
  return { targetQty, qty: Math.max(0, Math.min(targetQty - have, spare)) };
};

/** IST calendar day (YYYY-MM-DD) of an instant. */
export const istDay = (d: Date): string =>
  new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/** Units still unaccounted on a line (neither received nor under a claim). */
export const openQty = (l: { qty: number; receivedQty: number; claimedQty: number }): number =>
  l.qty - l.receivedQty - l.claimedQty;
