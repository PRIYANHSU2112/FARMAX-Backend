import { describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';

describe('OpenAPI spec (merged by the gateway)', () => {
  it('publishes every logistics route with a summary and tag', async () => {
    const app = await buildApp({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: 'postgresql://test:test@localhost:5432/farmx_test',
    });
    const res = await app.inject({ method: 'GET', url: '/api-docs.json' });
    await app.close();
    expect(res.statusCode).toBe(200);
    const spec = res.json<{
      paths: Record<string, Record<string, { summary?: string; tags?: string[] }>>;
    }>();
    const stop = '/driver-app/stops/{shipmentId}';
    const custody = '/driver-app/trips/{tripId}/custody';
    const expected: [string, string][] = [
      // Phase 1: profile, consent, documents
      ['get', '/driver-app/me'],
      ['patch', '/driver-app/me'],
      ['post', '/driver-app/consents'],
      ['get', '/driver-app/documents'],
      ['post', '/driver-app/documents'],
      ['get', '/driver-app/documents/{id}'],
      // Phase 2: shift, trips, route, pings, deliveries, scan, home
      ['get', '/driver-app/shift/start-sheet'],
      ['post', '/driver-app/shifts'],
      ['get', '/driver-app/shifts/current'],
      ['post', '/driver-app/pings'],
      ['get', '/driver-app/trips'],
      ['post', '/driver-app/trips/{tripId}/accept'],
      ['post', '/driver-app/trips/{tripId}/decline'],
      ['post', '/driver-app/trips/{tripId}/back-at-depot'],
      ['get', '/driver-app/route'],
      ['get', `${stop}/navigation`],
      ['get', '/driver-app/deliveries'],
      ['get', '/driver-app/deliveries/{shipmentId}'],
      ['get', '/driver-app/scan/{code}'],
      ['get', '/driver-app/home'],
      ['get', '/driver-app/contacts'],
      // Phase 3: pickup custody
      ['get', custody],
      ['post', `${custody}/scans`],
      ['delete', `${custody}/scans/{packageId}`],
      ['put', `${custody}/condition`],
      ['post', `${custody}/issues`],
      ['post', `${custody}/readings`],
      ['post', `${custody}/submit`],
      // Phase 4: at the farm
      ['get', stop],
      ['get', `${stop}/contact`],
      ['post', `${stop}/start`],
      ['post', `${stop}/arrive`],
      ['post', `${stop}/otp/verify`],
      ['post', `${stop}/otp/resend`],
      ['post', `${stop}/handover/request-override`],
      ['put', `${stop}/handover/seals`],
      ['put', `${stop}/handover/photos/{slot}`],
      ['put', `${stop}/handover/lines`],
      ['put', `${stop}/handover/temperature`],
      ['get', `${stop}/handover`],
      ['post', `${stop}/handover/confirm`],
      ['get', `${stop}/receipt`],
      ['get', '/driver-app/failure-reasons'],
      ['post', `${stop}/contact-attempts`],
      ['post', `${stop}/fail`],
      // Phase 5: end of shift
      ['get', '/driver-app/shifts/current/end-sheet'],
      ['post', '/driver-app/shifts/current/returns/scan'],
      ['post', '/driver-app/shifts/current/end'],
      // Phase 7: node drop of a transfer truck
      ['get', '/driver-app/trips/{tripId}/drops/{stopRef}/custody'],
      ['post', '/driver-app/trips/{tripId}/drops/{stopRef}/custody/scans'],
      ['delete', '/driver-app/trips/{tripId}/drops/{stopRef}/custody/scans/{packageId}'],
      ['put', '/driver-app/trips/{tripId}/drops/{stopRef}/custody/condition'],
      ['post', '/driver-app/trips/{tripId}/drops/{stopRef}/custody/issues'],
      ['post', '/driver-app/trips/{tripId}/drops/{stopRef}/custody/readings'],
      ['post', '/driver-app/trips/{tripId}/drops/{stopRef}/custody/submit'],
      // Phase 6: wallet, bank, statements, rate cards
      ['get', '/driver-app/wallet'],
      ['get', '/driver-app/wallet/chart'],
      ['get', '/driver-app/wallet/transactions'],
      ['get', '/driver-app/wallet/statements/{id}'],
      ['get', '/driver-app/bank'],
      ['put', '/driver-app/bank'],
      ['get', '/driver-app/bank/ifsc/{code}'],
      ['get', '/logistics/statements'],
      ['get', '/logistics/statements/{id}'],
      ['get', '/admin/logistics/statements'],
      ['post', '/admin/logistics/statements/approve'],
      ['post', '/admin/logistics/statements/{id}/hold'],
      ['post', '/admin/logistics/statements/{id}/release'],
      ['post', '/admin/logistics/statements/{id}/reject'],
      ['post', '/admin/logistics/statements/{id}/adjustments'],
      ['post', '/admin/logistics/statements/{id}/retry-payout'],
      ['patch', '/admin/logistics/drivers/{driverId}/tds'],
      ['get', '/admin/logistics/tds'],
      ['get', '/admin/logistics/payment-returns'],
      ['get', '/admin/logistics/payment-returns/{id}'],
      ['post', '/admin/logistics/payment-returns/{id}/approve'],
      ['post', '/admin/logistics/payment-returns/{id}/reject'],
      ['get', '/admin/logistics/rate-cards'],
      ['post', '/admin/logistics/rate-cards'],
      ['patch', '/admin/logistics/rate-cards/{id}'],
      ['get', '/admin/logistics/bank-accounts'],
      ['post', '/admin/logistics/bank-accounts/{id}/approve'],
      ['post', '/admin/logistics/bank-accounts/{id}/reject'],
      // Warehouse panel (scoped) and admin panel (GLOBAL): same handlers
      ...(['/logistics', '/admin/logistics'] as const).flatMap((p): [string, string][] => [
        ['get', `${p}/drivers`],
        ['get', `${p}/drivers/{driverId}`],
        ['get', `${p}/vehicles`],
        ['get', `${p}/vehicles/{vehicleId}`],
        ['get', `${p}/documents`],
        ['post', `${p}/documents`],
        ['get', `${p}/documents/{id}`],
        ['post', `${p}/documents/{id}/approve`],
        ['post', `${p}/documents/{id}/reject`],
        ['get', `${p}/shifts`],
        ['get', `${p}/shifts/{id}`],
        ['get', `${p}/exceptions`],
        ['get', `${p}/exceptions/{id}`],
        ['post', `${p}/exceptions/{id}/acknowledge`],
        ['post', `${p}/exceptions/{id}/resolve`],
        ['get', `${p}/custody`],
        ['get', `${p}/custody/{id}`],
        ['post', `${p}/custody/{id}/confirm`],
        ['post', `${p}/custody/{id}/reject`],
        ['post', `${p}/custody/{id}/issues/{issueId}/resolve`],
        ['get', `${p}/visits`],
        ['get', `${p}/visits/{id}`],
        ['post', `${p}/stops/{shipmentId}/override-deliver`],
        ['get', `${p}/live`],
        ['get', `${p}/statements/{id}/payee`],
        ['post', `${p}/statements/{id}/mark-paid`],
        ['post', `${p}/statements/{id}/payment-returned`],
      ]),
      ['get', '/admin/logistics/settings'],
      ['patch', '/admin/logistics/settings/{key}'],
      ['get', '/admin/logistics/checklist-templates'],
      ['post', '/admin/logistics/checklist-templates'],
      ['patch', '/admin/logistics/checklist-templates/{id}'],
      ['post', '/admin/logistics/projections/resync'],
      ['get', '/admin/logistics/audit'],
      // D-80 P3: delivery fee rates
      ['get', '/admin/logistics/delivery-rates/vehicle-types'],
      ['post', '/admin/logistics/delivery-rates/vehicle-types'],
      ['patch', '/admin/logistics/delivery-rates/vehicle-types/{id}'],
      ['get', '/admin/logistics/delivery-rates/costs'],
      ['post', '/admin/logistics/delivery-rates/costs'],
      ['patch', '/admin/logistics/delivery-rates/costs/{id}'],
      ['delete', '/admin/logistics/delivery-rates/costs/{id}'],
      ['get', '/admin/logistics/delivery-rates/cards'],
      ['post', '/admin/logistics/delivery-rates/cards'],
      ['patch', '/admin/logistics/delivery-rates/cards/{id}'],
      ['delete', '/admin/logistics/delivery-rates/cards/{id}'],
      ['get', '/admin/logistics/delivery-rates/courier'],
      ['put', '/admin/logistics/delivery-rates/courier'],
      ['get', '/admin/logistics/delivery-rates/bulk'],
      ['put', '/admin/logistics/delivery-rates/bulk'],
      ['get', '/admin/logistics/delivery-rates/settings'],
      ['patch', '/admin/logistics/delivery-rates/settings'],
      ['put', '/admin/logistics/delivery-rates/minimums/{warehouseId}'],
      ['get', '/admin/logistics/delivery-rates/fuel-prices'],
      ['post', '/admin/logistics/delivery-rates/fuel-prices'],
      ['patch', '/admin/logistics/delivery-rates/fuel-prices/{id}'],
      ['get', '/admin/logistics/delivery-rates/pincodes/{pinCode}'],
      ['put', '/admin/logistics/delivery-rates/pincodes/{pinCode}'],
      ['get', '/admin/logistics/delivery-rates/lanes'],
      ['put', '/admin/logistics/delivery-rates/lanes/{warehouseId}/{pinCode}'],
      ['post', '/admin/logistics/delivery-rates/lanes/{warehouseId}/{pinCode}/clear-override'],
      ['post', '/admin/logistics/delivery-rates/lanes/rebuild'],
      ['get', '/admin/logistics/delivery-rates/draft'],
      ['get', '/admin/logistics/delivery-rates/publishes'],
      ['get', '/admin/logistics/delivery-rates/publishes/{id}'],
      ['post', '/admin/logistics/delivery-rates/publishes'],
      ['post', '/admin/logistics/delivery-rates/publishes/{id}/approve'],
      ['post', '/admin/logistics/delivery-rates/publishes/{id}/reject'],
      ['post', '/admin/logistics/delivery-rates/publishes/{id}/cancel'],
      ['post', '/admin/logistics/delivery-rates/simulate'],
    ];
    for (const [method, path] of expected)
      expect(spec.paths[path]?.[method], `${method.toUpperCase()} ${path}`).toBeDefined();
    // Every published operation (listed or not) carries a summary and exactly one tag.
    for (const [path, ops] of Object.entries(spec.paths))
      for (const [method, op] of Object.entries(ops)) {
        expect(op.summary, `${method.toUpperCase()} ${path} summary`).toBeTruthy();
        expect(op.tags?.length, `${method.toUpperCase()} ${path} tag`).toBe(1);
      }
    // Nothing internal leaks into the public spec.
    expect(Object.keys(spec.paths).filter((p) => p.startsWith('/internal'))).toEqual([]);
  });
});
