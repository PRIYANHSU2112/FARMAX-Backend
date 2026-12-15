/** D-79 P8 liquidation: pure rules (tested in tests/unit/liquidation.test.ts). Money in paise. */

export type Tool = 'FLASH_SALE' | 'COMBO' | 'BXGY' | 'TERRITORY_EVENT' | 'YEAR_END';
export type TierNo = 1 | 2 | 3;
export interface Tier {
  tier: TierNo;
  daysToExpiry: number;
  discountPct: number;
}
export interface Guardrail extends Tier {
  minPct: number;
  maxPct: number;
}

/**
 * Agreed guardrails per tier (CRD §17: Tier 1 at 90 days to expiry, Tier 2 at 60, Tier 3 at 30).
 * shortcut: one set for every vendor and category; read them from the agreement when agreements carry liquidation terms.
 */
export const GUARDRAILS: readonly Guardrail[] = [
  { tier: 1, daysToExpiry: 90, discountPct: 10, minPct: 5, maxPct: 15 },
  { tier: 2, daysToExpiry: 60, discountPct: 20, minPct: 15, maxPct: 30 },
  { tier: 3, daysToExpiry: 30, discountPct: 35, minPct: 30, maxPct: 50 },
];
/** Year-end sales may not stack deeper than this on top of the ladder. */
export const STACKING_CAP_PCT = 40;
/** A year-end sale must be booked this many days before the period starts. */
export const PLAN_BY_DAYS = 14;
/** Day-180 grace before storage is charged (same as warehouse GRACE_DAYS). */
export const DAY180_GRACE_DAYS = 15;
/** Lots this close to the return window show in the day-180 list. */
export const DAY180_WINDOW_DAYS = 30;
export const SOR_ALERT_AGE = 150;

const DAY = 86_400_000;
export const istToday = (now = Date.now()): string => new Date(now + 19_800_000).toISOString().slice(0, 10);
export const plusDays = (day: string, n: number): string => new Date(Date.parse(day) + n * DAY).toISOString().slice(0, 10);
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to.slice(0, 10)) - Date.parse(from.slice(0, 10))) / DAY);
export const rupees = (paise: number): string => (paise / 100).toFixed(2);
export const toPaise = (rupeesText: string | number): number => Math.round(Number(rupeesText) * 100);

/** The ladder in force: the vendor's saved tiers, else the guardrail defaults; guardrails attached. */
export const withGuardrails = (tiers: readonly Tier[] | null): Guardrail[] =>
  GUARDRAILS.map((g) => {
    const t = tiers?.find((x) => x.tier === g.tier);
    return t === undefined ? { ...g } : { ...g, daysToExpiry: t.daysToExpiry, discountPct: t.discountPct };
  });

/** What is wrong with a proposed ladder: every tier given once, % inside its guardrail, days falling Tier 1 → 3. */
export function ladderIssues(tiers: readonly Tier[]): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  for (const g of GUARDRAILS) {
    const i = tiers.findIndex((t) => t.tier === g.tier);
    const t = tiers[i];
    if (t === undefined) {
      add('tiers', `Tier ${String(g.tier)} is missing`);
      continue;
    }
    if (tiers.filter((x) => x.tier === g.tier).length > 1) add(`tiers.${String(i)}.tier`, `Tier ${String(g.tier)} is given twice`);
    if (t.discountPct < g.minPct || t.discountPct > g.maxPct) add(`tiers.${String(i)}.discountPct`, `must be ${String(g.minPct)}–${String(g.maxPct)}%`);
    if (!Number.isInteger(t.daysToExpiry) || t.daysToExpiry < 1 || t.daysToExpiry > 365) add(`tiers.${String(i)}.daysToExpiry`, 'must be 1–365 days');
  }
  const sorted = [...tiers].sort((a, b) => a.tier - b.tier);
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (prev !== undefined && cur !== undefined && cur.daysToExpiry >= prev.daysToExpiry)
      add('tiers', `Tier ${String(cur.tier)} must start closer to expiry than Tier ${String(prev.tier)}`);
  }
  return issues;
}

/** A Tier 3 value changed (or a first ladder sets Tier 3 off the default): the category manager decides. */
export const isDeep = (before: readonly Tier[], after: readonly Tier[]): boolean => {
  const a = before.find((t) => t.tier === 3);
  const b = after.find((t) => t.tier === 3);
  return a?.daysToExpiry !== b?.daysToExpiry || a?.discountPct !== b?.discountPct;
};

