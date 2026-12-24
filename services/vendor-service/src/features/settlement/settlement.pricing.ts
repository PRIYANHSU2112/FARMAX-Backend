/**
 * D-77 payable math, integer paise only (pure; unit-tested).
 *   RATE        gross = consignment rate × qty − offers this vendor pays for, no commission
 *   COMMISSION  gross = price × qty (as if there were no membership price) − offers this vendor pays
 *               for, commission = max(gross × bps, min fee × qty) (≤ gross)
 *   GST         on (gross − commission) at the term rate, else the SKU rate
 * Offers FarmX pays for never lower the vendor's money (D-84).
 * TRANSFER prices at the order line price; LOSS at the list-price snapshot (selling price, else MRP).
 * shortcut: the GST basis of a commission payable needs CA sign-off (D-77 Future); computed as above.
 */
export interface TermBasis {
  id: string;
  version: number;
  termNo: string;
  basis: string;
  ratePaise: bigint | null;
  commissionBps: number | null;
  minFeePaise: bigint | null;
  gstRateBps: number | null;
}

export interface Amounts {
  unitPaise: bigint | null;
  grossPaise: bigint;
  commissionPaise: bigint;
  gstPaise: bigint;
  amountPaise: bigint;
  gstBps: number;
}

export type Priced =
  ({ ok: true } & Amounts) | { ok: false; reason: 'NO_TERM' | 'NO_PRICE' | 'NO_RATE' };

/** Half-up division of non-negative paise. */
export const divRound = (a: bigint, b: bigint): bigint => (a * 2n + b) / (2n * b);

/** "5.00" (SKU GST %) → 500 basis points. */
export const gstBpsOf = (rate: string | null): number | null =>
  rate === null ? null : Math.round(Number(rate) * 100);

export const price = (
  i: {
    qty: number;
    unitPricePaise: bigint | null;
    skuGstBps: number | null;
    /** Both for all `qty` units, before GST. */
    vendorDiscountPaise?: bigint;
    farmxDiscountPaise?: bigint;
  },
  term: TermBasis | null,
): Priced => {
  if (term === null) return { ok: false, reason: 'NO_TERM' };
  const q = BigInt(i.qty);
  let gross: bigint;
  let commission = 0n;
  let unit: bigint | null = i.unitPricePaise;
  if (term.basis === 'RATE') {
    if (term.ratePaise === null) return { ok: false, reason: 'NO_RATE' };
    unit = term.ratePaise;
    gross = term.ratePaise * q - (i.vendorDiscountPaise ?? 0n);
    if (gross < 0n) gross = 0n;
  } else {
    if (i.unitPricePaise === null) return { ok: false, reason: 'NO_PRICE' };
    gross = i.unitPricePaise * q + (i.farmxDiscountPaise ?? 0n) - (i.vendorDiscountPaise ?? 0n);
    if (gross < 0n) gross = 0n;
    const pct = divRound(gross * BigInt(term.commissionBps ?? 0), 10_000n);
    const min = (term.minFeePaise ?? 0n) * q;
    commission = pct > min ? pct : min;
    if (commission > gross) commission = gross;
  }
  const gstBps = term.gstRateBps ?? i.skuGstBps ?? 0;
  const gst = divRound((gross - commission) * BigInt(gstBps), 10_000n);
  return {
    ok: true,
    unitPaise: unit,
    grossPaise: gross,
    commissionPaise: commission,
    gstPaise: gst,
    amountPaise: gross - commission + gst,
    gstBps,
  };
};

/** First day of the financial year (1 April) a day falls in. */
export const fyStart = (day: string): string => {
  const year = Number(day.slice(0, 4));
  return `${String(day.slice(5, 7) >= '04' ? year : year - 1)}-04-01`;
};

/**
 * D-84 TDS on goods: only the part of the year's purchases above the limit is taxed. `value` (before
 * GST) can be negative (returns): then what was above the limit is taken back.
 */
export const tdsOn = (
  before: bigint,
  value: bigint,
  rule: { bps: number; limitPaise: number },
): bigint => {
  const above = (v: bigint) => (v > BigInt(rule.limitPaise) ? v - BigInt(rule.limitPaise) : 0n);
  const base = above(before + value) - above(before);
  const tax = divRound((base < 0n ? -base : base) * BigInt(rule.bps), 10_000n);
  return base < 0n ? -tax : tax;
};

type Money = Pick<Amounts, 'grossPaise' | 'commissionPaise' | 'gstPaise' | 'amountPaise'>;

/** The money of `qty` units of a priced payable and of the units left; the two always add up to the whole. */
export const split = (
  p: { qty: number } & Omit<Money, 'amountPaise'>,
  qty: number,
): { part: Money; rest: Money } => {
  const share = (v: bigint) => divRound(v * BigInt(qty), BigInt(p.qty));
  const money = (grossPaise: bigint, commissionPaise: bigint, gstPaise: bigint): Money => ({
    grossPaise,
    commissionPaise,
    gstPaise,
    amountPaise: grossPaise - commissionPaise + gstPaise,
  });
  const [g, c, t] = [share(p.grossPaise), share(p.commissionPaise), share(p.gstPaise)];
  return {
    part: money(g, c, t),
    rest: money(p.grossPaise - g, p.commissionPaise - c, p.gstPaise - t),
  };
};

/** A REVERSAL takes back `qty` of the original payable, pro rata (negative amounts). */
export const reverse = (
  orig: {
    qty: number;
    unitPaise: bigint | null;
    grossPaise: bigint;
    commissionPaise: bigint;
    gstPaise: bigint;
  },
  qty: number,
): Amounts => {
  const share = (v: bigint) => -divRound(v * BigInt(qty), BigInt(Math.max(orig.qty, 1)));
  const gross = share(orig.grossPaise);
  const commission = share(orig.commissionPaise);
  const gst = share(orig.gstPaise);
  return {
    unitPaise: orig.unitPaise,
    grossPaise: gross,
    commissionPaise: commission,
    gstPaise: gst,
    amountPaise: gross - commission + gst,
    gstBps: 0,
  };
};
