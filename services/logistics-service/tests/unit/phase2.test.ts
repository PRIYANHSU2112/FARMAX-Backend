import { describe, expect, it } from 'vitest';

import type { Stop } from '../../src/adapters/warehouse-client.js';
import { DEFAULT_TEMPLATES, evaluate } from '../../src/features/checklists/checklists.rules.js';
import { estimate, kmBetween, plannedKm } from '../../src/features/trips/trips.rules.js';

const ITEMS = [...DEFAULT_TEMPLATES.ALL.items, ...DEFAULT_TEMPLATES.REFRIGERATED.items];
const allOk = ITEMS.map((i) => ({
  key: i.key,
  ok: true,
  value: i.kind === 'NUMBER' ? (i.min ?? 0) + 1 : null,
}));

describe('checklist evaluate (FR-DRV-001)', () => {
  it('all answered and OK → nothing blocks', () => {
    expect(evaluate(ITEMS, allOk)).toEqual({ missing: [], failed: [], coldFailed: [] });
  });

  it('missing required answers (a NUMBER needs its value)', () => {
    const answers = allOk
      .filter((a) => a.key !== 'tyres')
      .map((a) => (a.key === 'fuel_pct' ? { key: a.key, ok: true } : a));
    expect(evaluate(ITEMS, answers).missing).toEqual(['tyres', 'fuel_pct']);
  });

  it('a failed blocking check stops the shift; a failed cold-only check only blocks cold loads', () => {
    const answers = allOk.map((a) =>
      a.key === 'brakes' || a.key === 'door_seals' ? { ...a, ok: false } : a,
    );
    expect(evaluate(ITEMS, answers)).toEqual({
      missing: [],
      failed: ['brakes'],
      coldFailed: ['door_seals'],
    });
  });

  it('a NUMBER outside its range fails even when ticked OK; non-blocking failures are ignored', () => {
    const answers = allOk.map((a) => {
      if (a.key === 'precool_c') return { ...a, value: 12 };
      if (a.key === 'cargo_clean') return { ...a, ok: false };
      return a;
    });
    expect(evaluate(ITEMS, answers)).toEqual({
      missing: [],
      failed: [],
      coldFailed: ['precool_c'],
    });
  });
});

const stop = (id: string, lat: number | null, lng: number | null, status = 'DISPATCHED'): Stop => ({
  seq: 0,
  shipmentId: id,
  shipmentNo: id,
  orderNo: null,
  status,
  holdActive: false,
  cold: false,
  attemptNo: 1,
  units: 1,
  weightKg: 1,
  boxes: 1,
  packages: [],
  outForDeliveryAt: null,
  deliveredAt: null,
  customer: { name: null, farmName: null },
  address: {
    line1: null,
    village: null,
    mandal: null,
    district: null,
    pinCode: null,
    formatted: null,
    lat,
    lng,
  },
});
const GEO = { roadFactor: 1.3, avgSpeedKmh: 30 };
const NODE = { lat: 16.75, lng: 81.68 };

describe('route estimates', () => {
  it('chains legs in stop order (straight line × road factor, avg speed)', () => {
    const now = new Date('2026-12-03T04:00:00.000Z');
    const stops = [stop('a', 16.8, 81.26), stop('b', 16.95, 81.25)];
    const eta = estimate(NODE, stops, GEO, now);
    const legA = kmBetween(NODE, { lat: 16.8, lng: 81.26 }) * 1.3;
    expect(eta.get('a')?.distanceKm).toBeCloseTo(legA, 1);
    const expected = now.getTime() + (legA / 30) * 3_600_000;
    expect(Math.abs(Date.parse(eta.get('a')?.etaAt ?? '') - expected)).toBeLessThan(1);
    expect(Date.parse(eta.get('b')?.etaAt ?? '')).toBeGreaterThan(
      Date.parse(eta.get('a')?.etaAt ?? ''),
    );
  });

  it('done stops and stops without coordinates get no estimate', () => {
    const eta = estimate(
      NODE,
      [stop('a', 16.8, 81.26, 'DELIVERED'), stop('b', null, null), stop('c', 16.95, 81.25)],
      GEO,
      new Date(),
    );
    expect([...eta.keys()]).toEqual(['c']);
  });

  it('planned round trip = node → stops → node, null without coordinates', () => {
    const km = plannedKm(NODE, [stop('a', 16.8, 81.26)], 1.3);
    expect(km).toBeCloseTo(2 * kmBetween(NODE, { lat: 16.8, lng: 81.26 }) * 1.3, 0);
    expect(plannedKm(NODE, [stop('a', null, null)], 1.3)).toBeNull();
    expect(plannedKm(null, [stop('a', 16.8, 81.26)], 1.3)).toBeNull();
  });
});

describe('handover time (device clock skew, plan §3)', () => {
  it('corrects a slow phone clock by the send-time skew', async () => {
    const { handoverTime } = await import('../../src/features/visits/visits.rules.js');
    const received = new Date('2026-12-03T05:20:00.000Z');
    const r = handoverTime('2026-12-03T05:08:00.000Z', '2026-12-03T05:10:00.000Z', received, []);
    expect(r).toEqual({
      occurredAt: new Date('2026-12-03T05:18:00.000Z'),
      skewMs: 600_000,
      timeSource: 'DEVICE',
    });
  });

  it('falls back to the receipt time when out of bounds (future, before a previous step)', async () => {
    const { handoverTime } = await import('../../src/features/visits/visits.rules.js');
    const received = new Date('2026-12-03T05:20:00.000Z');
    expect(handoverTime('2026-12-03T05:30:00.000Z', undefined, received, []).timeSource).toBe(
      'SERVER',
    );
    const early = handoverTime('2026-12-03T05:00:00.000Z', undefined, received, [
      new Date('2026-12-03T05:10:00.000Z'),
    ]);
    expect(early).toEqual({ occurredAt: received, skewMs: 0, timeSource: 'SERVER' });
  });

  it('sync backoff 1, 2, 4 … 30 minutes', async () => {
    const { nextSyncDelayMs } = await import('../../src/features/visits/visits.rules.js');
    expect([1, 2, 3, 6, 20].map(nextSyncDelayMs)).toEqual([
      60_000, 120_000, 240_000, 1_800_000, 1_800_000,
    ]);
  });
});
