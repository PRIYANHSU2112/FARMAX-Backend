/**
 * D-74 shared bin compatibility (pure, unit-tested). One check used by put-away suggest / allocate /
 * verify / confirm, replenishment, bin transfer and `POST /stock/moves`. Callers load the facts in
 * one batched read; this decides. Non-capacity reasons → 422 INCOMPATIBLE_BIN; only capacity
 * reasons → 409 INSUFFICIENT_CAPACITY. Storage rules are ENFORCED here.
 */
export const COMPAT_REASONS = [
  'TEMPERATURE',
  'CATEGORY_NOT_ALLOWED',
  'SECURE_ZONE',
  'FOOD_GRADE',
  'HAZARD',
  'SEGREGATION',
  'PURPOSE',
  'FIXED_BIN',
  'WEIGHT',
  'VOLUME',
  'UNITS',
  'FROZEN',
  'BLOCKED',
] as const;
export type CompatReason = (typeof COMPAT_REASONS)[number];
export const CAPACITY_REASONS: ReadonlySet<CompatReason> = new Set(['WEIGHT', 'VOLUME', 'UNITS']);

/** Zone classes a SKU's temperature class may be stored in (ambient may sit in controlled ambient). */
export const TEMP_ALLOWED: Readonly<Record<string, readonly string[]>> = {
  AMB: ['AMB', 'AMB_CTL'],
  AMB_CTL: ['AMB_CTL'],
  CC_REF: ['CC_REF'],
  CC_FRZ: ['CC_FRZ'],
  HAZ: ['HAZ'],
};

/** Drug schedules that must sit in a secure (Rx cage / vault) zone. */
export const SECURE_SCHEDULES: ReadonlySet<string> = new Set(['H1', 'X']);

export interface CompatZone {
  id: string;
  status: string;
  temperatureClass: string;
  isSecure: boolean;
  isFoodGrade: boolean;
  productCategoryIds: readonly string[];
  /** STORAGE · QUARANTINE */
  purpose: string;
}

export interface CompatBin {
  id: string;
  code: string;
  status: string;
  /** STORAGE · PICK_FACE · STAGING · QUARANTINE */
  binType: string;
  fixedVariantId: string | null;
  /** null = no unit limit. */
  maxUnits: number | null;
  maxWeightKg: number;
  volumeM3: number;
  zone: CompatZone;
  /** Physical stock in the bin + open allocations of other tasks (kg / m³ over known SKUs). */
  used: { units: number; kg: number; m3: number };
  frozen: boolean;
  /** An OPEN bin exception (BIN_*) blocks allocation. */
  openException: boolean;
  /** Catalog category ids (whole paths) of the stock already in the bin's zone (segregation). */
  zoneCategoryIds: ReadonlySet<string>;
}

export interface CompatItem {
  variantId: string;
  temperatureClass: string;
  /** Category ids root → self. */
  categoryPath: readonly string[];
  drugSchedule: string | null;
  hazardClass: string | null;
  weightGrams: number | null;
  /** L×W×H of one unit in m³ (null = dimensions unknown). */
  unitM3: number | null;
  qty: number;
  /** STORE = sellable / QC stock; QUARANTINE = rejected / damaged stock. */
  intent: 'STORE' | 'QUARANTINE';
}

export interface CompatRule {
  type: 'SEGREGATION' | 'HAZARD_CLASS' | 'FOOD_GRADE_ZONE' | 'INCOMPATIBLE';
  subjectCategoryIds: readonly string[];
  keepAwayCategoryIds: readonly string[];
  allowedZoneId: string | null;
}

export interface CompatResult {
  ok: boolean;
  reasons: CompatReason[];
  after: { units: number; kg: number | null; m3: number | null };
  max: { units: number | null; kg: number; m3: number };
}

const overlaps = (a: readonly string[], b: Iterable<string>): boolean => {
  const set = new Set(a);
  for (const x of b) if (set.has(x)) return true;
  return false;
};

/** mm → m³ for one unit (null when any side is unknown). */
export const unitM3 = (l: number | null, w: number | null, h: number | null): number | null =>
  l === null || w === null || h === null || l <= 0 || w <= 0 || h <= 0 ? null : (l * w * h) / 1e9;