/** Ladder tier of a batch by days to expiry (0 = not on the ladder yet). Expired counts as Tier 3. */
export const tierFor = (daysToExpiry: number | null, ladder: readonly Tier[]): 0 | TierNo => {
  if (daysToExpiry === null) return 0;
  const by = (n: TierNo) => ladder.find((t) => t.tier === n)?.daysToExpiry ?? 0;
  return daysToExpiry <= by(3) ? 3 : daysToExpiry <= by(2) ? 2 : daysToExpiry <= by(1) ? 1 : 0;
};

/** The day a batch moves to its next tier, when that is within a week (else null). */
export const nextTierOn = (daysToExpiry: number | null, ladder: readonly Tier[], today: string): string | null => {
  if (daysToExpiry === null) return null;
  const tier = tierFor(daysToExpiry, ladder);
  const next = ladder.find((t) => t.tier === tier + 1);
  if (next === undefined) return null;
  const inDays = daysToExpiry - next.daysToExpiry;
  return inDays > 0 && inDays <= 7 ? plusDays(today, inDays) : null;
};

/** Suggested tool for a flagged batch (none for locked stock). */
export const recommendedTool = (b: { locked: string | null; tier: number; daysSinceReceipt: number; weeklyOfftake: number }): Tool | 'DAY_180' | null => {
  if (b.locked !== null) return null;
  if (b.daysSinceReceipt >= SOR_ALERT_AGE) return 'DAY_180';
  if (b.tier >= 2) return 'FLASH_SALE';
  if (b.tier === 1) return b.weeklyOfftake < 1 ? 'BXGY' : 'COMBO';
  return null;
};

/** The settlement term that prices the vendor's share (vendor-service settlement). */
export interface FeeTerm {
  basis: string;
  commissionBps: number | null;
  minFeePaise: number | null;
  ratePaise: number | null;
}

/**
 * Money per unit (per bundle for combo / buy-X-get-Y) at a discount. The vendor funds the
 * discount: under a COMMISSION term FarmX keeps its % of the discounted price (≥ min fee); under a
 * RATE term the vendor's rate drops by the discount. Floor = the deepest Tier 3 price.
 */
export function simulate(o: { listPaise: number; units: number; discountPct: number; band: { minPct: number; maxPct: number }; floorPct: number; term: FeeTerm | null }) {
  const gross = o.listPaise * o.units;
  const farmer = Math.round(gross * (1 - o.discountPct / 100));
  let fee = 0;
  if (o.term?.basis === 'COMMISSION' && o.term.commissionBps !== null) fee = Math.max(Math.round((farmer * o.term.commissionBps) / 10_000), (o.term.minFeePaise ?? 0) * o.units);
  else if (o.term?.basis === 'RATE' && o.term.ratePaise !== null) fee = Math.max(farmer - Math.max(o.term.ratePaise * o.units - (gross - farmer), 0), 0);
  const floor = Math.round(gross * (1 - o.floorPct / 100));
  return {
    farmerPrice: rupees(farmer),
    farmxFee: rupees(fee),
    floor: rupees(floor),
    vendorReceipt: rupees(farmer - fee),
    belowFloor: farmer < floor,
    insideGuardrail: o.discountPct >= o.band.minPct && o.discountPct <= o.band.maxPct,
    feeBasis: o.term === null ? 'NOT_AVAILABLE' : o.term.basis,
  };
}

/** Stored programme state → what the vendor sees (dates decide SCHEDULED / LIVE / ENDED once approved). */
export const programmeState = (stored: string, startOn: string, endOn: string, today: string): string =>
  stored !== 'APPROVED' ? stored : today < startOn ? 'SCHEDULED' : today > endOn ? 'ENDED' : 'LIVE';

/** Next calendar year-end (December) and fiscal year-end (March) sale windows from today. */
export function yearEndPeriods(today: string) {
  const y = Number(today.slice(0, 4));
  const dec = today <= `${String(y)}-12-31` ? y : y + 1;
  const mar = today <= `${String(y)}-03-31` ? y : y + 1;
  const periods = [
    { periodId: `CAL-${String(dec)}`, label: `Calendar year-end ${String(dec)}`, kind: 'CALENDAR' as const, from: `${String(dec)}-12-01`, to: `${String(dec)}-12-31` },
    { periodId: `FY-${String(mar)}`, label: `Fiscal year-end FY ${String(mar - 1)}-${String(mar % 100).padStart(2, '0')}`, kind: 'FISCAL' as const, from: `${String(mar)}-03-01`, to: `${String(mar)}-03-31` },
  ];
  return periods.sort((a, b) => a.from.localeCompare(b.from)).map((p) => ({ ...p, planBy: plusDays(p.from, -PLAN_BY_DAYS) }));
}

/** IST day bounds of a programme for the order-service promotion. */
export const istStart = (day: string): Date => new Date(`${day}T00:00:00+05:30`);
export const istEnd = (day: string): Date => new Date(`${day}T23:59:59+05:30`);
