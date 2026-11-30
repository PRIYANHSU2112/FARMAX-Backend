import { createHmac, timingSafeEqual } from 'node:crypto';

import type { VetConfig } from '../config/index.js';
import { canonicalJson } from './jcs.js';

/**
 * Prescription signatures and public-link tokens (D-63 #52). signatureHash = HMAC-SHA256(key[kid],
 * canonical JSON of the signed fields) — decimals and dates are strings in the payload, so the
 * hash is identical on any machine. Old kids stay configured so old signatures still verify.
 */
export class RxSigner {
  private readonly keys: Map<string, string>;
  readonly kid: string;

  constructor(config: Pick<VetConfig, 'RX_SIGNING_KEYS' | 'RX_SIGNING_KID'>) {
    this.keys = new Map(
      config.RX_SIGNING_KEYS.split(',').map((pair) => {
        const at = pair.indexOf(':');
        return [pair.slice(0, at), pair.slice(at + 1)] as const;
      }),
    );
    if (!this.keys.has(config.RX_SIGNING_KID))
      throw new Error(`RX_SIGNING_KID "${config.RX_SIGNING_KID}" is not in RX_SIGNING_KEYS`);
    this.kid = config.RX_SIGNING_KID;
  }

  sign(payload: unknown): { kid: string; hash: string } {
    return { kid: this.kid, hash: this.mac(this.kid, canonicalJson(payload)) };
  }

  verify(payload: unknown, kid: string, hash: string): boolean {
    if (!this.keys.has(kid) || !/^[0-9a-f]{64}$/.test(hash)) return false;
    return timingSafeEqual(
      Buffer.from(this.mac(kid, canonicalJson(payload)), 'hex'),
      Buffer.from(hash, 'hex'),
    );
  }

  /** Public link token `<id>.<kid>.<mac32>` (the row holds expiry / revocation). */
  token(id: string): string {
    return `${id}.${this.kid}.${this.mac(this.kid, `share:${id}`).slice(0, 32)}`;
  }

  /** The id of a well-formed, correctly signed token; null otherwise. */
  tokenId(token: string): string | null {
    const [id, kid, mac] = token.split('.');
    if (id === undefined || kid === undefined || mac === undefined || !this.keys.has(kid))
      return null;
    if (!/^[0-9a-f-]{36}$/.test(id) || !/^[0-9a-f]{32}$/.test(mac)) return null;
    const expected = this.mac(kid, `share:${id}`).slice(0, 32);
    return timingSafeEqual(Buffer.from(expected), Buffer.from(mac)) ? id : null;
  }

  private mac(kid: string, text: string): string {
    return createHmac('sha256', this.keys.get(kid) ?? '')
      .update(text)
      .digest('hex');
  }
}
