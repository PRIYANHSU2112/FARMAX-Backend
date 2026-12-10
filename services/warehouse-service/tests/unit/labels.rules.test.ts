import { describe, expect, it } from 'vitest';

import {
  brokenParents,
  countsOf,
  DEFAULT_PRINT,
  gs1Text,
  gtin14,
  labelCountOf,
  parentCode,
  planLevels,
  renderZpl,
  scanVerdict,
} from '../../src/features/labels/labels.rules.js';

describe('D-74 W7 label rules', () => {
  it('plans a carton → case → unit hierarchy (last parents partial)', () => {
    const plan = planLevels(
      [{ level: 'CARTON' }, { level: 'CASE', qtyPerParent: 4 }, { level: 'UNIT', qtyPerParent: 12 }],
      100,
    );
    expect(plan.map((p) => [p.level, p.unitsPer, p.count])).toEqual([
      ['CARTON', 48, 3],
      ['CASE', 12, 9],
      ['UNIT', 1, 100],
    ]);
    expect(countsOf(plan)).toEqual({ CARTON: 3, CASE: 9, UNIT: 100 });
    expect(labelCountOf(plan)).toBe(112);
  });

  it('defaults to unit labels only', () => {
    expect(planLevels(undefined, 7).map((p) => [p.level, p.count])).toEqual([['UNIT', 7]]);
  });

  it('refuses bad shapes with 422 paths', () => {
    const bad = (levels: Parameters<typeof planLevels>[0]): string => {
      try {
        planLevels(levels, 10);
      } catch (e) {
        return JSON.stringify((e as { details?: unknown }).details);
      }
      return '';
    };
    expect(bad([{ level: 'CARTON' }])).toMatch(/UNIT/);
    expect(bad([{ level: 'CASE' }, { level: 'CARTON', qtyPerParent: 2 }, { level: 'UNIT', qtyPerParent: 2 }])).toMatch(/PALLET/);
    expect(bad([{ level: 'CARTON', qtyPerParent: 3 }, { level: 'UNIT', qtyPerParent: 2 }])).toMatch(/top level/);
    expect(bad([{ level: 'CARTON' }, { level: 'UNIT' }])).toMatch(/qtyPerParent/);
    expect(bad([{ level: 'CARTON' }, { level: 'UNIT', qtyPerParent: 0 }])).toMatch(/body.levels.1/);
  });

  it('builds parent codes and GS1 text from a GTIN barcode', () => {
    expect(parentCode('CARTON', 'LBL-2612-0007', 3)).toBe('CT-LBL-2612-0007-0003');
    expect(gtin14('8901234567890')).toBe('08901234567890');
    expect(gtin14('ABC123')).toBeNull();
    expect(gs1Text('8901234567890', 'LF2608', new Date('2027-06-30T00:00:00Z'))).toBe('(01)08901234567890(10)LF2608(17)270630');
    expect(gs1Text(null, 'LF2608', null)).toBeNull();
  });

  it('renders one ZPL block per label with the code in the QR and no PII', () => {
    const zpl = renderZpl(
      [
        { code: 'FX-LF2608-0001', level: 'UNIT', sku: 'VAC^1', name: 'Vaccine', batchNo: 'LF2608', expiry: null, qty: 1, uom: null, gs1: null },
        { code: 'CT-LBL-2612-0007-0001', level: 'CARTON', sku: null, name: null, batchNo: 'LF2608', expiry: null, qty: 48, uom: 'vials', gs1: null },
      ],
      DEFAULT_PRINT,
    );
    expect(zpl.match(/\^XA/g)).toHaveLength(2);
    expect(zpl).toContain('^FDQA,FX-LF2608-0001^FS');
    expect(zpl).toContain('VAC 1');
    expect(zpl).toContain('CARTON x48 vials');
  });

  it('gives scan verdicts', () => {
    expect(scanVerdict(null, undefined)).toEqual({ result: 'INVALID', reason: 'NOT_FOUND' });
    const ok = { status: 'ACTIVE', receiptId: 'r1', labelled: true };
    expect(scanVerdict(ok, 'r1')).toEqual({ result: 'VERIFIED', reason: null });
    expect(scanVerdict(ok, 'r2').reason).toBe('WRONG_CONSIGNMENT');
    expect(scanVerdict({ ...ok, status: 'BROKEN' }, undefined).reason).toBe('BROKEN');
    expect(scanVerdict({ ...ok, status: 'REPLACED' }, undefined).reason).toBe('REPLACED');
    expect(scanVerdict({ ...ok, labelled: false }, undefined).reason).toBe('NOT_LABELLED');
  });

  it('marks a parent BROKEN once its units sit in more than one place (ancestors too)', () => {
    const labels = [
      { code: 'CT1', parentCode: null, status: 'ACTIVE' },
      { code: 'CS1', parentCode: 'CT1', status: 'ACTIVE' },
      { code: 'CS2', parentCode: 'CT1', status: 'ACTIVE' },
    ];
    const together = new Map([
      ['CS1', ['w|-|QC_HOLD']],
      ['CS2', ['w|-|QC_HOLD']],
    ]);
    expect(brokenParents(labels, together)).toEqual([]);
    const cs2Moved = new Map([
      ['CS1', ['w|-|QC_HOLD']],
      ['CS2', ['w|b1|QC_HOLD']],
    ]);
    expect(brokenParents(labels, cs2Moved)).toEqual(['CT1']);
    const cs1Split = new Map([
      ['CS1', ['w|-|QC_HOLD', 'w|-|AVAILABLE']],
      ['CS2', ['w|-|QC_HOLD']],
    ]);
    expect(brokenParents(labels, cs1Split).sort()).toEqual(['CS1', 'CT1']);
    expect(brokenParents([{ ...labels[0]!, status: 'BROKEN' }, labels[1]!, labels[2]!], cs2Moved)).toEqual([]);
  });
});
