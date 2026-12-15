/** D-79 licence coverage (pure, unit-tested). Dates are IST calendar days 'YYYY-MM-DD'. */

export interface CoverageLicence {
  type: string;
  categoryIds: readonly string[];
  status: string;
  validFrom: string | null;
  expiresOn: string;
}

/** categoryId → licence types that category requires (active, mandatory LICENCE document types). */
export type Requirements = ReadonlyMap<string, readonly string[]>;

export const requirementsOf = (
  types: readonly { key: string; kind: string; categoryIds: readonly string[]; mandatory: boolean; active: boolean }[],
): Map<string, string[]> => {
  const out = new Map<string, string[]>();
  for (const t of types) {
    // A licence type with no categories is not category-bound: it never blocks a category.
    if (t.kind !== 'LICENCE' || !t.mandatory || !t.active) continue;
    for (const c of t.categoryIds) out.set(c, [...(out.get(c) ?? []), t.key]);
  }
  return out;
};

/**
 * coverage[categoryId] for EVERY category that requires a licence: covered on `today` when, for
 * each required type, some VERIFIED licence of that type lists the category and is valid today
 * (validFrom ≤ today ≤ expiresOn). The value is how long it stays covered: per type the farthest
 * expiry, then the earliest of those. null = not covered. Categories needing nothing are absent.
 */
export function computeCoverage(
  licences: readonly CoverageLicence[],
  required: Requirements,
  today: string,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [categoryId, types] of required) {
    // Per required type: the farthest valid expiry (null = that type is missing → not covered).
    const perType = types.map((type) =>
      licences
        .filter(
          (l) =>
            l.status === 'VERIFIED' &&
            l.type === type &&
            l.categoryIds.includes(categoryId) &&
            (l.validFrom === null || l.validFrom <= today) &&
            l.expiresOn >= today,
        )
        .reduce<string | null>((best, l) => (best === null || l.expiresOn > best ? l.expiresOn : best), null),
    );
    out[categoryId] = perType.some((d) => d === null) ? null : (perType as string[]).reduce((min, d) => (d < min ? d : min));
  }
  return out;
}

/** The earliest covered date (display only); null when nothing is covered or nothing is required. */
export const earliestCover = (coverage: Readonly<Record<string, string | null>>): string | null =>
  Object.values(coverage).reduce<string | null>((min, d) => (d !== null && (min === null || d < min) ? d : min), null);

/** True when the category may get new quotations / POs / dispatches today (409 LICENCE_NOT_COVERED otherwise). */
export const coversCategory = (coverage: Readonly<Record<string, string | null>>, categoryId: string, today: string): boolean => {
  if (!(categoryId in coverage)) return true;
  const until = coverage[categoryId];
  return until !== null && until !== undefined && until >= today;
};

// ── D-79 P4 licence centre (#109) ──

export type LicenceBand = 'OK' | 'D90' | 'D60' | 'D30' | 'EXPIRED';
const BAND_ORDER: readonly LicenceBand[] = ['OK', 'D90', 'D60', 'D30', 'EXPIRED'];

/** Days left (negative = expired) and the 90 / 60 / 30 band of a licence valid THROUGH `expiresOn`. */
export const licenceBand = (expiresOn: string, today: string): { daysLeft: number; band: LicenceBand } => {
  const daysLeft = Math.round((Date.parse(expiresOn) - Date.parse(today)) / 86_400_000);
  const band: LicenceBand = daysLeft < 0 ? 'EXPIRED' : daysLeft <= 30 ? 'D30' : daysLeft <= 60 ? 'D60' : daysLeft <= 90 ? 'D90' : 'OK';
  return { daysLeft, band };
};

/** The reminder to send now: a band nearer to expiry than the last one sent, else null. */
export const bandToRemind = (band: LicenceBand, last: string | null): LicenceBand | null =>
  band !== 'OK' && (last === null || BAND_ORDER.indexOf(band) > BAND_ORDER.indexOf(last as LicenceBand)) ? band : null;
