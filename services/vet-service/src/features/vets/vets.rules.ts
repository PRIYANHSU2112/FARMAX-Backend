import type { Access } from '../../middleware/access.js';

/** Pure vet rules (no I/O; unit-tested). Dates are `YYYY-MM-DD` (IST). */

/** Average rating with one decimal, or null before the first review. */
export const ratingOf = (ratingSum: number, ratingCount: number): number | null =>
  ratingCount === 0 ? null : Math.round((ratingSum / ratingCount) * 10) / 10;

/** "Top Rated": average ≥ the threshold AND enough completed consultations (both settings). */
export const badgeOf = (
  rating: number | null,
  consultCount: number,
  rule: { topRatedMinRating: number; topRatedMinConsults: number },
): 'TOP_RATED' | null =>
  rating !== null && rating >= rule.topRatedMinRating && consultCount >= rule.topRatedMinConsults
    ? 'TOP_RATED'
    : null;

/** Years of practice this calendar year (null when the start year is unknown). */
export const experienceYears = (practiceSince: number | null, today: string): number | null =>
  practiceSince === null ? null : Math.max(0, Number(today.slice(0, 4)) - practiceSince);

/** A registration valid on `today` (inclusive). */
export const registrationValid = (validTill: string, today: string): boolean => validTill >= today;

/** "Verified to 2028": only for a verified registration that is still valid. */
export const verifiedUntilYear = (
  verified: boolean,
  validTill: string,
  today: string,
): number | null =>
  verified && registrationValid(validTill, today) ? Number(validTill.slice(0, 4)) : null;

/**
 * Who may see / change a vet (D-63): a GLOBAL grant covers every vet; a WAREHOUSE grant covers
 * the WAREHOUSE vets of that warehouse only; FREELANCE vets need GLOBAL.
 */
export const canAccessVet = (
  access: Access,
  vet: { kind: string; nodeId: string | null },
  key: string,
): boolean =>
  vet.kind === 'FREELANCE' || vet.nodeId === null
    ? access.isGlobal(key)
    : access.can(key, vet.nodeId);
