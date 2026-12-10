import { describe, expect, it } from 'vitest';

import {
  dnLine,
  dnTotals,
  gtinForms,
  inspectionResult,
  parseGs1,
  rupees,
  sampleSize,
  scorecard,
  toPaise,
  varianceOf,
} from '../../src/features/receiving/receiving.rules.js';

const GS = String.fromCharCode(29);

describe('D-74 receiving variances', () => {
  const line = (expectedQty: number, countedQty: number, damagedQty = 0, planned = true) => ({
    lineNo: 1,
    planned,
    expectedQty,
    countedQty,
    damagedQty,
  });
  it('short / excess / damaged / unplanned', () => {
    expect(varianceOf(line(100, 90))).toEqual([{ type: 'SHORT', qty: 10 }]);
    expect(varianceOf(line(100, 105, 3))).toEqual([
      { type: 'EXCESS', qty: 5 },
      { type: 'DAMAGED', qty: 3 },
    ]);
    expect(varianceOf(line(0, 12, 0, false))).toEqual([{ type: 'UNPLANNED', qty: 12 }]);
    expect(varianceOf(line(50, 50))).toEqual([]);
  });
  it('inspection result from per-line decisions', () => {
    expect(inspectionResult([{ acceptedQty: 10, holdQty: 0 }])).toBe('ACCEPT');
    expect(inspectionResult([{ acceptedQty: 0, holdQty: 4 }])).toBe('REJECT');
    expect(inspectionResult([{ acceptedQty: 6, holdQty: 4 }])).toBe('PARTIAL');
  });
  it('sample size follows the lot table and never exceeds the lot', () => {
    expect(sampleSize(0)).toBe(0);
    expect(sampleSize(1)).toBe(1);
    expect(sampleSize(8)).toBe(2);
    expect(sampleSize(90)).toBe(5);
    expect(sampleSize(5000)).toBe(20);
  });
});

describe('D-74 debit-note money (paise, half up)', () => {
  it('parses and formats rupees exactly', () => {
    expect(toPaise('12.345')).toBe(1235);
    expect(toPaise('0.999')).toBe(100);
    expect(toPaise('-4.50')).toBe(-450);
    expect(toPaise(125.5)).toBe(12550);
    expect(rupees(1235)).toBe('12.35');
    expect(rupees(-5)).toBe('-0.05');
  });
  it('line tax rounds half up per line; totals add the lines', () => {
    expect(dnLine({ qty: 3, rate: '33.33', gstRate: '18' })).toEqual({ amount: 9999, tax: 1800 });
    expect(dnLine({ qty: 1, rate: '0.05', gstRate: '10' })).toEqual({ amount: 5, tax: 1 });
    expect(
      dnTotals([
        { qty: 3, rate: '33.33', gstRate: '18' },
        { qty: 1, rate: '100', gstRate: 0 },
      ]),
    ).toEqual({ subtotal: 19999, taxTotal: 1800, total: 21799 });
  });
});

describe('D-74 GS1 codes', () => {
  it('bracketed element string', () => {
    expect(parseGs1('(01)08901234567890(10)b-77(17)270630')).toEqual({
      gtin: '08901234567890',
      batchNo: 'B-77',
      expiry: '2027-06-30',
    });
  });
  it('unbracketed with FNC1 after the batch; day 00 = last day of the month', () => {
    expect(parseGs1(`]d20108901234567890` + `10LOT9${GS}17270200`)).toEqual({
      gtin: '08901234567890',
      batchNo: 'LOT9',
      expiry: '2027-02-28',
    });
    expect(parseGs1('011890123456789017280200')?.expiry).toBe('2028-02-29');
  });
  it('rejects codes without a 14-digit GTIN', () => {
    expect(parseGs1('(10)ABC')).toBeNull();
    expect(parseGs1('hello')).toBeNull();
  });
  it('GTIN-14 → EAN-13 / UPC-A forms', () => {
    expect(gtinForms('00012345678905')).toEqual(
      expect.arrayContaining(['00012345678905', '12345678905', '0012345678905', '012345678905']),
    );
  });
});

describe('D-74 vendor scorecard', () => {
  it('perfect vendor scores 100 / A; no data → null', () => {
    const s = scorecard({
      receivings: 10,
      onTimeInFull: 10,
      expected: 1000,
      absVariance: 0,
      counted: 1000,
      rejected: 0,
      lines: 20,
      goodShelfLife: 20,
    });
    expect(s.rating).toEqual({ score: 100, band: 'A' });
    expect(s.acceptancePct).toBe(100);
    const none = scorecard({
      receivings: 0,
      onTimeInFull: 0,
      expected: 0,
      absVariance: 0,
      counted: 0,
      rejected: 0,
      lines: 0,
      goodShelfLife: 0,
    });
    expect(none.rating).toEqual({ score: null, band: null });
  });
  it('misses lower the band', () => {
    const s = scorecard({
      receivings: 10,
      onTimeInFull: 6,
      expected: 1000,
      absVariance: 80,
      counted: 1000,
      rejected: 50,
      lines: 10,
      goodShelfLife: 5,
    });
    expect(s.otifPct).toBe(60);
    expect(s.receiptVariancePct).toBe(8);
    expect(s.rejectionPct).toBe(5);
    expect(s.rating.band).toBe('D');
  });
});
