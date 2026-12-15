import { describe, expect, it } from 'vitest';

import { computeCoverage, coversCategory, earliestCover, requirementsOf } from '../../src/features/profiles/index.js';

const C1 = 'c1';
const C2 = 'c2';
const today = '2026-12-15';
const lic = (o: Partial<{ type: string; categoryIds: string[]; status: string; validFrom: string | null; expiresOn: string }>) => ({
  type: 'DRUG_LICENCE',
  categoryIds: [C1],
  status: 'VERIFIED',
  validFrom: null,
  expiresOn: '2027-03-31',
  ...o,
});
const required = requirementsOf([
  { key: 'DRUG_LICENCE', kind: 'LICENCE', categoryIds: [C1, C2], mandatory: true, active: true },
  { key: 'COLD_CHAIN_CERT', kind: 'LICENCE', categoryIds: [C2], mandatory: true, active: true },
  { key: 'GST_CERT', kind: 'DOCUMENT', categoryIds: [], mandatory: true, active: true },
  { key: 'OLD', kind: 'LICENCE', categoryIds: [C1], mandatory: true, active: false },
]);

describe('licence coverage (D-79 decision 4)', () => {
  it('only categories that need a licence appear; documents and inactive types never count', () => {
    expect([...required.keys()].sort()).toEqual([C1, C2]);
    expect(required.get(C1)).toEqual(['DRUG_LICENCE']);
  });

  it('one valid licence covers; the farthest expiry wins; another lapsing changes nothing', () => {
    const cov = computeCoverage([lic({ expiresOn: '2026-12-01' }), lic({ expiresOn: '2027-06-30' }), lic({ expiresOn: '2027-01-31' })], required, today);
    expect(cov[C1]).toBe('2027-06-30');
  });

  it('every required type is needed; the earliest of the per-type expiries is the cover', () => {
    const cov = computeCoverage([lic({ categoryIds: [C2], expiresOn: '2027-06-30' })], required, today);
    expect(cov[C2]).toBeNull();
    const both = computeCoverage([lic({ categoryIds: [C2], expiresOn: '2027-06-30' }), lic({ type: 'COLD_CHAIN_CERT', categoryIds: [C2], expiresOn: '2027-02-28' })], required, today);
    expect(both[C2]).toBe('2027-02-28');
  });

  it('pending, rejected, not-yet-valid and expired licences do not cover', () => {
    for (const l of [lic({ status: 'PENDING_VERIFY' }), lic({ status: 'REJECTED' }), lic({ validFrom: '2027-01-01' }), lic({ expiresOn: '2026-12-14' })])
      expect(computeCoverage([l], required, today)[C1]).toBeNull();
    expect(computeCoverage([lic({ expiresOn: today })], required, today)[C1]).toBe(today);
  });

  it('coversCategory: unknown category = no licence needed; earliestCover is display only', () => {
    const cov = { [C1]: '2027-03-31', [C2]: null };
    expect(coversCategory(cov, 'other', today)).toBe(true);
    expect(coversCategory(cov, C1, today)).toBe(true);
    expect(coversCategory(cov, C2, today)).toBe(false);
    expect(coversCategory(cov, C1, '2027-04-01')).toBe(false);
    expect(earliestCover(cov)).toBe('2027-03-31');
    expect(earliestCover({})).toBeNull();
  });
});
