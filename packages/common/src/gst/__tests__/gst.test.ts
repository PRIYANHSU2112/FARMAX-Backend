import { describe, expect, it } from 'vitest';

import { INWARD_EWAY_NO, toGstStateCode } from '../index.js';

describe('INWARD_EWAY_NO (GSTN advisory 687)', () => {
  it('takes the old and new lengths: 12 / 14 for a bill, 10 / 11 for a consolidated one', () => {
    const ok = [9, 10, 11, 12, 13, 14, 15].filter((n) => INWARD_EWAY_NO.test('1'.repeat(n)));
    expect(ok).toEqual([10, 11, 12, 14]);
    expect(INWARD_EWAY_NO.test('EWB-1234567')).toBe(false);
  });
});

describe('toGstStateCode', () => {
  it('maps 2-letter state codes to GST codes', () => {
    expect(toGstStateCode('AP')).toBe('37');
    expect(toGstStateCode('ap')).toBe('37');
    expect(toGstStateCode('TS')).toBe('36');
    expect(toGstStateCode('TG')).toBe('36');
    expect(toGstStateCode('KA')).toBe('29');
    expect(toGstStateCode('OD')).toBe('21');
  });

  it('passes valid GST codes through', () => {
    expect(toGstStateCode('37')).toBe('37');
    expect(toGstStateCode('07')).toBe('07');
  });

  it('returns null for unknown or empty input', () => {
    expect(toGstStateCode(null)).toBeNull();
    expect(toGstStateCode(undefined)).toBeNull();
    expect(toGstStateCode('')).toBeNull();
    expect(toGstStateCode('ZZ')).toBeNull();
    expect(toGstStateCode('28')).toBeNull(); // old Andhra Pradesh, no longer issued
    expect(toGstStateCode('99')).toBeNull();
  });
});
