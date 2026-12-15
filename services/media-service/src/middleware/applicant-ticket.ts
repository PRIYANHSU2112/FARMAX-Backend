import { createHmac, timingSafeEqual } from 'node:crypto';

import { ForbiddenError, RateLimitError } from '@farmx/common/errors';
import { hitRateLimit, mediaKeys } from '@farmx/infra/redis';
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

import { UPLOAD_WINDOW_SECONDS, rateLimitUploads } from './rate-limit.js';
import { requireAuth } from './require-auth.js';

export const APPLICANT_TICKET_HEADER = 'x-applicant-ticket';
/** One vendor application uploads its KYC set (≈ 10 files) plus a few retries. */
const APPLICANT_UPLOAD_LIMIT = 40;

/** Applicant id a valid ticket names (set by `requireUploader`). */
const APPLICANTS = new WeakMap<FastifyRequest, string>();
export const applicantOf = (request: FastifyRequest): string | undefined => APPLICANTS.get(request);

/**
 * D-79: a vendor applicant has no FarmX account. vendor-service issues a 5-minute ticket
 * `base64url({a: applicationId, p: 'vendor_kyc', exp}).hmac` signed with INTERNAL_SERVICE_TOKEN;
 * it allows ONE purpose (vendor_kyc), and the receipt's uploaderId is the application id.
 * Exported for tests. Returns the application id, or null when the ticket is not acceptable.
 */
export function verifyApplicantTicket(
  ticket: string,
  secret: string,
  nowSec: number,
): string | null {
  const [body, mac] = ticket.split('.');
  if (body === undefined || mac === undefined || body.length > 400) return null;
  const want = createHmac('sha256', secret).update(body).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      a?: unknown;
      p?: unknown;
      exp?: unknown;
    };
    if (
      p.p !== 'vendor_kyc' ||
      typeof p.a !== 'string' ||
      !/^[0-9a-f-]{36}$/.test(p.a) ||
      typeof p.exp !== 'number' ||
      p.exp < nowSec
    )
      return null;
    return p.a;
  } catch {
    return null;
  }
}

/** preHandler: a signed-in user (requireAuth + per-user limit), or a vendor applicant ticket for `purpose=vendor_kyc`. */
export const requireUploader: preHandlerAsyncHookHandler = async function (request, reply) {
  const ticket = request.headers[APPLICANT_TICKET_HEADER];
  if (typeof ticket !== 'string') {
    await requireAuth.call(this, request, reply);
    await rateLimitUploads.call(this, request, reply);
    return;
  }
  const secret = request.diScope.resolve('config').INTERNAL_SERVICE_TOKEN;
  const purpose = (request.query as { purpose?: string }).purpose;
  const applicationId =
    secret === undefined || purpose !== 'vendor_kyc'
      ? null
      : verifyApplicantTicket(ticket, secret, Math.floor(Date.now() / 1000));
  if (applicationId === null)
    throw new ForbiddenError('This upload link has expired; reopen the application');
  const result = await hitRateLimit(
    request.diScope.resolve('redis'),
    mediaKeys.uploadRateLimit(`app:${applicationId}`),
    APPLICANT_UPLOAD_LIMIT,
    UPLOAD_WINDOW_SECONDS,
  );
  if (!result.allowed) {
    void reply.header('retry-after', String(result.retryAfterSeconds));
    throw new RateLimitError(result.retryAfterSeconds);
  }
  APPLICANTS.set(request, applicationId);
};
