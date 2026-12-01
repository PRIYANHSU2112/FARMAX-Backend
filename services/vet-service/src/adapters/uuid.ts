import { createHash, randomBytes } from 'node:crypto';

/**
 * RFC 9562 UUID v7 (time-ordered), generated in the app when the id is needed before the insert.
 */
export function uuidv7(nowMs: number = Date.now()): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(nowMs, 0, 6);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * RFC 9562 UUID v5 (SHA-1, name-based). Must match order-service: a checkout with an Rx line gets
 * order id = uuidv5(`${userId}:${idempotencyKey}`, CHECKOUT_NS) (a cycle order's key is
 * `direct:<cycle key>`), so vet-service can tell which cycle a reservation belongs to.
 */
export function uuidv5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replaceAll('-', ''), 'hex');
  const hash = createHash('sha1')
    .update(Buffer.concat([ns, Buffer.from(name, 'utf8')]))
    .digest();
  const bytes = hash.subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Same namespace as order-service `CHECKOUT_NS`. */
export const CHECKOUT_NS = '6f0c1d2e-3b4a-5c6d-8e7f-0a1b2c3d4e5f';
