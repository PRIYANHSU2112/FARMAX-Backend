/**
 * D-77 W14 pure rules (no I/O, unit-tested): who pays a write-off, expiry buckets and the
 * near-expiry ladder, hold reasons. Fixed in code (rules are not configurable, §19 preamble).
 */

import { isVendorOwned } from '../stock/index.js';

export const WRITE_OFF_REASONS = ['EXPIRY', 'AGEING', 'VENDOR_CAUSED', 'DAMAGE', 'LOSS'] as const;
export type WriteOffReason = (typeof WRITE_OFF_REASONS)[number];

/** Vendor risk under SOR / JIT (expiry, unsold ageing BL-09, inbound / manufacturer fault). */
const VENDOR_RISK: ReadonlySet<WriteOffReason> = new Set(['EXPIRY', 'AGEING', 'VENDOR_CAUSED']);

/**
 * Who bears a written-off line (D-76 K5 #50): the vendor for vendor-risk reasons on stock it
 * owns; FarmX for its own stock and for damage / loss in its custody (Decision 10).
 */
export const borneBy = (reason: WriteOffReason, ownerType: string): 'FARMX' | 'VENDOR' =>
  isVendorOwned(ownerType) && VENDOR_RISK.has(reason) ? 'VENDOR' : 'FARMX';

export const HOLD_REASONS = [
  'DAMAGE',
  'TEMPERATURE',
  'CONTAMINATION',
  'COA_FAIL',
  'LABEL_ERROR',
  'CUSTOMER_COMPLAINT',
  'RECALL',
  'SUSPECTED_COUNTERFEIT',
  'OTHER',
  // D-77 W19.06: SOR past its return window (held by the daily job, then returned to the vendor).
  'SOR_AGEING',
] as const;

export const DISPOSITIONS = ['RELEASE', 'RTV', 'DISPOSAL'] as const;
export type Disposition = (typeof DISPOSITIONS)[number];

/** Non-overlapping near-expiry buckets, days to expiry inclusive (fixes the old 30 ⊂ 90 overlap). */
export const EXPIRY_BUCKETS = {
  '0-30': [0, 30],
  '31-60': [31, 60],
  '61-90': [61, 90],
} as const satisfies Record<string, readonly [number, number]>;
export type ExpiryBucket = keyof typeof EXPIRY_BUCKETS | 'expired';

/** Near-expiry action ladder (W14.04). */
export const ladderTier = (daysToExpiry: number): { tier: string; label: string } =>
  daysToExpiry < 0
    ? { tier: 'EXPIRED', label: 'Expired: return or dispose' }
    : daysToExpiry <= 30
      ? { tier: 'RETURN_OR_LIQUIDATE', label: 'Return to vendor or liquidate' }
      : daysToExpiry <= 60
        ? { tier: 'MARKDOWN', label: 'Sell first / markdown' }
        : { tier: 'WATCH', label: 'Watch: allocate first (FEFO)' };

/** Days from `today` (IST date) to `expiry` (date); null when unknown. */
export const daysTo = (expiry: Date | null, today: Date): number | null =>
  expiry === null ? null : Math.round((expiry.getTime() - today.getTime()) / 86_400_000);

/** Hold flow: ACTIVE → UNDER_INVESTIGATION → DISPOSITION_PENDING → CLOSED; ACTIVE → CANCELLED. */
export const OPEN_HOLD = ['ACTIVE', 'UNDER_INVESTIGATION', 'DISPOSITION_PENDING'] as const;

/** Spread `qty` over positions in order (largest first is the caller's choice). */
export const spread = <T extends { id: string; have: number }>(
  rows: readonly T[],
  qty: number,
): { row: T; qty: number }[] => {
  const out: { row: T; qty: number }[] = [];
  let left = qty;
  for (const r of rows) {
    if (left === 0) break;
    const n = Math.min(left, r.have);
    if (n > 0) out.push({ row: r, qty: n });
    left -= n;
  }
  return left === 0 ? out : [];
};
