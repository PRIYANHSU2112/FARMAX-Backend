import { ForbiddenError, UnauthorizedError } from '@farmx/common/errors';
import { ok } from '@farmx/common/response';
import type { Cradle } from '@fastify/awilix';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { byTrustedIp } from '../../middleware/trusted-ip.js';
import {
  type AdminCookieConfig,
  adminSessionCookie,
  clearAdminSessionCookie,
  readAdminSessionCookie,
  vendorCookieConfig,
} from './admin-session.cookie.js';
import type { AdminLoginResult, AuthTokens, DevicePlatform, RequestMeta } from './auth.types.js';

interface DeviceBody {
  deviceId?: string;
  deviceName?: string;
  platform?: DevicePlatform;
}

/** Session meta with the client IP that cannot be faked through X-Forwarded-For. */
const metaOf = (request: FastifyRequest<{ Body?: unknown }>): RequestMeta => {
  const body = (request.body ?? {}) as DeviceBody;
  const userAgent = request.headers['user-agent'];
  return {
    ip: byTrustedIp(request),
    userAgent: userAgent === undefined ? null : userAgent.slice(0, 512),
    ...(body.deviceId === undefined ? {} : { deviceId: body.deviceId }),
    ...(body.deviceName === undefined ? {} : { deviceName: body.deviceName }),
    ...(body.platform === undefined ? {} : { platform: body.platform }),
  };
};

/** Who may use one cookie session: admin panel = INTERNAL staff, vendor portal = VENDOR users (D-79). */
export interface WebSessionKind {
  userType: 'INTERNAL' | 'VENDOR';
  refusal: string;
}
export const ADMIN_WEB: WebSessionKind = {
  userType: 'INTERNAL',
  refusal: 'This sign-in is for FarmX staff only',
};
export const VENDOR_WEB: WebSessionKind = {
  userType: 'VENDOR',
  refusal: 'This sign-in is for vendor portal users only',
};

/**
 * Admin panel sign-in with an HttpOnly cookie: the same checks as `/auth/admin/login`,
 * `/auth/mfa/verify`, `/auth/refresh` and `/auth/logout`, but the refresh token is only ever in the
 * cookie (never in a response body) and only INTERNAL staff may use it.
 */
export class AdminSessionController {
  private readonly authService: Cradle['authService'];
  private readonly tokenVerifier: Cradle['tokenVerifier'];

  private readonly kind: WebSessionKind;
  private readonly cookie: AdminCookieConfig;

  constructor(
    {
      authService,
      config,
      tokenVerifier,
    }: Pick<Cradle, 'authService' | 'config' | 'tokenVerifier'>,
    kind: WebSessionKind = ADMIN_WEB,
  ) {
    this.authService = authService;
    this.tokenVerifier = tokenVerifier;
    this.kind = kind;
    this.cookie = kind.userType === 'VENDOR' ? vendorCookieConfig(config) : config;
  }

  /** A session was opened for someone who is not staff: end it and refuse. */
  private async refuse(accessToken: string, meta: RequestMeta): Promise<never> {
    const caller = await this.tokenVerifier(accessToken);
    await this.authService.logout(caller, meta);
    throw new ForbiddenError(this.kind.refusal);
  }

  private async open(reply: FastifyReply, tokens: AuthTokens, meta: RequestMeta) {
    if (tokens.user.userType !== this.kind.userType) return this.refuse(tokens.accessToken, meta);
    const { refreshToken, ...rest } = tokens;
    void reply.header(
      'set-cookie',
      adminSessionCookie(this.cookie, refreshToken, tokens.refreshExpiresAt),
    );
    return ok(rest);
  }

  async login(
    request: FastifyRequest<{ Body: { identifier: string; password: string } & DeviceBody }>,
    reply: FastifyReply,
  ) {
    void reply.header('cache-control', 'no-store');
    const meta = metaOf(request);
    const result: AdminLoginResult = await this.authService.adminLogin(
      request.body.identifier,
      request.body.password,
      meta,
    );
    if (result.status === 'authenticated') return this.open(reply, result, meta);
    if (result.status === 'mfa_enrollment_required' && result.user.userType !== this.kind.userType)
      return this.refuse(result.accessToken, meta);
    return ok(result);
  }

  async mfa(
    request: FastifyRequest<{
      Body: { challengeId: string; code?: string; recoveryCode?: string; method?: 'totp' | 'sms' };
    }>,
    reply: FastifyReply,
  ) {
    void reply.header('cache-control', 'no-store');
    const meta = metaOf(request);
    const { challengeId, code, recoveryCode, method } = request.body;
    const input =
      recoveryCode === undefined ? { code: code ?? '', sms: method === 'sms' } : { recoveryCode };
    return this.open(reply, await this.authService.verifyMfa(challengeId, input, meta), meta);
  }

  /**
   * The cookie is NOT cleared on 401: an answer to a slower tab must never delete the cookie that a
   * faster tab has just received. A dead cookie is harmless; the next sign-in replaces it.
   *
   * `retryLost`: a page reloaded while its refresh was running never gets the new cookie and asks
   * again with the old one; inside the grace window that is a retry, not a sign-out.
   */
  async refresh(request: FastifyRequest, reply: FastifyReply) {
    void reply.header('cache-control', 'no-store');
    const token = readAdminSessionCookie(this.cookie, request.headers.cookie);
    if (token === null) throw new UnauthorizedError('Sign in again');
    const meta = metaOf(request);
    const tokens = await this.authService.refresh(token, meta, { retryLost: true });
    return this.open(reply, tokens, meta);
  }

  async logout(request: FastifyRequest, reply: FastifyReply) {
    if (request.user === null) throw new UnauthorizedError();
    await this.authService.logout(request.user, metaOf(request));
    return reply
      .header('set-cookie', clearAdminSessionCookie(this.cookie))
      .header('cache-control', 'no-store')
      .code(204)
      .send();
  }
}
