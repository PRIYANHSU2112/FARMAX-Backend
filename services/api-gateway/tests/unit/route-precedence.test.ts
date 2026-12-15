import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { createRouteMap } from '../../src/features/proxy/route-map.js';

// D-79: /v1/vendor/<owner> must reach its owner, never the generic /v1/vendor (vendor-service).
// Mirrors @fastify/http-proxy, which registers `<prefix>` and `<prefix>/*` per route.
const urls = new Proxy(
  {},
  { get: (_t, key) => `http://${String(key).replace('_SERVICE_URL', '').toLowerCase()}` },
);

describe('gateway route precedence (find-my-way)', () => {
  it('sends each vendor path to the service that owns the data', async () => {
    const app = Fastify();
    for (const r of createRouteMap(urls as never)) {
      app.all(r.prefix, async () => r.upstream);
      app.all(`${r.prefix}/*`, async () => r.upstream);
    }
    const hit = async (url: string) => (await app.inject({ method: 'GET', url })).body;
    expect(await hit('/v1/vendor/ads/campaigns')).toBe('http://ads');
    // D-79 P5: vendor-service owns the catalogue check; product facts come over internal HTTP.
    expect(await hit('/v1/vendor/catalogue/items')).toBe('http://vendor');
    expect(await hit('/v1/vendor/consignments/summary')).toBe('http://warehouse');
    expect(await hit('/v1/vendor/inventory')).toBe('http://warehouse');
    expect(await hit('/v1/vendor/leads/1')).toBe('http://call');
    expect(await hit('/v1/field/slots')).toBe('http://call');
    expect(await hit('/v1/vendor/settlements')).toBe('http://vendor');
    expect(await hit('/v1/vendor/purchase-orders/1')).toBe('http://vendor');
    expect(await hit('/v1/vendor-applications/check-gstin')).toBe('http://vendor');
    expect(await hit('/v1/vendor-service/health')).toBe('http://vendor');
    expect(await hit('/v1/admin/catalog/listing-suspensions')).toBe('http://product');
    expect(await hit('/v1/admin/vendors/profiles')).toBe('http://vendor');
    await app.close();
  });
});
