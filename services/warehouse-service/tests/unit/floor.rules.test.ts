import { describe, expect, it } from 'vitest';

import {
  DEFAULT_STRATEGY,
  type RankBin,
  binState,
  fillPct,
  rankBins,
  readStrategy,
  stepOf,
  strategyIssues,
  strategyView,
} from '../../src/features/floor/floor.rules.js';

/** D-74 W8 floor rules: strategy validation, bin ranking, step chips, fill %, bin state. */
const bin = (code: string, o: Partial<RankBin> = {}): RankBin => ({
  id: code,
  code,
  fixedVariantId: null,
  zoneTemperatureClass: 'AMB',
  zoneCategoryIds: [],
  level: null,
  position: null,
  usedUnits: 0,
  variants: [],
  batches: [],
  ...o,
});
const item = { variantId: 'V', batchId: 'B', temperatureClass: 'AMB', categoryPath: ['C1', 'C2'] };

describe('readStrategy', () => {
  it('keeps a valid saved strategy as it is', () => {
    expect(readStrategy([...DEFAULT_STRATEGY].reverse())).toEqual(DEFAULT_STRATEGY);
  });

  it('never fails on a row written by another version', () => {
    for (const raw of [undefined, null, {}, 'x', [], [null], [{ type: 'OLD_RULE', priority: 1 }]])
      expect(strategyView(readStrategy(raw))).toHaveLength(DEFAULT_STRATEGY.length);
    const kept = readStrategy([{ type: 'OLD_RULE', priority: 1 }, { type: 'NEAREST_EMPTY', priority: 2, enabled: true }]);
    expect(kept[0]).toMatchObject({ type: 'NEAREST_EMPTY', priority: 1, enabled: true });
    expect(kept.slice(1).every((r) => !r.enabled)).toBe(true);
    expect(strategyIssues(kept)).toEqual([]);
  });
});

describe('strategyIssues', () => {
  it('accepts the default set', () => {
    expect(strategyIssues(DEFAULT_STRATEGY)).toEqual([]);
  });
  it('flags missing, duplicate and gapped rules', () => {
    const [a, b] = DEFAULT_STRATEGY;
    const issues = strategyIssues([a!, { ...b!, type: a!.type, priority: 4 }]);
    expect(issues).toContain('each rule type may appear once');
    expect(issues).toContain('rule NEAREST_EMPTY is missing');
    expect(issues).toContain('priorities must be 1..n without gaps');
  });
});

describe('rankBins', () => {
  it('fixed bin first, then same batch, then same SKU, then empty by level/slot', () => {
    const bins = [
      bin('E2', { level: 2 }),
      bin('E1', { level: 1, position: 3 }),
      bin('SKU', { usedUnits: 5, variants: ['V'] }),
      bin('BATCH', { usedUnits: 5, variants: ['V'], batches: ['B'] }),
      bin('FIX', { fixedVariantId: 'V', usedUnits: 9 }),
    ];
    const out = rankBins(bins, item, DEFAULT_STRATEGY);
    expect(out.map((r) => r.bin.code)).toEqual(['FIX', 'BATCH', 'SKU', 'E1', 'E2']);
    expect(out.map((r) => r.decidedBy)).toEqual([
      'FIXED_BIN',
      'FEFO_CONSOLIDATION',
      'SAME_CLASS_TEMP',
      'SAME_CLASS_TEMP',
      'SAME_CLASS_TEMP',
    ]);
  });
  it('follows priorities and skips disabled rules', () => {
    const rules = DEFAULT_STRATEGY.map((r) =>
      r.type === 'NEAREST_EMPTY'
        ? { ...r, priority: 1 }
        : r.type === 'FIXED_BIN'
          ? { ...r, priority: 5, enabled: false }
          : { ...r, priority: r.priority },
    );
    const out = rankBins([bin('FULL', { fixedVariantId: 'V', usedUnits: 3 }), bin('EMPTY')], item, rules);
    expect(out[0]).toMatchObject({ bin: { code: 'EMPTY' }, decidedBy: 'NEAREST_EMPTY' });
  });
  it('zone rules match any category on the path; no winning rule → null', () => {
    const cold = { ...item, temperatureClass: 'CC_2_8' };
    const out = rankBins([bin('X', { usedUnits: 1 }), bin('Z', { usedUnits: 1, zoneCategoryIds: ['C2'] })], cold, DEFAULT_STRATEGY);
    expect(out.map((r) => [r.bin.code, r.decidedBy])).toEqual([
      ['Z', 'ZONE_RULES'],
      ['X', null],
    ]);
  });
});

describe('stepOf', () => {
  const base = {
    kind: 'PUTAWAY' as const,
    status: 'IN_PROGRESS' as const,
    qty: 10,
    scannedQty: 0,
    allocatedBinId: null,
    binVerifiedAt: null,
    sourceScannedAt: null,
  };
  it('walks scan → allocate → verify → confirm', () => {
    expect(stepOf(base).step).toBe('SCAN_ITEMS');
    expect(stepOf({ ...base, scannedQty: 10 }).step).toBe('ALLOCATE_BIN');
    expect(stepOf({ ...base, scannedQty: 10, allocatedBinId: 'b' }).step).toBe('VERIFY_BIN');
    expect(stepOf({ ...base, scannedQty: 10, allocatedBinId: 'b', binVerifiedAt: new Date() })).toEqual({ step: 'CONFIRM', label: 'Ready' });
  });
  it('moves need the source scan first; terminal and approval states win', () => {
    expect(stepOf({ ...base, kind: 'REPLENISH' }).step).toBe('SCAN_SOURCE');
    expect(stepOf({ ...base, status: 'PENDING_APPROVAL' }).step).toBe('APPROVAL');
    expect(stepOf({ ...base, kind: 'BIN_TRANSFER', status: 'DONE' }).label).toBe('Moved');
  });
});

describe('fillPct / binState', () => {
  it('uses the strictest known limit; unknown use → null', () => {
    expect(fillPct({ units: 50, kg: 10, m3: 0 }, { units: 100, kg: 20, m3: 5 })).toBe(50);
    expect(fillPct({ units: 10, kg: 18, m3: 0 }, { units: 100, kg: 20, m3: 5 })).toBe(90);
    expect(fillPct({ units: 0, kg: 0, m3: 0 }, { units: null, kg: 0, m3: 0 })).toBe(0);
    expect(fillPct({ units: 4, kg: 0, m3: 0 }, { units: null, kg: 0, m3: 0 })).toBeNull();
  });
  it('blocked > frozen > full > reserved > occupied', () => {
    const b = { status: 'ACTIVE', zoneStatus: 'ACTIVE', openException: false, frozen: false, usedUnits: 0, allocatedUnits: 0, fillPct: 0 };
    expect(binState(b)).toBe('AVAILABLE');
    expect(binState({ ...b, allocatedUnits: 5 })).toBe('RESERVED');
    expect(binState({ ...b, usedUnits: 5 })).toBe('OCCUPIED');
    expect(binState({ ...b, usedUnits: 5, fillPct: 100 })).toBe('FULL');
    expect(binState({ ...b, frozen: true, fillPct: 100 })).toBe('FROZEN');
    expect(binState({ ...b, openException: true, frozen: true })).toBe('BLOCKED');
    expect(binState({ ...b, zoneStatus: 'MAINTENANCE' })).toBe('BLOCKED');
  });
});
