import { describe, expect, it } from 'vitest';

import {
  INTERNAL_PATH,
  SERVICE_DOCS_PATH,
  appendPeer,
  createRouteMap,
  forwardAdminPeer,
} from '../../src/features/proxy/route-map.js';

describe('appendPeer (routes with forwardPeer: search rate limits per client IP)', () => {
  const req = { url: '/v1/search?q=x', raw: { socket: { remoteAddress: '203.0.113.9' } } };

  it('appends the caller, so a client-supplied X-Forwarded-For can never be the last hop', () => {
    expect(appendPeer(req, {})).toEqual({ 'x-forwarded-for': '203.0.113.9' });
    expect(appendPeer(req, { 'x-forwarded-for': '6.6.6.6' })).toEqual({
      'x-forwarded-for': '6.6.6.6, 203.0.113.9',
    });
  });

  it('leaves the headers alone without a socket address', () => {
    const headers = { a: 'b' };
    expect(appendPeer({ url: '/v1/search', raw: { socket: {} } }, headers)).toBe(headers);
  });
});

describe('route map', () => {
  it('forwards each public prefix to its service (farm/catalog: narrow prefixes only)', () => {
    expect(
      createRouteMap({
        AUTH_SERVICE_URL: 'http://auth:3001',
        MEDIA_SERVICE_URL: 'http://media:3002',
        FARM_SERVICE_URL: 'http://farm:3003',
        CATALOG_SERVICE_URL: 'http://catalog:3004',
        PRODUCT_SERVICE_URL: 'http://product:3005',
        USER_SERVICE_URL: 'http://user:3006',
        ORDER_SERVICE_URL: 'http://order:3007',
        INVENTORY_SERVICE_URL: 'http://inventory:3008',
        PAYMENT_SERVICE_URL: 'http://payment:3009',
        NOTIFICATION_SERVICE_URL: 'http://notification:3010',
        CALL_SERVICE_URL: 'http://call:3011',
        WALLET_SERVICE_URL: 'http://wallet:3012',
        SUPPORT_SERVICE_URL: 'http://support:3013',
        WAREHOUSE_SERVICE_URL: 'http://warehouse:3014',
        QUALITY_SERVICE_URL: 'http://quality:3015',
        VET_SERVICE_URL: 'http://vet:3016',
        SEARCH_SERVICE_URL: 'http://search:3017',
        LOGISTICS_SERVICE_URL: 'http://logistics:3018',
        ADS_SERVICE_URL: 'http://ads:3019',
        VENDOR_SERVICE_URL: 'http://vendor:3020',
        ACCOUNTING_SERVICE_URL: 'http://accounting:3021',
      }),
    ).toEqual([
      { prefix: '/v1/auth', upstream: 'http://auth:3001', rewritePrefix: '' },
      { prefix: '/v1/upload', upstream: 'http://media:3002', rewritePrefix: '/upload' },
      { prefix: '/v1/media', upstream: 'http://media:3002', rewritePrefix: '' },
      { prefix: '/v1/farms', upstream: 'http://farm:3003', rewritePrefix: '/farms' },
      { prefix: '/v1/admin/farms', upstream: 'http://farm:3003', rewritePrefix: '/admin/farms' },
      { prefix: '/v1/farm-service/health', upstream: 'http://farm:3003', rewritePrefix: '/health' },
      ...[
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
      ].map((path) => ({
        prefix: '/v1' + path,
        upstream: 'http://product:3005',
        rewritePrefix: path,
      })),
      {
        prefix: '/v1/product-service/health',
        upstream: 'http://product:3005',
        rewritePrefix: '/health',
      },
      { prefix: '/v1/catalog', upstream: 'http://catalog:3004', rewritePrefix: '/catalog' },
      {
        prefix: '/v1/admin/catalog',
        upstream: 'http://catalog:3004',
        rewritePrefix: '/admin/catalog',
      },
      {
        prefix: '/v1/catalog-service/health',
        upstream: 'http://catalog:3004',
        rewritePrefix: '/health',
      },
      ...['/me/addresses', '/me/wishlist', '/admin/customers', '/home', '/admin/home'].map(
        (path) => ({
          prefix: '/v1' + path,
          upstream: 'http://user:3006',
          rewritePrefix: path,
        }),
      ),
      { prefix: '/v1/user-service/health', upstream: 'http://user:3006', rewritePrefix: '/health' },
      { prefix: '/v1/cart', upstream: 'http://order:3007', rewritePrefix: '/cart' },
      { prefix: '/v1/orders', upstream: 'http://order:3007', rewritePrefix: '/orders' },
      { prefix: '/v1/delivery', upstream: 'http://order:3007', rewritePrefix: '/delivery' },
      {
        prefix: '/v1/admin/promotions',
        upstream: 'http://order:3007',
        rewritePrefix: '/admin/promotions',
      },
      { prefix: '/v1/admin/orders', upstream: 'http://order:3007', rewritePrefix: '/admin/orders' },
      {
        prefix: '/v1/admin/invoices',
        upstream: 'http://order:3007',
        rewritePrefix: '/admin/invoices',
      },
      {
        prefix: '/v1/order-service/health',
        upstream: 'http://order:3007',
        rewritePrefix: '/health',
      },
      {
        prefix: '/v1/admin/inventory',
        upstream: 'http://inventory:3008',
        rewritePrefix: '/admin/inventory',
      },
      {
        prefix: '/v1/inventory-service/health',
        upstream: 'http://inventory:3008',
        rewritePrefix: '/health',
      },
      ...['/payments', '/webhooks', '/admin/payments', '/admin/refunds'].map((path) => ({
        prefix: '/v1' + path,
        upstream: 'http://payment:3009',
        rewritePrefix: path,
      })),
      {
        prefix: '/v1/payment-service/health',
        upstream: 'http://payment:3009',
        rewritePrefix: '/health',
      },
      ...['/notifications', '/admin/notifications', '/admin/notification-templates'].map(
        (path) => ({
          prefix: '/v1' + path,
          upstream: 'http://notification:3010',
          rewritePrefix: path,
        }),
      ),
      {
        prefix: '/v1/notification-service/health',
        upstream: 'http://notification:3010',
        rewritePrefix: '/health',
      },
      { prefix: '/v1/calls', upstream: 'http://call:3011', rewritePrefix: '/calls' },
      {
        prefix: '/v1/call-service/health',
        upstream: 'http://call:3011',
        rewritePrefix: '/health',
      },
      { prefix: '/v1/wallet', upstream: 'http://wallet:3012', rewritePrefix: '/wallet' },
      { prefix: '/v1/rewards', upstream: 'http://wallet:3012', rewritePrefix: '/rewards' },
      { prefix: '/v1/membership', upstream: 'http://wallet:3012', rewritePrefix: '/membership' },
      { prefix: '/v1/referrals', upstream: 'http://wallet:3012', rewritePrefix: '/referrals' },
      {
        prefix: '/v1/admin/wallet',
        upstream: 'http://wallet:3012',
        rewritePrefix: '/admin/wallet',
      },
      {
        prefix: '/v1/admin/membership',
        upstream: 'http://wallet:3012',
        rewritePrefix: '/admin/membership',
      },
      {
        prefix: '/v1/admin/referrals',
        upstream: 'http://wallet:3012',
        rewritePrefix: '/admin/referrals',
      },
      {
        prefix: '/v1/wallet-service/health',
        upstream: 'http://wallet:3012',
        rewritePrefix: '/health',
      },
      {
        prefix: '/v1/support/chat',
        upstream: 'http://support:3013',
        rewritePrefix: '/support/chat',
        websocket: true,
      },
      { prefix: '/v1/support', upstream: 'http://support:3013', rewritePrefix: '/support' },
      { prefix: '/v1/faqs', upstream: 'http://support:3013', rewritePrefix: '/faqs' },
      { prefix: '/v1/legal', upstream: 'http://support:3013', rewritePrefix: '/legal' },
      {
        prefix: '/v1/admin/support',
        upstream: 'http://support:3013',
        rewritePrefix: '/admin/support',
      },
      {
        prefix: '/v1/support-service/health',
        upstream: 'http://support:3013',
        rewritePrefix: '/health',
      },
      {
        prefix: '/v1/admin/warehouses',
        upstream: 'http://warehouse:3014',
        rewritePrefix: '/admin/warehouses',
      },
      { prefix: '/v1/admin/wms', upstream: 'http://warehouse:3014', rewritePrefix: '/admin/wms' },
      { prefix: '/v1/wms', upstream: 'http://warehouse:3014', rewritePrefix: '/wms' },
      { prefix: '/v1/shipments', upstream: 'http://warehouse:3014', rewritePrefix: '/shipments' },
      { prefix: '/v1/driver', upstream: 'http://warehouse:3014', rewritePrefix: '/driver' },
      {
        prefix: '/v1/warehouse-service/health',
        upstream: 'http://warehouse:3014',
        rewritePrefix: '/health',
      },
      {
        prefix: '/v1/public/track',
        upstream: 'http://warehouse:3014',
        rewritePrefix: '/public/track',
        forwardPeer: true,
      },
      {
        prefix: '/v1/iot/coldchain',
        upstream: 'http://warehouse:3014',
        rewritePrefix: '/iot/coldchain',
        forwardPeer: true,
      },
      {
        prefix: '/v1/admin/quality',
        upstream: 'http://quality:3015',
        rewritePrefix: '/admin/quality',
      },
      { prefix: '/v1/quality', upstream: 'http://quality:3015', rewritePrefix: '/quality' },
      {
        prefix: '/v1/certificates',
        upstream: 'http://quality:3015',
        rewritePrefix: '/certificates',
      },
      { prefix: '/v1/verify', upstream: 'http://quality:3015', rewritePrefix: '/verify' },
      {
        prefix: '/v1/quality-service/health',
        upstream: 'http://quality:3015',
        rewritePrefix: '/health',
      },
      { prefix: '/v1/admin/vet', upstream: 'http://vet:3016', rewritePrefix: '/admin/vet' },
      {
        prefix: '/v1/vet/socket.io',
        upstream: 'http://vet:3016',
        rewritePrefix: '/vet/socket.io',
        websocket: true,
      },
      {
        prefix: '/v1/vet/chat/ws',
        upstream: 'http://vet:3016',
        rewritePrefix: '/vet/chat/ws',
        websocket: true,
      },
      { prefix: '/v1/vet', upstream: 'http://vet:3016', rewritePrefix: '/vet' },
      {
        prefix: '/v1/vet-service/health',
        upstream: 'http://vet:3016',
        rewritePrefix: '/health',
      },
      {
        prefix: '/v1/search',
        upstream: 'http://search:3017',
        rewritePrefix: '/search',
        forwardPeer: true,
      },
      {
        prefix: '/v1/admin/search',
        upstream: 'http://search:3017',
        rewritePrefix: '/admin/search',
      },
      {
        prefix: '/v1/assistant',
        upstream: 'http://search:3017',
        rewritePrefix: '/assistant',
        forwardPeer: true,
      },
      {
        prefix: '/v1/search-service/health',
        upstream: 'http://search:3017',
        rewritePrefix: '/health',
      },
      ...['/driver-app', '/logistics', '/admin/logistics'].map((path) => ({
        prefix: '/v1' + path,
        upstream: 'http://logistics:3018',
        rewritePrefix: path,
      })),
      {
        prefix: '/v1/logistics-service/health',
        upstream: 'http://logistics:3018',
        rewritePrefix: '/health',
      },
      ...['/ads', '/vendor/ads', '/admin/ads'].map((path) => ({
        prefix: '/v1' + path,
        upstream: 'http://ads:3019',
        rewritePrefix: path,
      })),
      { prefix: '/v1/ads-service/health', upstream: 'http://ads:3019', rewritePrefix: '/health' },
      {
        prefix: '/v1/admin/settlements',
        upstream: 'http://vendor:3020',
        rewritePrefix: '/admin/settlements',
      },
      {
        prefix: '/v1/vendor-service/health',
        upstream: 'http://vendor:3020',
        rewritePrefix: '/health',
      },
      ...[
        '/vendor/consignments',
        '/vendor/inventory',
        '/vendor/expiry',
        '/vendor/damage-incidents',
      ].map((path) => ({
        prefix: '/v1' + path,
        upstream: 'http://warehouse:3014',
        rewritePrefix: path,
      })),
      ...['/vendor/leads', '/vendor/reps', '/vendor/assisted-orders', '/field'].map((path) => ({
        prefix: '/v1' + path,
        upstream: 'http://call:3011',
        rewritePrefix: path,
      })),
      ...['/vendor-applications', '/vendor', '/admin/vendors'].map((path) => ({
        prefix: '/v1' + path,
        upstream: 'http://vendor:3020',
        rewritePrefix: path,
        // D-79: onboarding rate limits are per client IP.
        ...(path === '/vendor-applications' ? { forwardPeer: true } : {}),
      })),
      {
        prefix: '/v1/admin/accounting',
        upstream: 'http://accounting:3021',
        rewritePrefix: '/admin/accounting',
      },
      {
        prefix: '/v1/accounting-service/health',
        upstream: 'http://accounting:3021',
        rewritePrefix: '/health',
      },
    ]);
  });

  it('sends only the vet sockets to VET_SOCKET_URL when the socket role is split (D-81)', () => {
    const cfg = new Proxy({} as Parameters<typeof createRouteMap>[0], {
      get: (_t, key) => (key === 'VET_SOCKET_URL' ? 'http://vet-socket:3016' : 'http://x'),
    });
    const socket = createRouteMap(cfg).filter((r) => r.upstream === 'http://vet-socket:3016');
    expect(socket.map((r) => r.prefix)).toEqual(['/v1/vet/socket.io', '/v1/vet/chat/ws']);
  });

  it('recognises internal paths so the gateway can refuse them', () => {
    expect(INTERNAL_PATH.test('/v1/auth/internal/access/x/permissions')).toBe(true);
    expect(INTERNAL_PATH.test('/v1/auth/INTERNAL')).toBe(true);
    expect(INTERNAL_PATH.test('/v1/farms/internal-notes')).toBe(false);
    expect(INTERNAL_PATH.test('/v1/farms')).toBe(false);
  });

  it('refuses per-service docs (one Swagger at the gateway only)', () => {
    expect(SERVICE_DOCS_PATH.test('/v1/auth/api-docs')).toBe(true);
    expect(SERVICE_DOCS_PATH.test('/v1/auth/api-docs.json')).toBe(true);
    expect(SERVICE_DOCS_PATH.test('/v1/media/api-docs/static/index.html')).toBe(true);
    expect(SERVICE_DOCS_PATH.test('/api-docs')).toBe(false);
    expect(SERVICE_DOCS_PATH.test('/v1/catalog/categories')).toBe(false);
  });
});

