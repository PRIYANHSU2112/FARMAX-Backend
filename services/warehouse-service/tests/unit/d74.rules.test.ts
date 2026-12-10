import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TIERS,
  type Tier,
  matchTier,
  tierProblems,
} from '../../src/features/approvals/approvals.rules.js';
import { docNo } from '../../src/features/stock/stock.rules.js';
import {
  type CompatBin,
  type CompatItem,
  checkBin,
  compatFailure,
  unitM3,
} from '../../src/features/storage/storage.compat.js';

const CAT_FEED = '0193a5f2-7c1e-7b2a-9f00-00000000f001';
const CAT_CHEM = '0193a5f2-7c1e-7b2a-9f00-00000000c001';

const bin = (o: Partial<CompatBin> = {}): CompatBin => ({
  id: 'b1',
  code: 'A-01-01',
  status: 'ACTIVE',
  binType: 'STORAGE',
  fixedVariantId: null,
  maxUnits: 500,
  maxWeightKg: 1000,
  volumeM3: 2,
  zone: {
    id: 'z1',
    status: 'ACTIVE',
    temperatureClass: 'AMB',
    isSecure: false,
    isFoodGrade: false,
    productCategoryIds: [],
    purpose: 'STORAGE',
  },
  used: { units: 0, kg: 0, m3: 0 },
  frozen: false,
  openException: false,
  zoneCategoryIds: new Set(),
  ...o,
});
const item = (o: Partial<CompatItem> = {}): CompatItem => ({
  variantId: 'v1',
  temperatureClass: 'AMB',
  categoryPath: [CAT_FEED],
  drugSchedule: null,
  hazardClass: null,
  weightGrams: 1000,
  unitM3: 0.001,
  qty: 100,
  intent: 'STORE',
  ...o,
});

describe('D-74 bin compatibility', () => {
  it('a plain ambient SKU fits an empty ambient bin', () => {
    const r = checkBin(bin(), item(), []);
    expect(r).toMatchObject({ ok: true, reasons: [], after: { units: 100, kg: 100 } });
    expect(r.after.m3).toBeCloseTo(0.1);
  });

  it('temperature: cold SKU refused in ambient; ambient allowed in controlled ambient', () => {
    expect(checkBin(bin(), item({ temperatureClass: 'CC_REF' }), []).reasons).toEqual([
      'TEMPERATURE',
    ]);
    const ctl = bin({ zone: { ...bin().zone, temperatureClass: 'AMB_CTL' } });
    expect(checkBin(ctl, item(), []).ok).toBe(true);
  });

  it('hazard, secure schedule, zone categories, purpose and fixed bin', () => {
    const r = checkBin(
      bin({ fixedVariantId: 'v9', zone: { ...bin().zone, productCategoryIds: [CAT_CHEM] } }),
      item({ hazardClass: 'FLAMMABLE', drugSchedule: 'X' }),
      [],
    );
    expect(r.reasons).toEqual(['CATEGORY_NOT_ALLOWED', 'SECURE_ZONE', 'HAZARD', 'FIXED_BIN']);
    expect(checkBin(bin({ binType: 'QUARANTINE' }), item(), []).reasons).toEqual(['PURPOSE']);
    expect(checkBin(bin(), item({ intent: 'QUARANTINE' }), []).reasons).toEqual(['PURPOSE']);
    expect(checkBin(bin({ binType: 'QUARANTINE' }), item({ intent: 'QUARANTINE' }), []).ok).toBe(
      true,
    );
  });

  it('segregation is enforced both ways against stock already in the zone', () => {
    const rule = {
      type: 'SEGREGATION' as const,
      subjectCategoryIds: [CAT_CHEM],
      keepAwayCategoryIds: [CAT_FEED],
      allowedZoneId: null,
    };
    const withChem = bin({ zoneCategoryIds: new Set([CAT_CHEM]) });
    expect(checkBin(withChem, item(), [rule]).reasons).toEqual(['SEGREGATION']);
    const withFeed = bin({ zoneCategoryIds: new Set([CAT_FEED]) });
    expect(checkBin(withFeed, item({ categoryPath: [CAT_CHEM] }), [rule]).reasons).toEqual([
      'SEGREGATION',
    ]);
    expect(checkBin(bin(), item(), [rule]).ok).toBe(true);
  });

  it('food-grade / hazard rules need the named zone (or a matching zone)', () => {
    const food = {
      type: 'FOOD_GRADE_ZONE' as const,
      subjectCategoryIds: [CAT_FEED],
      keepAwayCategoryIds: [],
      allowedZoneId: null,
    };
    expect(checkBin(bin(), item(), [food]).reasons).toEqual(['FOOD_GRADE']);
    expect(checkBin(bin({ zone: { ...bin().zone, isFoodGrade: true } }), item(), [food]).ok).toBe(
      true,
    );
    const haz = {
      type: 'HAZARD_CLASS' as const,
      subjectCategoryIds: [CAT_FEED],
      keepAwayCategoryIds: [],
      allowedZoneId: 'z2',
    };
    expect(checkBin(bin(), item(), [haz]).reasons).toEqual(['HAZARD']);
  });

  it('capacity: units, kg and m³ after open allocations; unknown weight / size skip that limit', () => {
    const full = bin({ used: { units: 450, kg: 950, m3: 1.95 } });
    const r = checkBin(full, item(), []);
    expect(r.reasons).toEqual(['WEIGHT', 'VOLUME', 'UNITS']);
    expect(compatFailure(r.reasons)).toEqual({ status: 409, code: 'INSUFFICIENT_CAPACITY' });
    expect(
      checkBin(
        bin({ maxUnits: null, used: { units: 450, kg: 0, m3: 0 } }),
        item({ weightGrams: null, unitM3: null }),
        [],
      ).ok,
    ).toBe(true);
  });

  it('frozen / blocked bins and mixed failures map to 422', () => {
    const r = checkBin(bin({ frozen: true, openException: true }), item({ qty: 600 }), []);
    expect(r.reasons).toEqual(['UNITS', 'FROZEN', 'BLOCKED']);
    expect(compatFailure(r.reasons)).toEqual({ status: 422, code: 'INCOMPATIBLE_BIN' });
  });

  it('unit volume from mm', () => {
    expect(unitM3(100, 100, 100)).toBeCloseTo(0.001);
    expect(unitM3(100, null, 100)).toBeNull();
  });
});