export function checkBin(
  bin: CompatBin,
  item: CompatItem,
  rules: readonly CompatRule[],
): CompatResult {
  const r = new Set<CompatReason>();
  const z = bin.zone;
  if (bin.status !== 'ACTIVE' || z.status !== 'ACTIVE' || bin.openException) r.add('BLOCKED');
  if (bin.frozen) r.add('FROZEN');
  if (
    !(TEMP_ALLOWED[item.temperatureClass] ?? [item.temperatureClass]).includes(z.temperatureClass)
  )
    r.add('TEMPERATURE');
  if (item.hazardClass !== null && z.temperatureClass !== 'HAZ') r.add('HAZARD');
  if (item.drugSchedule !== null && SECURE_SCHEDULES.has(item.drugSchedule) && !z.isSecure)
    r.add('SECURE_ZONE');
  if (z.productCategoryIds.length > 0 && !overlaps(item.categoryPath, z.productCategoryIds))
    r.add('CATEGORY_NOT_ALLOWED');
  const quarantineBin = bin.binType === 'QUARANTINE' || z.purpose === 'QUARANTINE';
  if (item.intent === 'QUARANTINE' ? !quarantineBin : quarantineBin || bin.binType === 'STAGING')
    r.add('PURPOSE');
  if (bin.fixedVariantId !== null && bin.fixedVariantId !== item.variantId) r.add('FIXED_BIN');

  for (const rule of rules) {
    const subject = overlaps(item.categoryPath, rule.subjectCategoryIds);
    const keepAway = overlaps(item.categoryPath, rule.keepAwayCategoryIds);
    const wrongZone = rule.allowedZoneId !== null && z.id !== rule.allowedZoneId;
    if (rule.type === 'SEGREGATION' || rule.type === 'INCOMPATIBLE') {
      // Same zone = 0 m apart: one side may not join a zone that holds the other side.
      if (subject && overlaps(rule.keepAwayCategoryIds, bin.zoneCategoryIds)) r.add('SEGREGATION');
      if (keepAway && overlaps(rule.subjectCategoryIds, bin.zoneCategoryIds)) r.add('SEGREGATION');
      if (subject && wrongZone) r.add('SEGREGATION');
    } else if (rule.type === 'FOOD_GRADE_ZONE') {
      if (subject && (rule.allowedZoneId !== null ? wrongZone : !z.isFoodGrade))
        r.add('FOOD_GRADE');
    } else if (
      subject &&
      (rule.allowedZoneId !== null ? wrongZone : z.temperatureClass !== 'HAZ')
    ) {
      r.add('HAZARD');
    }
  }

  const after = {
    units: bin.used.units + item.qty,
    kg: item.weightGrams === null ? null : bin.used.kg + (item.qty * item.weightGrams) / 1000,
    m3: item.unitM3 === null ? null : bin.used.m3 + item.qty * item.unitM3,
  };
  if (bin.maxUnits !== null && after.units > bin.maxUnits) r.add('UNITS');
  if (after.kg !== null && after.kg > bin.maxWeightKg + 1e-9) r.add('WEIGHT');
  if (after.m3 !== null && after.m3 > bin.volumeM3 + 1e-9) r.add('VOLUME');

  const reasons = COMPAT_REASONS.filter((x) => r.has(x));
  return {
    ok: reasons.length === 0,
    reasons,
    after,
    max: { units: bin.maxUnits, kg: bin.maxWeightKg, m3: bin.volumeM3 },
  };
}

/** The error a failed check maps to (capacity-only → 409 INSUFFICIENT_CAPACITY). */
export const compatFailure = (
  reasons: readonly CompatReason[],
): { status: 409 | 422; code: 'INSUFFICIENT_CAPACITY' | 'INCOMPATIBLE_BIN' } =>
  reasons.every((x) => CAPACITY_REASONS.has(x))
    ? { status: 409, code: 'INSUFFICIENT_CAPACITY' }
    : { status: 422, code: 'INCOMPATIBLE_BIN' };
