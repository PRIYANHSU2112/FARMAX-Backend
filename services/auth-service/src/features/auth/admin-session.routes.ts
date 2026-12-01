import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { requireAdminPanel } from '../../middleware/admin-web.js';
import { byBodyField, rateLimit } from '../../middleware/rate-limit.js';
import { requireAuthAllowingEnrollment } from '../../middleware/require-auth.js';
import { byTrustedIp } from '../../middleware/trusted-ip.js';
import { ADMIN_SESSION_DOCS as D } from './admin-session.docs.js';
import { adminLoginSchema, mfaVerifySchema } from './auth.validation.js';

const QUARTER = 900;
const c = (request: FastifyRequest) => request.diScope.resolve('adminSessionController');

/**
 * `/auth/admin/session*`: cookie session of the admin panel. Counters are shared with the token
 * routes (same action names), so the two ways in never double the number of attempts.
 */
export const adminSessionRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Body: { identifier: string; password: string } }>(
    '/auth/admin/session',
    {
      schema: { ...adminLoginSchema, ...routeDocs(D.login) },
      onRequest: requireAdminPanel,
      preHandler: rateLimit(
        {
          action: 'login',
          dimension: 'id',
          value: byBodyField('identifier'),
          limit: 10,
          windowSeconds: QUARTER,
        },
        { action: 'login', dimension: 'ip', value: byTrustedIp, limit: 30, windowSeconds: QUARTER },
      ),
    },
    (request, reply) => c(request).login(request, reply),
  );

  app.post<{ Body: { challengeId: string; code?: string; recoveryCode?: string } }>(
    '/auth/admin/session/mfa',
    {
      schema: { ...mfaVerifySchema, ...routeDocs(D.mfa) },
      onRequest: requireAdminPanel,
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
    '/auth/admin/session/refresh',
    {
      schema: routeDocs(D.refresh),
      onRequest: requireAdminPanel,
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
    '/auth/admin/session',
    {
      schema: routeDocs(D.logout),
      onRequest: requireAdminPanel,
      preHandler: [requireAuthAllowingEnrollment],
    },
    (request, reply) => c(request).logout(request, reply),
  );
};
