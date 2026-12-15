import { describe, expect, it } from 'vitest';

import {
  GUARDRAILS,
  isDeep,
  ladderIssues,
  nextTierOn,
  programmeState,
  recommendedTool,
  simulate,
  tierFor,
  withGuardrails,
  yearEndPeriods,
} from '../../src/features/liquidation/liquidation.rules.js';
import { groupsOf } from '../../src/features/liquidation/liquidation.service.js';

const ladder = withGuardrails(null);
const tiers = (a: number, b: number, c: number, pa = 10, pb = 20, pc = 35) => [
  { tier: 1 as const, daysToExpiry: a, discountPct: pa },
  { tier: 2 as const, daysToExpiry: b, discountPct: pb },
  { tier: 3 as const, daysToExpiry: c, discountPct: pc },
];

describe('ladder rules', () => {
  it('accepts the defaults and refuses out-of-band or misordered tiers', () => {
    expect(ladderIssues(tiers(90, 60, 30))).toEqual([]);
    expect(ladderIssues(tiers(90, 60, 30, 20)).map((i) => i.path)).toEqual(['tiers.0.discountPct']);
    expect(ladderIssues(tiers(60, 60, 30)).some((i) => i.message.includes('closer to expiry'))).toBe(true);
    expect(ladderIssues(tiers(90, 60, 30).slice(0, 2)).map((i) => i.message)).toContain('Tier 3 is missing');
  });

  it('flags a change as deep only when Tier 3 moves', () => {
    expect(isDeep(ladder, tiers(100, 60, 30))).toBe(false);
    expect(isDeep(ladder, tiers(90, 60, 25))).toBe(true);
    expect(isDeep(ladder, tiers(90, 60, 30, 10, 20, 40))).toBe(true);
  });

  it('places a batch on the deepest tier reached', () => {
    expect(tierFor(null, ladder)).toBe(0);
    expect(tierFor(91, ladder)).toBe(0);
    expect(tierFor(90, ladder)).toBe(1);
    expect(tierFor(31, ladder)).toBe(2);
    expect(tierFor(-5, ladder)).toBe(3);
  });

  it('dates the next tier only within a week', () => {
    expect(nextTierOn(65, ladder, '2026-12-15')).toBe('2026-12-20');
    expect(nextTierOn(70, ladder, '2026-12-15')).toBeNull();
    expect(nextTierOn(20, ladder, '2026-12-15')).toBeNull();
  });

  it('recommends a tool (none for locked stock)', () => {
    expect(recommendedTool({ locked: 'EXPIRED', tier: 3, daysSinceReceipt: 10, weeklyOfftake: 0 })).toBeNull();
    expect(recommendedTool({ locked: null, tier: 0, daysSinceReceipt: 160, weeklyOfftake: 5 })).toBe('DAY_180');
    expect(recommendedTool({ locked: null, tier: 2, daysSinceReceipt: 10, weeklyOfftake: 5 })).toBe('FLASH_SALE');
    expect(recommendedTool({ locked: null, tier: 1, daysSinceReceipt: 10, weeklyOfftake: 0 })).toBe('BXGY');
    expect(recommendedTool({ locked: null, tier: 1, daysSinceReceipt: 10, weeklyOfftake: 3 })).toBe('COMBO');
  });
});

describe('simulate', () => {
  const band = { minPct: 15, maxPct: 30 };
  it('commission term: fee on the discounted price, at least the minimum fee', () => {
    const s = simulate({ listPaise: 100_000, units: 1, discountPct: 20, band, floorPct: 50, term: { basis: 'COMMISSION', commissionBps: 1_000, minFeePaise: 5_000, ratePaise: null } });
    expect(s).toMatchObject({ farmerPrice: '800.00', farmxFee: '80.00', vendorReceipt: '720.00', floor: '500.00', belowFloor: false, insideGuardrail: true, feeBasis: 'COMMISSION' });
    expect(simulate({ listPaise: 10_000, units: 2, discountPct: 20, band, floorPct: 50, term: { basis: 'COMMISSION', commissionBps: 100, minFeePaise: 500, ratePaise: null } }).farmxFee).toBe('10.00');
  });
  it('rate term: the vendor rate drops by the discount', () => {
    const s = simulate({ listPaise: 100_000, units: 1, discountPct: 10, band, floorPct: 50, term: { basis: 'RATE', commissionBps: null, minFeePaise: null, ratePaise: 70_000 } });
    expect(s).toMatchObject({ farmerPrice: '900.00', vendorReceipt: '600.00', farmxFee: '300.00', insideGuardrail: false });
  });
  it('below the floor and without a term', () => {
    const s = simulate({ listPaise: 100_000, units: 1, discountPct: 60, band, floorPct: 50, term: null });
    expect(s).toMatchObject({ belowFloor: true, farmxFee: '0.00', feeBasis: 'NOT_AVAILABLE' });
  });
});

describe('programme state and year-end windows', () => {
  it('derives SCHEDULED / LIVE / ENDED from the dates once approved', () => {
    expect(programmeState('APPROVED', '2026-12-20', '2026-12-31', '2026-12-15')).toBe('SCHEDULED');
    expect(programmeState('APPROVED', '2026-12-10', '2026-12-31', '2026-12-15')).toBe('LIVE');
    expect(programmeState('APPROVED', '2026-12-01', '2026-12-14', '2026-12-15')).toBe('ENDED');
    expect(programmeState('PAUSED', '2026-12-01', '2026-12-31', '2026-12-15')).toBe('PAUSED');
  });
  it('lists the next calendar and fiscal year-ends with plan-by 14 days before', () => {
    expect(yearEndPeriods('2026-12-15').map((p) => [p.periodId, p.from, p.planBy])).toEqual([
      ['CAL-2026', '2026-12-01', '2026-11-17'],
      ['FY-2027', '2027-03-01', '2027-02-15'],
    ]);
    expect(yearEndPeriods('2026-02-01').map((p) => p.periodId)).toEqual(['FY-2026', 'CAL-2026']);
  });
});

describe('groupsOf (programme → promotions)', () => {
  const line = (variantId: string, pct: number, units = 10, price = '100.00') => ({ batchId: `b-${variantId}-${String(pct)}`, warehouseId: 'w', variantId, sku: null, item: 'x', batch: 'B1', units, price, pct });
  it('one promotion per distinct %, a variant keeps its smaller %', () => {
    const g = groupsOf({ id: 'p1', tool: 'TERRITORY_EVENT', discountPct: null, lines: [line('v1', 20), line('v1', 35), line('v2', 35), line('v3', 10)] as never });
    expect(g.map((x) => [x.ref, x.pct, x.variants])).toEqual([
      ['liq:p1', 35, ['v2']],
      ['liq:p1-1', 20, ['v1']],
      ['liq:p1-2', 10, ['v3']],
    ]);
    expect(g[1]?.listPaise).toBe(200_000);
  });
  it('combo / buy-X-get-Y stay one promotion', () => {
    expect(groupsOf({ id: 'p2', tool: 'BXGY', discountPct: null, lines: [line('v1', 33)] as never }).map((x) => x.ref)).toEqual(['liq:p2']);
  });
  it('guardrails stay ordered Tier 1 → 3', () => {
    expect(GUARDRAILS.map((g) => g.daysToExpiry)).toEqual([90, 60, 30]);
  });
});
