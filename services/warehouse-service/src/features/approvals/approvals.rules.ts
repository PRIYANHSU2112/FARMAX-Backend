/**
 * Approval matrix rules (D-74, pure, unit-tested). Admin-only and tiered by size: a subject has
 * tiers 1..n; tier 1 always matches, a higher tier matches when ANY of its thresholds is reached;
 * the highest matching tier decides the GLOBAL permission the approver needs.
 */
export const APPROVAL_SUBJECTS = [
  'STOCK_ADJUSTMENT',
  'RECEIVING_VARIANCE',
  'DEBIT_NOTE',
  'RESTOCK',
  'WRITE_OFF',
  'TRANSFER_CLAIM',
  // D-78 (D3, D4)
  'GRN',
  'LABEL_REPRINT',
] as const;
export type ApprovalSubject = (typeof APPROVAL_SUBJECTS)[number];

/** GLOBAL-only admin keys an approver may need (auth catalog scopes = GLOBAL). */
export const APPROVER_PERMISSIONS = [
  'inventory.adjust',
  'inventory.adjust_major',
  'receiving.variance_approve',
  'receiving.debit_note_approve',
  'inventory.restock_approve',
  'inventory.write_off',
  'receiving.grn_approve',
  'labels.reprint_approve',
] as const;

export const MAX_TIERS = 5;

export interface Tier {
  tier: number;
  minUnits: number | null;
  minPct: number | null;
  /** ₹ value (selling price, else MRP — D-74 decision 2). */
  minValue: number | null;
  permission: string;
  label: string;
}

/** What is being approved: units moved, % of system quantity, ₹ value. */
export interface Measure {
  units: number;
  pct: number | null;
  value: number | null;
}

/** Code defaults until an admin saves a subject (seed of the plan, §12). */
export const DEFAULT_TIERS: Record<ApprovalSubject, readonly Tier[]> = {
  STOCK_ADJUSTMENT: [
    {
      tier: 1,
      minUnits: null,
      minPct: null,
      minValue: null,
      permission: 'inventory.adjust',
      label: 'Inventory admin',
    },
    {
      tier: 2,
      minUnits: 50,
      minPct: 5,
      minValue: 50_000,
      permission: 'inventory.adjust_major',
      label: 'Super Admin',
    },
  ],
  RECEIVING_VARIANCE: [
    {
      tier: 1,
      minUnits: null,
      minPct: null,
      minValue: null,
      permission: 'receiving.variance_approve',
      label: 'Receiving admin',
    },
  ],
  DEBIT_NOTE: [
    {
      tier: 1,
      minUnits: null,
      minPct: null,
      minValue: null,
      permission: 'receiving.debit_note_approve',
      label: 'Finance admin',
    },
  ],
  RESTOCK: [
    {
      tier: 1,
      minUnits: null,
      minPct: null,
      minValue: null,
      permission: 'inventory.restock_approve',
      label: 'Procurement admin',
    },
  ],
  WRITE_OFF: [
    {
      tier: 1,
      minUnits: null,
      minPct: null,
      minValue: null,
      permission: 'inventory.write_off',
      label: 'Super Admin',
    },
  ],
  // D-77 W12.10: transit loss / damage moves stock out of IN_TRANSIT.
  GRN: [
    {
      tier: 1,
      minUnits: null,
      minPct: null,
      minValue: null,
      permission: 'receiving.grn_approve',
      label: 'Receiving admin',
    },
  ],
  LABEL_REPRINT: [
    {
      tier: 1,
      minUnits: null,
      minPct: null,
      minValue: null,
      permission: 'labels.reprint_approve',
      label: 'Label admin',
    },
  ],
  TRANSFER_CLAIM: [
    {
      tier: 1,
      minUnits: null,
      minPct: null,
      minValue: null,
      permission: 'inventory.restock_approve',
      label: 'Procurement admin',
    },
  ],
};

const reached = (t: Tier, m: Measure): boolean =>
  (t.minUnits !== null && Math.abs(m.units) >= t.minUnits) ||
  (t.minPct !== null && m.pct !== null && Math.abs(m.pct) >= t.minPct) ||
  (t.minValue !== null && m.value !== null && Math.abs(m.value) >= t.minValue);

/** Highest matching tier (tier 1 always matches). `tiers` must pass `tierProblems`. */
export const matchTier = (tiers: readonly Tier[], m: Measure): Tier => {
  const sorted = [...tiers].sort((a, b) => a.tier - b.tier);
  let hit = sorted[0];
  if (hit === undefined) throw new Error('a subject needs at least one tier');
  for (const t of sorted.slice(1)) if (reached(t, m)) hit = t;
  return hit;
};

/** Why a tier list is invalid (empty = valid): contiguous 1..n, tier 1 without thresholds. */
export const tierProblems = (tiers: readonly Tier[]): string[] => {
  const out: string[] = [];
  if (tiers.length === 0 || tiers.length > MAX_TIERS)
    out.push(`give 1 to ${String(MAX_TIERS)} tiers`);
  const nums = tiers.map((t) => t.tier).sort((a, b) => a - b);
  if (nums.some((n, i) => n !== i + 1)) out.push('tiers must be numbered 1, 2, 3 … without gaps');
  for (const t of tiers) {
    const hasThreshold = t.minUnits !== null || t.minPct !== null || t.minValue !== null;
    if (t.tier === 1 && hasThreshold) out.push('tier 1 applies to every request: no thresholds');
    if (t.tier > 1 && !hasThreshold)
      out.push(`tier ${String(t.tier)} needs a units, % or value threshold`);
    if (!(APPROVER_PERMISSIONS as readonly string[]).includes(t.permission))
      out.push(`tier ${String(t.tier)}: ${t.permission} is not a GLOBAL approver permission`);
  }
  return out;
};
