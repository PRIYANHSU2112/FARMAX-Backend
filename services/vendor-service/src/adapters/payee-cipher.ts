import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Vendor payout account numbers (D-77 bank rule exception): AES-256-GCM, `iv | tag | ciphertext`,
 * stored with the key id. `VENDOR_PAYEE_KID` encrypts; every key in the set still decrypts, so keys
 * rotate without re-encrypting. Keys never leave this object.
 */
export class PayeeCipher {
  private readonly keys: Map<string, Buffer>;

  constructor(
    keySet: string,
    readonly kid: string,
  ) {
    this.keys = new Map(
      keySet.split(',').map((pair) => {
        const at = pair.indexOf(':');
        const key = Buffer.from(pair.slice(at + 1), 'base64');
        if (key.length !== 32) throw new Error('VENDOR_PAYEE_KEYS: every key must be 32 bytes');
        return [pair.slice(0, at), key];
      }),
    );
    if (!this.keys.has(kid)) throw new Error('VENDOR_PAYEE_KID is not in VENDOR_PAYEE_KEYS');
  }

  encrypt(plain: string): { cipher: Uint8Array<ArrayBuffer>; kid: string } {
    const iv = randomBytes(IV_BYTES);
    const c = createCipheriv('aes-256-gcm', this.key(this.kid), iv);
    const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return { cipher: new Uint8Array(Buffer.concat([iv, c.getAuthTag(), body])), kid: this.kid };
  }

  decrypt(blob: Uint8Array, kid: string): string {
    const buf = Buffer.from(blob);
    const d = createDecipheriv('aes-256-gcm', this.key(kid), buf.subarray(0, IV_BYTES));
    d.setAuthTag(buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([d.update(buf.subarray(IV_BYTES + TAG_BYTES)), d.final()]).toString('utf8');
  }

  private key(kid: string): Buffer {
    const k = this.keys.get(kid);
    if (k === undefined) throw new Error(`payee key ${kid} is not configured`);
    return k;
  }
}
