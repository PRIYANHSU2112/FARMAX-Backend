import { createHash } from 'node:crypto';

/** Why the vendor asks for a correction (#53). */
export const REASON_CODES = {
  WRONG_VALUE: 'The value is wrong',
  MISSING_VALUE: 'The value is missing',
  REGULATORY_UPDATE: 'Regulatory or label update',
  PACK_CHANGE: 'Pack or packaging changed',
  SPELLING: 'Spelling or formatting',
  OTHER: 'Other',
} as const;
export type ReasonCode = keyof typeof REASON_CODES;

export type ItemState = 'NEW' | 'CHANGED' | 'WAITING' | 'VERIFIED' | 'WAIVED';
export const ITEM_STATES: readonly ItemState[] = ['NEW', 'CHANGED', 'WAITING', 'VERIFIED', 'WAIVED'];

/** sha256 of a field value as the vendor saw it (empty = not filled in). */
export const hashOf = (value: string | null): string => createHash('sha256').update(value ?? '').digest('hex');

/**
 * Item state (#48): an open correction → WAITING; the current revision verified → VERIFIED, waived by
 * staff → WAIVED; verified / waived before but changed since → CHANGED; never checked → NEW.
 */
export function itemState(rev: string, check: { verifiedRev: string | null; waivedRev: string | null } | undefined, openCorrections: number): ItemState {
  if (openCorrections > 0) return 'WAITING';
  if (check?.verifiedRev === rev) return 'VERIFIED';
  if (check?.waivedRev === rev) return 'WAIVED';
  if (check !== undefined && (check.verifiedRev !== null || check.waivedRev !== null)) return 'CHANGED';
  return 'NEW';
}

/** Field state (#49): the value the vendor verified is still the value shown → VERIFIED; another value → CHANGED. */
export const fieldState = (value: string | null, verified: string | undefined): 'VERIFIED' | 'CHANGED' | 'WAITING' =>
  verified === undefined ? 'WAITING' : verified === hashOf(value) ? 'VERIFIED' : 'CHANGED';

/** "100 ml" / "1 kg × 10". */
export const packOf = (size: string, unit: string | null, unitsPerPack: number): string =>
  `${String(Number(size))} ${unit ?? ''}`.trim() + (unitsPerPack > 1 ? ` × ${String(unitsPerPack)}` : '');
