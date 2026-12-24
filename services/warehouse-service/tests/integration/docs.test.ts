import { describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

describe('OpenAPI spec (merged by the gateway)', () => {
  it('publishes every warehouse route with its docs', async () => {
    const app = await buildApp({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: 'postgresql://test:test@localhost:5432/farmx_test',
    });
    const res = await app.inject({ method: 'GET', url: '/api-docs.json' });
    await app.close();
    expect(res.statusCode).toBe(200);
    const paths = Object.keys(res.json<{ paths: Record<string, unknown> }>().paths);
    for (const p of [
      '/admin/warehouses',
      '/admin/warehouses/{id}',
      '/admin/warehouses/{id}/activate',
      '/admin/warehouses/{id}/service-areas',
      '/admin/warehouses/{id}/service-areas/{areaId}/reassign',
      '/admin/warehouses/coverage/{pinCode}',
      '/admin/warehouses/lookups',
      '/admin/wms/me',
      '/admin/wms/search',
      // D-62 gate & weighbridge (panel + admin audiences, setup)
      '/wms/gate/summary',
      '/wms/gate/shipments',
      '/wms/gate/shipments/{id}',
      '/wms/gate/entries',
      '/wms/gate/entries/{id}/approve',
      '/wms/gate/entries/{id}/turn-away',
      '/wms/gate/entries/{id}/weighments',
      '/wms/gate/entries/{id}/reconciliation',
      '/wms/gate/entries/{id}/exit',
      '/wms/gate/passes/scan',
      '/wms/gate/passes/{passNo}/reissue',
      '/wms/gate/weighments/{id}/review',
      '/wms/gate/appointments/slots',
      '/wms/gate/asns/{id}/convert',
      '/wms/gate/visitors',
      '/wms/gate/security-checks',
      '/admin/wms/gate/summary',
      '/admin/warehouses/{id}/weigh-scales',
      '/admin/warehouses/{id}/gate-settings',
    ])
      expect(paths).toContain(p);
    // Every gate route is documented with a summary and a tag (D-62).
    const spec = res.json<{
      paths: Record<
        string,
        Record<string, { summary?: string; tags?: string[]; responses?: Record<string, unknown> }>
      >;
    }>();
    const gate = Object.entries(spec.paths).filter(
      ([p]) => p.includes('/gate/') || p.includes('weigh-scales') || p.includes('gate-settings'),
    );
    expect(gate.length).toBeGreaterThan(80);
    for (const [p, ops] of gate)
      for (const [m, op] of Object.entries(ops)) {
        expect(op.summary, `${m} ${p}`).toBeTruthy();
        expect(op.tags?.length, `${m} ${p}`).toBe(1);
      }
    // D-75 P6 Swagger review: every fulfilment / dispatch route (both audiences) has a summary,
    // one tag and a documented 2xx response.
    const flow = Object.entries(spec.paths).filter(([p]) =>
      /^\/(admin\/)?wms\/(fulfilment|dispatch)\//.test(p),
    );
    expect(flow.length).toBeGreaterThan(300);
    for (const [p, ops] of flow)
      for (const [m, op] of Object.entries(ops)) {
        expect(op.summary, `${m} ${p}`).toBeTruthy();
        expect(op.tags?.length, `${m} ${p}`).toBe(1);
        expect(
          Object.keys(op.responses ?? {}).some((c) => c.startsWith('2')),
          `${m} ${p}`,
        ).toBe(true);
      }
    for (const p of [
      '/wms/fulfilment/control/summary',
      '/wms/fulfilment/shipments/{id}/pick/scan',
      '/wms/fulfilment/waves/{id}/close',
      '/wms/fulfilment/shipments/{id}/pack/complete',
      '/wms/dispatch/trips/{id}/checklist/confirm',
      '/wms/dispatch/trips/{id}/scan-out',
      '/wms/dispatch/courier-consignments/{id}/handover',
      '/wms/dispatch/fleet/board',
      '/wms/dispatch/trips/{id}/closure',
      '/admin/wms/dispatch/maintenance/{id}/complete',
    ])
      expect(paths).toContain(p);
    // D-77 W10 cold chain (both audiences) + the device-key ingest route.
    const cold = Object.entries(spec.paths).filter(([p]) => /^\/(admin\/)?wms\/coldchain\//.test(p) || p.startsWith('/iot/'));
    expect(cold.length).toBeGreaterThanOrEqual(69);
    for (const [p, ops] of cold)
      for (const [m, op] of Object.entries(ops)) {
        expect(op.summary, `${m} ${p}`).toBeTruthy();
        expect(op.tags?.length, `${m} ${p}`).toBe(1);
        expect(Object.keys(op.responses ?? {}).some((c) => c.startsWith('2')), `${m} ${p}`).toBe(true);
      }
    expect(paths).toContain('/iot/coldchain/readings');
    // D-84 adds 6 loss case routes. D-77 W17 returns (both audiences): 9 routes each, + D-78 kpis and analytics.
    const ret = Object.entries(spec.paths).filter(([p]) => /^\/(admin\/)?wms\/returns/.test(p));
    expect(ret.flatMap(([, ops]) => Object.keys(ops)).length).toBe(34);
    for (const [p, ops] of ret)
      for (const [m, op] of Object.entries(ops)) {
        expect(op.summary, `${m} ${p}`).toBeTruthy();
        expect(op.tags?.length, `${m} ${p}`).toBe(1);
      }
    // D-79 P7 vendor portal stock views (18 ops) + staff damage / storage routes (7 per audience).
    const vend = Object.entries(spec.paths).filter(([p]) => p.startsWith('/vendor/'));
    expect(vend.flatMap(([, ops]) => Object.keys(ops)).length).toBe(18);
    for (const [p, ops] of vend)
      for (const [m, op] of Object.entries(ops)) expect(op.tags, `${m} ${p}`).toEqual(['Vendor Portal · Stock']);
    for (const p of ['/wms/stock/damage-incidents/{id}/cancel', '/admin/wms/dispositions/{id}/execute', '/wms/nodes/{nodeId}/storage-charges'])
      expect(paths).toContain(p);
    expect(Object.keys(spec.paths).some((p) => p.startsWith('/internal/'))).toBe(false);
  });
});
