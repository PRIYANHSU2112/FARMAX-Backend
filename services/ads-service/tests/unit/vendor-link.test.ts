import { describe, expect, it } from 'vitest';

import { UNCOVERED, licenceUntilFor } from '../../src/features/advertisers/index.js';

const CAT = '0190a000-0000-7000-8000-0000000000c1';

describe('D-79 licenceUntilFor', () => {
  it('keeps the single earliest expiry while the advertiser is not linked', () => {
    expect(licenceUntilFor({ licenceValidUntil: '2027-01-31', licenceValidity: null }, CAT)).toBe('2027-01-31');
  });
  it('linked: a category needing no licence is valid (null)', () => {
    expect(licenceUntilFor({ licenceValidUntil: '2027-01-31', licenceValidity: {} }, CAT)).toBeNull();
    expect(licenceUntilFor({ licenceValidUntil: null, licenceValidity: { [CAT]: '2027-05-01' } }, null)).toBeNull();
  });
  it('linked: covered → farthest expiry; uncovered → a date every day is after', () => {
    expect(licenceUntilFor({ licenceValidUntil: '2026-01-01', licenceValidity: { [CAT]: '2027-05-01' } }, CAT)).toBe('2027-05-01');
    expect(licenceUntilFor({ licenceValidUntil: null, licenceValidity: { [CAT]: null } }, CAT)).toBe(UNCOVERED);
  });
});
