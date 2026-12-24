/** D-84 pure rules (no I/O, unit-tested): who pays for units that came back or never arrived. */

export const GRADES = ['RESELLABLE', 'DAMAGED', 'EXPIRED', 'NOT_ELIGIBLE'] as const;
export const ACTIONS = ['RESTOCK', 'HOLD', 'RTV', 'DISPOSAL'] as const;
export type ReturnAction = (typeof ACTIONS)[number];

/** Bearers a person can choose for a bad or lost unit. */
export const BEARERS = ['VENDOR', 'FARMX', 'LOGISTICS'] as const;
/** NOBODY = good, back in stock; CUSTOMER = not eligible for credit, the sale stands. */
export type Bearer = (typeof BEARERS)[number] | 'NOBODY' | 'CUSTOMER';

/** Suggested bearer by the customer's reason; every other reason is decided at the inspection. */
const BY_REASON: Record<string, Bearer | undefined> = {
  QUALITY_ISSUE: 'VENDOR',
  DAMAGED_IN_TRANSIT: 'LOGISTICS',
  WRONG_ITEM: 'FARMX',
};
export const suggestedBearer = (r: {
  type: string;
  reasonCode: string | null;
  grade: string | null;
}): Bearer | null => {
  if (r.grade === 'RESELLABLE') return 'NOBODY';
  if (r.grade === 'NOT_ELIGIBLE') return 'CUSTOMER';
  // Goods of a failed or short delivery were only ever in the carrier's hands.
  if (r.type !== 'CUSTOMER_RETURN') return 'LOGISTICS';
  return BY_REASON[r.reasonCode ?? ''] ?? null;
};

/**
 * Who pays once this disposition is carried out: a bearer, `null` = still open (on hold), or the
 * reason why the choice is not possible.
 */
export const bearerAfter = (
  grade: string | null,
  action: ReturnAction,
  chosen: Bearer | undefined,
): { bearer: Bearer | null } | { error: 'NOT_ELIGIBLE_TO_VENDOR' | 'BEARER_REQUIRED' } => {
  if (grade === 'NOT_ELIGIBLE')
    return action === 'RTV' ? { error: 'NOT_ELIGIBLE_TO_VENDOR' } : { bearer: 'CUSTOMER' };
  if (action === 'RESTOCK') return { bearer: 'NOBODY' };
  if (action === 'RTV') return { bearer: 'VENDOR' };
  if (action === 'HOLD') return { bearer: null };
  return chosen === undefined ? { error: 'BEARER_REQUIRED' } : { bearer: chosen };
};

/**
 * Does this unit's cost already sit in the books as a loss (or as the cost of a sale that stands)?
 * Then it is worth ₹0 and leaves the owner's stock.
 */
export const costBooked = (bearer: Bearer, vendorOwned: boolean): boolean =>
  bearer === 'CUSTOMER' || (vendorOwned && (bearer === 'FARMX' || bearer === 'LOGISTICS'));

export interface SentLot {
  lineNo: number;
  qty: number;
}

/**
 * Units missing per lot after a short delivery. The delivered units of a line go to its vendor-owned
 * lots first, in order (same rule as the title events), so `lots` must come in that order.
 */
export const missingLots = <T extends SentLot>(
  lots: readonly T[],
  delivered: ReadonlyMap<number, number>,
): (T & { missing: number })[] => {
  const left = new Map(delivered);
  return lots.flatMap((l) => {
    const rest = left.get(l.lineNo) ?? 0;
    const got = Math.min(l.qty, rest);
    left.set(l.lineNo, rest - got);
    return l.qty > got ? [{ ...l, missing: l.qty - got }] : [];
  });
};

/** Takes `qty` units from the lots in order; null when they do not hold that many. */
export const takeLots = <T extends { free: number }>(
  lots: readonly T[],
  qty: number,
): { lot: T; qty: number }[] | null => {
  const out: { lot: T; qty: number }[] = [];
  let left = qty;
  for (const lot of lots) {
    const n = Math.min(left, lot.free);
    if (n > 0) out.push({ lot, qty: n });
    left -= n;
  }
  return left === 0 ? out : null;
};
