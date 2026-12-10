import { createHmac, timingSafeEqual } from 'node:crypto';

/** What a serve token proves: this ad was served to this farm on this IST day. */
export interface ServeClaims {
  /** booking id */
  b: string;
  /** farm id */
  f: string;
  /** user id (the token is accepted only from the same user) */
  u: string;
  /** placement code */
  p: string;
  /** IST day served */
  d: string;
  /** mandal key + primary production type of the farm (farm-free delivery cells) */
  m: string;
  t: string;
  /** advertised product / pack (last-click attribution) */
  pr: string | null;
  va: string | null;
  /** issued at, epoch seconds */
  iat: number;
}

/** Events may be replayed up to 7 days late; a token older than 8 days is refused. */
export const SERVE_TOKEN_MAX_AGE_SECONDS = 8 * 86_400;

const mac = (secret: string, body: string) =>
  createHmac('sha256', secret).update(body).digest('base64url');

/**
 * `base64url(json).kid.base64url(hmacSha256)`. Every key in ADS_SERVE_KEYS verifies, so keys
 * rotate by adding a new kid, switching ADS_SERVE_KID, and dropping the old kid 8 days later.
 */
export class ServeTokens {
  private readonly keys: Map<string, string>;

  constructor(
    spec: string,
    private readonly kid: string,
  ) {
    this.keys = new Map(
      spec.split(',').map((pair): [string, string] => {
        const i = pair.indexOf(':');
        return [pair.slice(0, i), pair.slice(i + 1)];
      }),
    );
  }

  sign(claims: ServeClaims): string {
    const secret = this.keys.get(this.kid);
    if (secret === undefined) throw new Error('ADS_SERVE_KID has no key');
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${body}.${this.kid}.${mac(secret, body)}`;
  }

  /** The claims, or null when the token is forged, unknown or too old. */
  verify(token: string, now = Date.now()): ServeClaims | null {
    const [body, kid, sig, extra] = token.split('.');
    if (body === undefined || kid === undefined || sig === undefined || extra !== undefined)
      return null;
    const secret = this.keys.get(kid);
    if (secret === undefined) return null;
    const want = Buffer.from(mac(secret, body));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    try {
      const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ServeClaims;
      const age = now / 1000 - claims.iat;
      return age >= -300 && age <= SERVE_TOKEN_MAX_AGE_SECONDS ? claims : null;
    } catch {
      return null;
    }
  }
}
