import { NotFoundError, ServiceUnavailableError } from '@farmx/common/errors';
import { fail } from '@farmx/common/response';
import httpProxy from '@fastify/http-proxy';
import type { FastifyBaseLogger, FastifyPluginAsync } from 'fastify';

import type { ServiceUrls } from '../../config/services.js';

export interface ProxyRoute {
  /** Public path prefix on the gateway, e.g. `/v1/auth`. */
  prefix: string;
  /** Upstream service base URL. */
  upstream: string;
  /** What replaces `prefix` when forwarding; `''` strips it. */
  rewritePrefix: string;
  /** Also proxy WebSocket upgrades under this prefix (support live chat). */
  websocket?: boolean;
  /** Append the caller's address to X-Forwarded-For (the upstream rate-limits per client IP). */
  forwardPeer?: boolean;
}

/**
 * Public prefix → upstream. `/v1/auth/health/live` reaches auth-service's `/health/live`;
 * `/v1/upload` reaches media-service's `/upload`; `/v1/media/*` its other routes and health.
 * API docs are NOT proxied: the gateway itself serves the single merged Swagger at `/api-docs`.
 */
export const createRouteMap = (config: ServiceUrls): ProxyRoute[] => [
  { prefix: '/v1/auth', upstream: config.AUTH_SERVICE_URL, rewritePrefix: '' },
  { prefix: '/v1/upload', upstream: config.MEDIA_SERVICE_URL, rewritePrefix: '/upload' },
  { prefix: '/v1/media', upstream: config.MEDIA_SERVICE_URL, rewritePrefix: '' },
  // farm-service and catalog-service: narrow prefixes only (never a blanket `''` rewrite).
  { prefix: '/v1/farms', upstream: config.FARM_SERVICE_URL, rewritePrefix: '/farms' },
  { prefix: '/v1/admin/farms', upstream: config.FARM_SERVICE_URL, rewritePrefix: '/admin/farms' },
  {
    prefix: '/v1/farm-service/health',
    upstream: config.FARM_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // product-service owns these catalog sub-paths: listed BEFORE '/v1/catalog' (the narrower prefix
  // wins in find-my-way anyway; the order documents intent).
  ...(
    [
      '/catalog/products',
      '/catalog/lookups',
      '/catalog/diseases',
      '/catalog/reviews',
      '/admin/catalog/products',
      '/admin/catalog/reviews',
      '/admin/catalog/lookups',
      '/admin/catalog/diseases',
      '/admin/catalog/product-attributes',
      '/admin/catalog/compliance-profiles',
      '/admin/catalog/metrics',
      '/admin/catalog/listing-suspensions',
    ] as const
  ).map((path) => ({
    prefix: '/v1' + path,
    upstream: config.PRODUCT_SERVICE_URL,
    rewritePrefix: path,
  })),
  {
    prefix: '/v1/product-service/health',
    upstream: config.PRODUCT_SERVICE_URL,
    rewritePrefix: '/health',
  },
  { prefix: '/v1/catalog', upstream: config.CATALOG_SERVICE_URL, rewritePrefix: '/catalog' },
  {
    prefix: '/v1/admin/catalog',
    upstream: config.CATALOG_SERVICE_URL,
    rewritePrefix: '/admin/catalog',
  },
  {
    prefix: '/v1/catalog-service/health',
    upstream: config.CATALOG_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // user-service: narrow prefixes only (`/v1/auth/me` stays with auth-service).
  // `/home` + `/admin/home`: server-driven Home / All Categories layout (D-59).
  ...(['/me/addresses', '/me/wishlist', '/admin/customers', '/home', '/admin/home'] as const).map(
    (path) => ({
      prefix: '/v1' + path,
      upstream: config.USER_SERVICE_URL,
      rewritePrefix: path,
    }),
  ),
  {
    prefix: '/v1/user-service/health',
    upstream: config.USER_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // order-service: cart (guests + customers), offers / price preview (customers), promotions
  // admin, orders admin, invoice register (D-61), public delivery check (D-80).
  ...(
    [
      '/cart',
      '/orders',
      '/delivery',
      '/admin/promotions',
      '/admin/orders',
      '/admin/invoices',
    ] as const
  ).map((path) => ({
    prefix: '/v1' + path,
    upstream: config.ORDER_SERVICE_URL,
    rewritePrefix: path,
  })),
  {
    prefix: '/v1/order-service/health',
    upstream: config.ORDER_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // inventory-service: staff admin only (`/internal/inventory/*` is service-to-service, never routed).
  {
    prefix: '/v1/admin/inventory',
    upstream: config.INVENTORY_SERVICE_URL,
    rewritePrefix: '/admin/inventory',
  },
  {
    prefix: '/v1/inventory-service/health',
    upstream: config.INVENTORY_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // payment-service: buyers, Razorpay webhooks (raw body streamed unchanged), staff.
  ...(['/payments', '/webhooks', '/admin/payments', '/admin/refunds'] as const).map((path) => ({
    prefix: '/v1' + path,
    upstream: config.PAYMENT_SERVICE_URL,
    rewritePrefix: path,
  })),
  {
    prefix: '/v1/payment-service/health',
    upstream: config.PAYMENT_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // notification-service: any signed-in user (own inbox, preferences, devices, SSE stream) and
  // staff (send, templates). `/metrics` is never routed (scraped on the service port).
  ...(['/notifications', '/admin/notifications', '/admin/notification-templates'] as const).map(
    (path) => ({
      prefix: '/v1' + path,
      upstream: config.NOTIFICATION_SERVICE_URL,
      rewritePrefix: path,
    }),
  ),
  {
    prefix: '/v1/notification-service/health',
    upstream: config.NOTIFICATION_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // call-service (D-53): customers, experts and staff all live under /calls.
  { prefix: '/v1/calls', upstream: config.CALL_SERVICE_URL, rewritePrefix: '/calls' },
  {
    prefix: '/v1/call-service/health',
    upstream: config.CALL_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // wallet-service (D-54): customers' own wallet and reward points; D-71 membership + referrals.
  // `/internal/*` is never routed.
  ...(
    [
      '/wallet',
      '/rewards',
      '/membership',
      '/referrals',
      '/admin/wallet',
      '/admin/membership',
      '/admin/referrals',
    ] as const
  ).map((path) => ({
    prefix: '/v1' + path,
    upstream: config.WALLET_SERVICE_URL,
    rewritePrefix: path,
  })),
  {
    prefix: '/v1/wallet-service/health',
    upstream: config.WALLET_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // support-service: help home, tickets, agent queue, FAQ, legal pages. The live-chat prefix is the
  // ONE WebSocket-enabled proxy (narrower prefix wins for plain HTTP as well).
  {
    prefix: '/v1/support/chat',
    upstream: config.SUPPORT_SERVICE_URL,
    rewritePrefix: '/support/chat',
    websocket: true,
  },
  ...(['/support', '/faqs', '/legal', '/admin/support'] as const).map((path) => ({
    prefix: '/v1' + path,
    upstream: config.SUPPORT_SERVICE_URL,
    rewritePrefix: path,
  })),
  {
    prefix: '/v1/support-service/health',
    upstream: config.SUPPORT_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // warehouse-service (D-56): staff only. The warehouse master moved here from inventory-service.
  // D-57: /wms = warehouse panel (scoped), /admin/wms = admin panel (GLOBAL), /shipments =
  // customer shipment tracking + delivery OTP, /driver = 3PL trip links (token in the path).
  ...(['/admin/warehouses', '/admin/wms', '/wms', '/shipments', '/driver'] as const).map(
    (path) => ({
      prefix: '/v1' + path,
      upstream: config.WAREHOUSE_SERVICE_URL,
      rewritePrefix: path,
    }),
  ),
  {
    prefix: '/v1/warehouse-service/health',
    upstream: config.WAREHOUSE_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // D-75 W11.13 customer tracking page: no login, the 128-bit token is in the path. The peer is
  // appended: warehouse-service rate-limits guesses per client IP.
  {
    prefix: '/v1/public/track',
    upstream: config.WAREHOUSE_SERVICE_URL,
    rewritePrefix: '/public/track',
    forwardPeer: true,
  },
  // D-77 W10.08 cold-chain readings from IoT gateways: no JWT, a per-gateway device key
  // (`kid.secret`). Own prefix, never under /v1/wms, so no staff guard is bypassed by path.
  {
    prefix: '/v1/iot/coldchain',
    upstream: config.WAREHOUSE_SERVICE_URL,
    rewritePrefix: '/iot/coldchain',
    forwardPeer: true,
  },
  // quality-service (D-60, W16 Sampling & COA): /quality = warehouse panel (scoped),
  // /admin/quality = admin panel (GLOBAL), /certificates = customer app, /verify = public.
  ...(['/admin/quality', '/quality', '/certificates', '/verify'] as const).map((path) => ({
    prefix: '/v1' + path,
    upstream: config.QUALITY_SERVICE_URL,
    rewritePrefix: path,
  })),
  {
    prefix: '/v1/quality-service/health',
    upstream: config.QUALITY_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // vet-service (D-63): /vet = farmer app + /vet/doctor (vets), /admin/vet = admin panel.
  { prefix: '/v1/admin/vet', upstream: config.VET_SERVICE_URL, rewritePrefix: '/admin/vet' },
  // D-81: the vet sockets go to the socket role (VET_SOCKET_URL, default VET_SERVICE_URL): Socket.IO
  // for both apps and the legacy chat WS until the farmer app moves. HTTP (connect-token) stays on
  // /v1/vet below.
  ...(['/vet/socket.io', '/vet/chat/ws'] as const).map((path) => ({
    prefix: '/v1' + path,
    upstream: config.VET_SOCKET_URL ?? config.VET_SERVICE_URL,
    rewritePrefix: path,
    websocket: true,
  })),
  { prefix: '/v1/vet', upstream: config.VET_SERVICE_URL, rewritePrefix: '/vet' },
  {
    prefix: '/v1/vet-service/health',
    upstream: config.VET_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // search-service (D-66): /search = anonymous, customers and staff (rate-limited per client IP,
  // so the gateway appends the peer address); /admin/search = admin panel (GLOBAL search.admin).
  {
    prefix: '/v1/search',
    upstream: config.SEARCH_SERVICE_URL,
    rewritePrefix: '/search',
    forwardPeer: true,
  },
  {
    prefix: '/v1/admin/search',
    upstream: config.SEARCH_SERVICE_URL,
    rewritePrefix: '/admin/search',
  },
  // D-70 farmer assistant (customers). The peer is appended so the assistant's product-page
  // calls are rate-limited per farmer, not per search-service.
  {
    prefix: '/v1/assistant',
    upstream: config.SEARCH_SERVICE_URL,
    rewritePrefix: '/assistant',
    forwardPeer: true,
  },
  {
    prefix: '/v1/search-service/health',
    upstream: config.SEARCH_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // logistics-service (D-67): /driver-app = driver app (own data), /logistics = warehouse panel
  // (scoped), /admin/logistics = admin panel (GLOBAL). Prefixes match whole path segments, so
  // /v1/logistics never takes /v1/logistics-service/health.
  ...(['/driver-app', '/logistics', '/admin/logistics'] as const).map((path) => ({
    prefix: '/v1' + path,
    upstream: config.LOGISTICS_SERVICE_URL,
    rewritePrefix: path,
  })),
  {
    prefix: '/v1/logistics-service/health',
    upstream: config.LOGISTICS_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // ads-service (D-73): /ads = farmer app (serve, events), /vendor/ads = vendor portal (VENDOR-
  // scoped grants), /admin/ads = admin panel. /v1/ads never takes /v1/ads-service/health.
  ...(['/ads', '/vendor/ads', '/admin/ads'] as const).map((path) => ({
    prefix: '/v1' + path,
    upstream: config.ADS_SERVICE_URL,
    rewritePrefix: path,
  })),
  {
    prefix: '/v1/ads-service/health',
    upstream: config.ADS_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // vendor-service (D-77): /admin/settlements = vendor payables, runs and payouts (admin panel,
  // GLOBAL). Distinct from /v1/admin/wms/vendors (warehouse) and /v1/vendor/ads (ads).
  {
    prefix: '/v1/admin/settlements',
    upstream: config.VENDOR_SERVICE_URL,
    rewritePrefix: '/admin/settlements',
  },
  {
    prefix: '/v1/vendor-service/health',
    upstream: config.VENDOR_SERVICE_URL,
    rewritePrefix: '/health',
  },
  // D-79 vendor portal: each owner serves its own /vendor/* data; the narrower prefix wins over
  // /v1/vendor (find-my-way static segments beat the wildcard). /v1/vendor/ads is above (ads).
  ...(
    [
      '/vendor/consignments',
      '/vendor/inventory',
      '/vendor/expiry',
      '/vendor/damage-incidents',
    ] as const
  ).map((path) => ({
    prefix: '/v1' + path,
    upstream: config.WAREHOUSE_SERVICE_URL,
    rewritePrefix: path,
  })),
  ...(['/vendor/leads', '/vendor/reps', '/vendor/assisted-orders', '/field'] as const).map(
    (path) => ({
      prefix: '/v1' + path,
      upstream: config.CALL_SERVICE_URL,
      rewritePrefix: path,
    }),
  ),
  ...(['/vendor-applications', '/vendor', '/admin/vendors'] as const).map((path) => ({
    prefix: '/v1' + path,
    upstream: config.VENDOR_SERVICE_URL,
    rewritePrefix: path,
    // D-79 onboarding limits are per client IP (public routes).
    ...(path === '/vendor-applications' ? { forwardPeer: true } : {}),
  })),
  // accounting-service (D-84): the general ledger (admin panel, GLOBAL).
  {
    prefix: '/v1/admin/accounting',
    upstream: config.ACCOUNTING_SERVICE_URL,
    rewritePrefix: '/admin/accounting',
  },
  {
    prefix: '/v1/accounting-service/health',
    upstream: config.ACCOUNTING_SERVICE_URL,
    rewritePrefix: '/health',
  },
];

/**
 * The upstream did not answer (not deployed, crashed, restarting, DNS, socket reset, timeout).
 * reply-from turns ECONNREFUSED into a generic 500, which made every missing service look like a
 * bug in that service; this answers 503 SERVICE_UNAVAILABLE in the standard envelope instead and
 * logs which upstream failed and why (with the request id) for the server-side trace.
 */
/** The bits of the (HTTP/1 or HTTP/2) reply the handler needs. */
interface ProxyReply {
  request: { log: FastifyBaseLogger; url: string; id: string };
  sent: boolean;
  code(statusCode: number): { send(payload: unknown): unknown };
}

export const upstreamErrorHandler =
  (route: Pick<ProxyRoute, 'prefix' | 'upstream'>) =>
  (reply: ProxyReply, { error }: { error: Error & { code?: string; cause?: unknown } }): void => {
    const cause = error.cause as { code?: string } | undefined;
    reply.request.log.error(
      {
        err: error,
        upstream: route.upstream,
        prefix: route.prefix,
        cause: cause?.code ?? error.code,
        path: reply.request.url.split('?')[0],
      },
      'upstream service unavailable',
    );
    if (reply.sent) return;
    void reply
      .code(503)
      .send(
        fail(new ServiceUnavailableError(undefined, { isOperational: true }), reply.request.id),
      );
  };

/** Cookie session routes of the admin panel (D-64). */
export const ADMIN_SESSION_PATH = /^\/v1\/auth\/auth\/admin\/session(\/|$)/;

const decodedPath = (url: string): string => {
  const path = url.split('?')[0] ?? '';
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

interface PeerRequest {
  url?: string | undefined;
  raw?: { url?: string | undefined; socket?: { remoteAddress?: string | undefined } };
}

/**
 * Appends the caller address to X-Forwarded-For, as a reverse proxy must, so the upstream reads
 * the client IP from the right and nobody can fake it (routes with `forwardPeer`).
 */
export function appendPeer<H extends Record<string, unknown>>(request: PeerRequest, headers: H): H {
  const peer = request.raw?.socket?.remoteAddress;
  if (peer === undefined) return headers;
  const sent = headers['x-forwarded-for'];
  const chain = [...(Array.isArray(sent) ? (sent as string[]) : [sent]), peer];
  return {
    ...headers,
    'x-forwarded-for': chain.filter((a) => typeof a === 'string' && a !== '').join(', '),
  };
}

/** `appendPeer` for the admin cookie session only: every other /v1/auth route is unchanged. */
export function forwardAdminPeer<H extends Record<string, unknown>>(
  request: PeerRequest,
  headers: H,
): H {
  return ADMIN_SESSION_PATH.test(decodedPath(request.url ?? ''))
    ? appendPeer(request, headers)
    : headers;
}

/** Service-to-service routes are never reachable through the gateway, whatever the prefix. */
export const INTERNAL_PATH = /(^|\/)internal(\/|$)/i;

/** Per-service API docs are never reachable either: one Swagger for all, at the gateway (D-29). */
export const SERVICE_DOCS_PATH = /^\/v1\/.*\/api-docs/i;

/**
 * Registers one `@fastify/http-proxy` per route (path rewrite is done there). Request bodies are
 * streamed to the upstream unparsed (uploads are never buffered here); each service enforces its
 * own size limits.
 */
export const proxyRoutes =
  (routes: readonly ProxyRoute[]): FastifyPluginAsync =>
  async (app) => {
    app.addHook('onRequest', async (request) => {
      const path = request.url.split('?')[0] ?? '';
      if (INTERNAL_PATH.test(path) || SERVICE_DOCS_PATH.test(path)) {
        throw new NotFoundError('Route');
      }
    });
    for (const route of routes) {
      await app.register(httpProxy, {
        upstream: route.upstream,
        prefix: route.prefix,
        rewritePrefix: route.rewritePrefix,
        http2: false,
        replyOptions: {
          onError: upstreamErrorHandler(route),
          ...(route.prefix === '/v1/auth' ? { rewriteRequestHeaders: forwardAdminPeer } : {}),
          ...(route.forwardPeer === true ? { rewriteRequestHeaders: appendPeer } : {}),
        },
        ...(route.websocket === true ? { websocket: true } : {}),
      });
    }
  };
