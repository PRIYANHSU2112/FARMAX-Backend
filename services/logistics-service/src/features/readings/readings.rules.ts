/** A logger reading's verdict against the box range (null bounds = no limit). */
export type ReadingStatus = 'COMPLIANT' | 'EXCURSION' | 'DATA_INCOMPLETE';

const within = (v: number, range: { minC: number | null; maxC: number | null }) =>
  (range.minC === null || v >= range.minC) && (range.maxC === null || v <= range.maxC);

/**
 * PICKUP: the current value (and min / max when sent) must be in range. HANDOVER / DROP: the
 * logger's min AND max since the start are required too (missing → DATA_INCOMPLETE): only then is
 * the whole journey known to be in range. A box without a range is always COMPLIANT.
 */
export function classify(
  stage: 'PICKUP' | 'HANDOVER' | 'DROP',
  r: { currentC: number; minC: number | null; maxC: number | null },
  range: { minC: number | null; maxC: number | null },
): ReadingStatus {
  if (range.minC === null && range.maxC === null) return 'COMPLIANT';
  const values = [r.currentC, r.minC, r.maxC].filter((v): v is number => v !== null);
  if (values.some((v) => !within(v, range))) return 'EXCURSION';
  if (stage !== 'PICKUP' && (r.minC === null || r.maxC === null)) return 'DATA_INCOMPLETE';
  return 'COMPLIANT';
}
