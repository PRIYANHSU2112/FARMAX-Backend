import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { VendorCaller } from '../../src/features/vendorstock/vendorstock.service.js';
import { DB_URL, buildTestApp } from './harness.js';

/**
 * D-79 P11 races on the vendor stock views against REAL Postgres (same DB rule as harness.ts): two
 * elections of one damage incident at once leave exactly one; the same choice again is a no-op; another
 * vendor never sees the incident (404, not 403).
 */
describe.skipIf(DB_URL === undefined)('vendor damage election (D-79 P11)', () => {
  let app: FastifyInstance;
  const vendorId = randomUUID();
  const vc = (v: string): VendorCaller => ({ userId: randomUUID(), vendorId: v, ip: '127.0.0.1', requestId: 'it' });

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(() => app.close());

  const incident = () =>
    app.diContainer.resolve('db').wmsDamageIncident.create({
      data: {
        incidentNo: `DMG-IT${randomUUID().slice(0, 8)}`,
        sourceType: 'HOLD',
        sourceId: randomUUID(),
        warehouseId: randomUUID(),
        vendorId,
        variantId: randomUUID(),
        batchId: randomUUID(),
        qty: 4,
        responsibility: 'VENDOR',
        createdBy: randomUUID(),
      },
      select: { id: true },
    });

  it('RETURN and DESTROY at once: one wins, the other gets 409 ELECTION_CLOSED; repeat is a no-op', async () => {
    const { id } = await incident();
    const damage = app.diContainer.resolve('vendorDamage');
    const tries = await Promise.allSettled([damage.elect(vc(vendorId), id, { election: 'RETURN' }), damage.elect(vc(vendorId), id, { election: 'DESTROY' })]);
    const won = tries.filter((t) => t.status === 'fulfilled');
    const lost = tries.filter((t): t is PromiseRejectedResult => t.status === 'rejected');
    expect([won.length, lost.length]).toEqual([1, 1]);
    expect((lost[0]?.reason as { statusCode?: number; details?: { reason?: string } }).details?.reason).toBe('ELECTION_CLOSED');

    const row = await app.diContainer.resolve('db').wmsDamageIncident.findUniqueOrThrow({ where: { id }, select: { election: true, status: true, version: true } });
    expect(row.status).toBe(row.election === 'RETURN' ? 'RETURN_CHOSEN' : 'DESTROY_CHOSEN');
    await damage.elect(vc(vendorId), id, { election: row.election as 'RETURN' | 'DESTROY' });
    const again = await app.diContainer.resolve('db').wmsDamageIncident.findUniqueOrThrow({ where: { id }, select: { version: true } });
    expect(again.version).toBe(row.version);
  });

  it('another vendor gets 404 for the incident', async () => {
    const { id } = await incident();
    await expect(app.diContainer.resolve('vendorDamage').elect(vc(randomUUID()), id, { election: 'RETURN' })).rejects.toMatchObject({ statusCode: 404 });
  });
});
