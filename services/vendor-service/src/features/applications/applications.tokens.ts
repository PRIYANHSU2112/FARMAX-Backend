import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * D-79 applicant tokens (HMAC-SHA256, `base64url(json).mac`). The type field keeps them apart, so a
 * resume link never works as a session and the other way round.
 *   session  {t:'s', a: applicationId, n: sessionNo, exp}  30 min, renewed on every call (header)
 *   resume   {t:'r', a: applicationId, j: jti, exp}         72 h, one live per application
 * The upload ticket for media-service is signed with INTERNAL_SERVICE_TOKEN (media verifies it).
 */
export const SESSION_SECONDS = 30 * 60;
export const RESUME_SECONDS = 72 * 3600;
export const TICKET_SECONDS = 5 * 60;

const sign = (secret: string, payload: object): string => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
};

const open = (secret: string, token: string): Record<string, unknown> | null => {
  if (token.length > 600) return null;
  const [body, mac, extra] = token.split('.');
  if (body === undefined || mac === undefined || extra !== undefined) return null;
  const want = createHmac('sha256', secret).update(body).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const p: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return p !== null && typeof p === 'object' ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const live = (p: Record<string, unknown> | null, type: string, nowSec: number): p is Record<string, unknown> & { a: string; exp: number } =>
  p !== null && p.t === type && typeof p.a === 'string' && typeof p.exp === 'number' && p.exp >= nowSec;

export const sessionToken = (secret: string, applicationId: string, sessionNo: number, nowSec: number): string =>
  sign(secret, { t: 's', a: applicationId, n: sessionNo, exp: nowSec + SESSION_SECONDS });

export const readSession = (secret: string, token: string, nowSec: number): { applicationId: string; sessionNo: number } | null => {
  const p = open(secret, token);
  return live(p, 's', nowSec) && typeof p.n === 'number' ? { applicationId: p.a, sessionNo: p.n } : null;
};

export const newJti = (): string => randomBytes(16).toString('hex');

export const resumeToken = (secret: string, applicationId: string, jti: string, expSec: number): string => sign(secret, { t: 'r', a: applicationId, j: jti, exp: expSec });

export const readResume = (secret: string, token: string, nowSec: number): { applicationId: string; jti: string } | null => {
  const p = open(secret, token);
  return live(p, 'r', nowSec) && typeof p.j === 'string' ? { applicationId: p.a, jti: p.j } : null;
};

/** media-service `X-Applicant-Ticket` (purpose vendor_kyc only). */
export const uploadTicket = (internalToken: string, applicationId: string, nowSec: number): string =>
  sign(internalToken, { a: applicationId, p: 'vendor_kyc', exp: nowSec + TICKET_SECONDS });
