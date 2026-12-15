import { type RouteDocs, routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { requireAdminPanel, requireVendorPortal } from '../../middleware/admin-web.js';
import { byBodyField, rateLimit } from '../../middleware/rate-limit.js';
import { requireAuthAllowingEnrollment } from '../../middleware/require-auth.js';
import { byTrustedIp } from '../../middleware/trusted-ip.js';
import { ADMIN_SESSION_DOCS, VENDOR_SESSION_DOCS } from './admin-session.docs.js';
import { adminLoginSchema, mfaVerifySchema } from './auth.validation.js';

const QUARTER = 900;

/**
 * `/auth/admin/session*`: cookie session of the admin panel. Counters are shared with the token
 * routes (same action names), so the two ways in never double the number of attempts.
 */
const webSessionRoutes =
  (
    base: '/auth/admin/session' | '/auth/vendor/session',
    requireWeb: typeof requireAdminPanel,
    key: 'adminSessionController' | 'vendorSessionController',
    D: Record<keyof typeof ADMIN_SESSION_DOCS, RouteDocs>,
  ): FastifyPluginAsync =>
  async (app) => {
    const c = (request: FastifyRequest) => request.diScope.resolve(key);
    app.post<{ Body: { identifier: string; password: string } }>(
      base,
      {
        schema: { ...adminLoginSchema, ...routeDocs(D.login) },
        onRequest: requireWeb,
        preHandler: rateLimit(
          {
            action: 'login',
            dimension: 'id',
            value: byBodyField('identifier'),
            limit: 10,
            windowSeconds: QUARTER,
          },
          {
            action: 'login',
            dimension: 'ip',
            value: byTrustedIp,
            limit: 30,
            windowSeconds: QUARTER,
          },
        ),
      },
      (request, reply) => c(request).login(request, reply),
    );

    app.post<{ Body: { challengeId: string; code?: string; recoveryCode?: string } }>(
      `${base}/mfa`,
      {
        schema: { ...mfaVerifySchema, ...routeDocs(D.mfa) },
        onRequest: requireWeb,
        preHandler: rateLimit({
          action: 'mfa-verify',
          dimension: 'ip',
          value: byTrustedIp,
          limit: 20,
          windowSeconds: QUARTER,
        }),
      },
      (request, reply) => c(request).mfa(request, reply),
    );

    app.post(
      `${base}/refresh`,
      {
        schema: routeDocs(D.refresh),
        onRequest: requireWeb,
        preHandler: rateLimit({
          action: 'refresh',
          dimension: 'ip',
          value: byTrustedIp,
          limit: 60,
          windowSeconds: 60,
        }),
      },
      (request, reply) => c(request).refresh(request, reply),
    );

    app.delete(
      base,
      {
        schema: routeDocs(D.logout),
        onRequest: requireWeb,
        preHandler: [requireAuthAllowingEnrollment],
      },
      (request, reply) => c(request).logout(request, reply),
    );
  };

export const adminSessionRoutes = webSessionRoutes(
  '/auth/admin/session',
  requireAdminPanel,
  'adminSessionController',
  ADMIN_SESSION_DOCS,
);
/** D-79: the vendor portal cookie session (VENDOR users, VENDOR_PORTAL_ORIGIN, its own cookie). */
export const vendorSessionRoutes = webSessionRoutes(
  '/auth/vendor/session',
  requireVendorPortal,
  'vendorSessionController',
  VENDOR_SESSION_DOCS,
);
