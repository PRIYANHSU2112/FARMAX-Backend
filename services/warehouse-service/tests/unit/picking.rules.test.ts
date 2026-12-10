import { describe, expect, it } from 'vitest';

import { FulfilmentPicking } from '../../src/features/fulfilment/fulfilment.picking.js';
import * as V from '../../src/features/fulfilment/fulfilment.picking.validation.js';

const loc = (binId: string, binCode: string, zoneCode: string, zoneSortOrder: number) => [
  binId,
  { binId, binCode, zoneId: `z-${zoneCode}`, zoneCode, zoneName: zoneCode, zoneSortOrder },
];

/** Only `storageService.binLocations` is used by the path helpers. */
const picking = new FulfilmentPicking({
  storageService: {
    binLocations: () =>
      Promise.resolve(new Map([loc('b1', 'B-01-01', 'COLD', 2), loc('b2', 'A-02-01', 'DRY', 1), loc('b3', 'A-01-09', 'DRY', 1)] as never)),
  },
} as never);

describe('D-75 pick path', () => {
  it('walks zones by sort order, then bin code; unbinned last; one stop per bin', async () => {
    const rows = [
      { id: 1, binId: 'b1' },
      { id: 2, binId: null },
      { id: 3, binId: 'b2' },
      { id: 4, binId: 'b3' },
      { id: 5, binId: 'b2' },
    ];
    const { rows: sorted } = await picking.ordered(rows);
    expect(sorted.map((r) => r.id)).toEqual([4, 3, 5, 1, 2]);
    const stops = await picking.stops(rows);
    expect(stops.map((s) => [s.seq, s.binCode, s.lines.length])).toEqual([
      [1, 'A-01-09', 1],
      [2, 'A-02-01', 2],
      [3, 'B-01-01', 1],
      [4, null, 1],
    ]);
  });
});

describe('D-75 picking validation', () => {
  const ok = (schema: { body: { validate: (v: unknown) => { error?: unknown } } }, v: unknown) => schema.body.validate(v).error === undefined;

  it('slots: one order per slot and one slot per order in a call', () => {
    const id = '019a0000-0000-7000-8000-000000000001';
    const id2 = '019a0000-0000-7000-8000-000000000002';
    expect(ok(V.waveSlots, { containerId: id, slots: [{ shipmentId: id, slotNo: 1 }, { shipmentId: id2, slotNo: 2 }] })).toBe(true);
    expect(ok(V.waveSlots, { containerId: id, slots: [{ shipmentId: id, slotNo: 1 }, { shipmentId: id2, slotNo: 1 }] })).toBe(false);
    expect(ok(V.waveSlots, { containerId: id, slots: [{ shipmentId: id, slotNo: 1 }, { shipmentId: id, slotNo: 2 }] })).toBe(false);
  });

  it('reallocate to a named lot needs a reason; escalate needs a note; containers need a code', () => {
    const id = '019a0000-0000-7000-8000-000000000001';
    expect(ok(V.reallocate, { expectedVersion: 0 })).toBe(true);
    expect(ok(V.reallocate, { positionId: id, expectedVersion: 0 })).toBe(false);
    expect(ok(V.reallocate, { positionId: id, reason: 'Older lot damaged', expectedVersion: 0 })).toBe(true);
    expect(ok(V.escalate, { expectedVersion: 0 })).toBe(false);
    expect(ok(V.containerCreate, { warehouseId: id, code: 'cart 7', type: 'CART', slotCount: 4 })).toBe(false);
    expect(ok(V.containerCreate, { warehouseId: id, code: 'cart-07', type: 'CART', slotCount: 4 })).toBe(true);
    expect(ok(V.pickScan, { allocationId: id, binCode: 'A-01-02', code: 'X', qty: 0 })).toBe(false);
  });
});
