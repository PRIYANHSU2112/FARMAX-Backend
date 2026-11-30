import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Canonical JSON (RFC 8785 style for the values vet-service signs): object keys sorted by UTF-16
 * code units, recursively; no whitespace; arrays keep their order. Callers pass decimals and
 * dates as strings, so no float formatting question can arise (D-63 #52).
 */
export const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );

/** Hex HMAC-SHA256 over the canonical JSON of `value`. */
export const hmacJson = (secret: string, value: unknown): string =>
  createHmac('sha256', secret).update(canonicalJson(value)).digest('hex');

/** Constant-time comparison of two hex signatures (false on any length / format mismatch). */
export const sameSignature = (expected: string, given: string | undefined): boolean => {
  if (given === undefined || !/^[0-9a-f]{64}$/i.test(given)) return false;
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(given.toLowerCase(), 'hex'));
};