describe('D-74 approval matrix', () => {
  const adj = DEFAULT_TIERS.STOCK_ADJUSTMENT;
  it('tier 1 always; tier 2 when ANY threshold is reached (absolute values)', () => {
    expect(matchTier(adj, { units: 10, pct: 1, value: 1000 }).permission).toBe('inventory.adjust');
    expect(matchTier(adj, { units: -50, pct: 0, value: 0 }).tier).toBe(2);
    expect(matchTier(adj, { units: 1, pct: 5, value: null }).tier).toBe(2);
    expect(matchTier(adj, { units: 1, pct: null, value: 50_000 }).permission).toBe(
      'inventory.adjust_major',
    );
  });

  it('validates contiguous tiers, tier 1 without thresholds and GLOBAL approver keys', () => {
    expect(tierProblems(adj)).toEqual([]);
    const bad: Tier[] = [
      {
        tier: 1,
        minUnits: 5,
        minPct: null,
        minValue: null,
        permission: 'inventory.adjust',
        label: 'x',
      },
      {
        tier: 3,
        minUnits: null,
        minPct: null,
        minValue: null,
        permission: 'warehouse.view',
        label: 'y',
      },
    ];
    expect(tierProblems(bad)).toEqual([
      'tiers must be numbered 1, 2, 3 … without gaps',
      'tier 1 applies to every request: no thresholds',
      'tier 3 needs a units, % or value threshold',
      'tier 3: warehouse.view is not a GLOBAL approver permission',
    ]);
  });
});

describe('D-74 document numbers', () => {
  it('new kinds keep KIND-YYMM-NNNN', () => {
    expect(docNo('GRN', 2612, 7)).toBe('GRN-2612-0007');
    expect(docNo('PO', 2612, 12345)).toBe('PO-2612-12345');
  });
});
