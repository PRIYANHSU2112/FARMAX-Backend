import { ForbiddenError, ServiceUnavailableError, UnauthorizedError } from '@farmx/common/errors';
import { ok } from '@farmx/common/response';
import { type ServiceModule, defineModule } from '@farmx/common/server';
import type { preHandlerAsyncHookHandler } from 'fastify';

import type { ServiceUrls } from '../../config/services.js';
import { type HealthTarget, SystemOverview } from './system.service.js';
import { TopApis } from './system.top-apis.js';

const UNAVAILABLE = 'Sign-in check unavailable';

interface MeBody {
  data?: { roles?: { roleKey?: string; scopeType?: string }[] };
}

/**
 * Super Admin (GLOBAL) only. The gateway holds no JWT key, so auth-service checks the token
 * (signature, logout / revocation, MFA) through `GET /me`, which also returns the roles.
 */
export const requireSuperAdmin =
  (authServiceUrl: string, fetchFn: typeof fetch = fetch): preHandlerAsyncHookHandler =>
  async (request) => {
    const { authorization } = request.headers;
    if (authorization === undefined) throw new UnauthorizedError();
    let res: Response;
    try {
      res = await fetchFn(`${authServiceUrl}/me`, {
        headers: { authorization },
        signal: AbortSignal.timeout(2_000),
      });
    } catch (error) {
      throw new ServiceUnavailableError(UNAVAILABLE, { cause: error, isOperational: true });
    }
    if (res.status === 401) throw new UnauthorizedError('Invalid or expired token');
    if (res.status >= 500) throw new ServiceUnavailableError(UNAVAILABLE, { isOperational: true });
    const body = res.ok ? ((await res.json().catch(() => ({}))) as MeBody) : {};
    const superAdmin = (body.data?.roles ?? []).some(
      (role) => role.roleKey === 'super_admin' && role.scopeType === 'GLOBAL',
    );
    if (!superAdmin) throw new ForbiddenError();
  };

/** Every upstream in the config: `ORDER_SERVICE_URL` → `order-service`. */
export const healthTargets = (config: ServiceUrls): HealthTarget[] =>
  Object.entries(config)
    .filter(([key]) => key.endsWith('_SERVICE_URL'))
    .map(([key, url]) => ({
      name: `${key
        .replace(/_SERVICE_URL$/, '')
        .toLowerCase()
        .replaceAll('_', '-')}-service`,
      url: String(url),
    }));

/**
 * The admin System Monitoring page (Super Admin GLOBAL):
 *   GET /v1/admin/system/overview   health of every service and its dependencies
 *   GET /v1/admin/system/top-apis   slowest routes and routes with the most 5xx (Prometheus)
 */
export const createSystemModule = (
  config: ServiceUrls & { RABBITMQ_URL?: string | undefined; PROMETHEUS_URL?: string | undefined },
  deps: { fetch?: typeof fetch } = {},
): ServiceModule => {
  const fetchOption = deps.fetch === undefined ? {} : { fetch: deps.fetch };
  const overview = new SystemOverview({
    targets: healthTargets(config),
    rabbitmqUrl: config.RABBITMQ_URL,
    ...fetchOption,
  });
  const topApis = new TopApis({ prometheusUrl: config.PROMETHEUS_URL, ...fetchOption });
  const guard = requireSuperAdmin(config.AUTH_SERVICE_URL, deps.fetch);
  return defineModule({
    name: 'system',
    routes: async (app) => {
      app.get('/v1/admin/system/overview', { preHandler: guard }, async () =>
        ok(await overview.get()),
      );
      app.get('/v1/admin/system/top-apis', { preHandler: guard }, async () =>
        ok(await topApis.get()),
      );
    },
  });
};
