// Pure Refer & Earn rules (D-71 plan §7/§10). No I/O: unit-tested directly.
import { createHmac, randomInt } from 'node:crypto';

export type ReferralStatus =
  'ATTACHED' | 'ON_HOLD' | 'REWARDED' | 'REVERSED' | 'EXPIRED' | 'REJECTED' | 'CANCELLED';

export type ReferralFlag = 'SAME_DEVICE' | 'SAME_GSTIN' | 'SAME_PAN' | 'MONTHLY_CAP';

/** Referral status machine; the DB trigger `referral_transition_guard` holds the same pairs. */
export const REFERRAL_TRANSITIONS: Readonly<Record<ReferralStatus, readonly ReferralStatus[]>> = {
  ATTACHED: ['REWARDED', 'ON_HOLD', 'EXPIRED', 'REJECTED', 'CANCELLED'],
  ON_HOLD: ['REWARDED', 'REJECTED', 'CANCELLED'],
  REWARDED: ['REVERSED'],
  REVERSED: [],
  EXPIRED: [],
  REJECTED: [],
  CANCELLED: [],
};

/** Open = can still be rewarded, rejected or cancelled. */
export const OPEN_STATUSES = ['ATTACHED', 'ON_HOLD'] as const;

export const CODE_PATTERN = /^FARMX-[A-Z]{1,10}-[0-9]{3,5}$/;
export const MAX_CODE_ATTEMPTS = 5;

export const normalizeCode = (raw: string): string => raw.trim().toUpperCase();

/** "Lakshmi Prasad" → "LAKSHMI"; no Latin letters → "FARM". Max 10 letters. */
export const codeName = (fullName: string | null): string => {
  const first = (fullName ?? '').trim().split(/\s+/)[0] ?? '';
  const letters = first
    .toUpperCase()
    .replace(/[^A-Z]/g, '')
    .slice(0, 10);
  return letters.length > 0 ? letters : 'FARM';
};

/** FARMX-LAKSHMI-418: 3 digits, 4 after two collisions, 5 after three. */
export const newCode = (name: string, attempt: number, rand = randomInt): string => {
  const digits = attempt < 2 ? 3 : attempt < 3 ? 4 : 5;
  return `FARMX-${name}-${rand(10 ** (digits - 1), 10 ** digits)}`;
};

/** "Lakshmi Prasad" → "L*** P***" (never the raw name). */
export const maskName = (fullName: string | null): string => {
  const words = (fullName ?? '')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) return 'Farmer';
  return words
    .slice(0, 3)
    .map((w) => `${String.fromCodePoint(w.codePointAt(0) ?? 42).toUpperCase()}***`)
    .join(' ');
};

export const DELETED_MASK = 'Deleted user';

export interface HashKey {
  kid: number;
  key: Buffer;
}

/** REFERRAL_HASH_KEYS "kid:hex,…" → keys, the first is the one written. */
export const parseHashKeys = (raw: string | undefined): HashKey[] =>
  (raw ?? '')
    .split(',')
    .filter((p) => p.length > 0)
    .map((p) => {
      const [kid, hex] = p.split(':');
      return { kid: Number(kid), key: Buffer.from(hex ?? '', 'hex') };
    });

/** E.164-ish digits ("+91 98765 43210" → "+919876543210"). */
export const normalizePhone = (phone: string): string => `+${phone.replace(/\D/g, '')}`;

/** HMAC-SHA256 (hex) of the normalised phone: lookup only, never reversible. */
export const phoneHash = (key: Buffer, phone: string): string =>
  createHmac('sha256', key).update(normalizePhone(phone)).digest('hex');

export const intersects = (a: readonly string[], b: readonly string[]): boolean => {
  const set = new Set(a);
  return b.some((x) => set.has(x));
};

/** Soft flags from the claim-time comparison (hashes only; plan §10). */
export const claimFlags = (
  me: { deviceHashes: string[]; gstins: string[]; panHashes: string[] },
  them: { deviceHashes: string[]; gstins: string[]; panHashes: string[] },
): ReferralFlag[] => [
  ...(intersects(me.deviceHashes, them.deviceHashes) ? (['SAME_DEVICE'] as const) : []),
  ...(intersects(me.gstins, them.gstins) ? (['SAME_GSTIN'] as const) : []),
  ...(intersects(me.panHashes, them.panHashes) ? (['SAME_PAN'] as const) : []),
];

/** Share message with {code} / {url} filled in. */
export const shareText = (template: string, code: string, url: string | null): string =>
  template
    .replaceAll('{code}', code)
    .replaceAll('{url}', url ?? '')
    .trim();