describe('forwardAdminPeer (admin cookie session)', () => {
  const req = (url: string, remoteAddress: string | undefined = '203.0.113.9') => ({
    url,
    raw: { socket: { remoteAddress } },
  });

  it.each([
    '/v1/auth/auth/admin/session',
    '/v1/auth/auth/admin/session/refresh?x=1',
    '/v1/auth/auth/admin/sessio%6e/mfa',
  ])('appends the caller on %s', (url) => {
    expect(forwardAdminPeer(req(url), { a: 'b' })).toEqual({
      a: 'b',
      'x-forwarded-for': '203.0.113.9',
    });
    expect(forwardAdminPeer(req(url), { 'x-forwarded-for': '1.1.1.1' })).toEqual({
      'x-forwarded-for': '1.1.1.1, 203.0.113.9',
    });
  });

  it.each([
    '/v1/auth/auth/admin/login',
    '/v1/auth/auth/otp/send',
    '/v1/auth/auth/refresh',
    '/v1/auth/auth/admin/sessions',
    '/v1/auth/me?next=/v1/auth/auth/admin/session',
  ])('leaves %s unchanged', (url) => {
    const headers = { 'x-forwarded-for': '1.1.1.1' };
    expect(forwardAdminPeer(req(url), headers)).toBe(headers);
  });

  it('survives a bad escape and a missing socket address', () => {
    const headers = {};
    expect(forwardAdminPeer(req('/v1/auth/%E0%A4%A'), headers)).toBe(headers);
    expect(
      forwardAdminPeer({ url: '/v1/auth/auth/admin/session', raw: { socket: {} } }, headers),
    ).toBe(headers);
  });
});
