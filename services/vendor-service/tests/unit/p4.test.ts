import { describe, expect, it } from 'vitest';

import { addDays, contentHash, datesProblem, reminderDue, renewalDue, withIds } from '../../src/features/agreements/agreements.rules.js';
import { bandToRemind, licenceBand } from '../../src/features/profiles/profiles.rules.js';
import { actionsOf, gradeOf, measuresOf, monthLabel, monthWindow, previousMonth } from '../../src/features/scorecard/scorecard.rules.js';
import { accessMatrix } from '../../src/features/team/index.js';

describe('agreements rules (D-79 P4)', () => {
  const base = { agreementNo: 'VAG-2612-00001', vendorId: 'v', kind: 'CONSIGNMENT', title: 'T', termStart: '2026-12-01', termEnd: '2027-11-30', renewalDate: null };
  const { clauses, rates } = withIds([{ heading: 'Returns', text: 'Six months', risk: true }], [{ item: 'Storage', rate: '12.5', unit: 'pallet/day', effectiveFrom: '2026-12-01' }]);

  it('gives clauses and rates stable ids and 2-dp rupees', () => {
    expect(clauses[0]?.clauseId).toBe('c1');
    expect(rates[0]).toEqual({ rateId: 'r1', item: 'Storage', rate: '12.50', unit: 'pallet/day', effectiveFrom: '2026-12-01', effectiveTo: null, variantId: null });
  });
  it('binds acceptance to the exact content', () => {
    const a = contentHash({ ...base, clauses, rates });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(contentHash({ ...base, clauses, rates })).toBe(a);
    expect(contentHash({ ...base, clauses: [{ ...clauses[0]!, text: 'Five months' }], rates })).not.toBe(a);
  });
  it('flags renewal within 60 days of the renewal (or end) date, for ACTIVE only', () => {
    expect(renewalDue({ status: 'ACTIVE', termEnd: '2027-01-30', renewalDate: null }, '2026-12-15')).toBe(true);
    expect(renewalDue({ status: 'ACTIVE', termEnd: '2027-06-30', renewalDate: null }, '2026-12-15')).toBe(false);
    expect(renewalDue({ status: 'SENT', termEnd: '2027-01-30', renewalDate: null }, '2026-12-15')).toBe(false);
  });
  it('sends the 60-day then the 30-day reminder once each', () => {
    expect(reminderDue('2027-02-10', '2026-12-15', null)).toBe(60);
    expect(reminderDue('2027-02-10', '2026-12-15', 60)).toBeNull();
    expect(reminderDue('2027-01-10', '2026-12-15', 60)).toBe(30);
    expect(reminderDue('2027-01-10', '2026-12-15', null)).toBe(30);
    expect(reminderDue('2027-01-10', '2026-12-15', 30)).toBeNull();
  });
  it('checks dates and adds days', () => {
    expect(datesProblem('2026-12-01', '2026-11-01', [])).toMatch(/ends before/);
    expect(datesProblem('2026-12-01', '2027-11-30', [{ effectiveFrom: '2027-01-01', effectiveTo: '2026-12-01' }])).toMatch(/rate/);
    expect(datesProblem('2026-12-01', '2027-11-30', rates)).toBeNull();
    expect(addDays('2026-12-25', 14)).toBe('2027-01-08');
  });
});

describe('licence bands (D-79 #109)', () => {
  it('bands 90 / 60 / 30 / expired', () => {
    expect(licenceBand('2027-06-01', '2026-12-15').band).toBe('OK');
    expect(licenceBand('2027-03-01', '2026-12-15')).toEqual({ daysLeft: 76, band: 'D90' });
    expect(licenceBand('2027-02-01', '2026-12-15').band).toBe('D60');
    expect(licenceBand('2026-12-15', '2026-12-15')).toEqual({ daysLeft: 0, band: 'D30' });
    expect(licenceBand('2026-12-14', '2026-12-15')).toEqual({ daysLeft: -1, band: 'EXPIRED' });
  });
  it('reminds once per band, nearer bands only', () => {
    expect(bandToRemind('OK', null)).toBeNull();
    expect(bandToRemind('D90', null)).toBe('D90');
    expect(bandToRemind('D90', 'D90')).toBeNull();
    expect(bandToRemind('D30', 'D90')).toBe('D30');
    expect(bandToRemind('D60', 'D30')).toBeNull();
    expect(bandToRemind('EXPIRED', 'D30')).toBe('EXPIRED');
  });
});

describe('scorecard (D-79 #108)', () => {
  const w = { otifPct: 95, receiptVariancePct: 4, rejectionPct: 0.5, expiryQualityPct: 90, targets: { otifPct: 95, receiptVariancePct: 2, rejectionPct: 1, expiryQualityPct: 90 } };
  it('has 7 measures, empty ones null, and grades the rest', () => {
    const m = measuresOf(w, { coverage: { a: '2027-01-01', b: null }, invoices: { matched: 0, checked: 0 }, registry: { passed: 1, decided: 1 } });
    expect(m.map((x) => x.key)).toEqual(['otif', 'receiptVariance', 'rejection', 'shelfLife', 'licenceCoverage', 'invoiceMatch', 'registryPass']);
    expect(m.find((x) => x.key === 'licenceCoverage')?.value).toBe(50);
    expect(m.find((x) => x.key === 'invoiceMatch')?.value).toBeNull();
    // 100, 80, 100, 100, 50, (null), 100 → 88 → B
    expect(gradeOf(m)).toEqual({ score: 88, grade: 'B' });
    expect(actionsOf(m).map((a) => a.actionId)).toEqual(['licenceCoverage', 'receiptVariance']);
  });
  it('no data at all → no grade; a down warehouse leaves its 4 measures empty', () => {
    const m = measuresOf(null, { coverage: {}, invoices: { matched: 0, checked: 0 }, registry: { passed: 0, decided: 0 } });
    expect(m.every((x) => x.value === null)).toBe(true);
    expect(gradeOf(m)).toEqual({ score: null, grade: null });
  });
  it('months are IST', () => {
    const w2 = monthWindow('2026-12');
    expect(w2.fromDay).toBe('2026-12-01');
    expect(w2.toDay).toBe('2026-12-31');
    expect(w2.from.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(w2.to.toISOString()).toBe('2026-12-31T18:30:00.000Z');
    expect(previousMonth('2027-01-01')).toBe('2026-12');
    expect(monthLabel('2026-11')).toBe('Nov 2026');
  });
});

describe('role matrix (D-79 #116)', () => {
  it('derives FULL / READ / NONE from the seeded role permissions', () => {
    const m = accessMatrix([
      { key: 'vendor_admin', permissions: ['vendor_portal.view', 'vendor_portal.team_manage', 'vendor_finance.view', 'vendor_finance.manage'] },
      { key: 'vendor_viewer', permissions: ['vendor_portal.view', 'vendor_finance.view'] },
    ]);
    expect(m.access.admin.settlements).toBe('FULL');
    expect(m.access.admin.team).toBe('FULL');
    expect(m.access.viewer.settlements).toBe('READ');
    expect(m.access.viewer.team).toBe('NONE');
    expect(m.access.field.home).toBe('NONE');
    expect(m.modules.length).toBe(13);
  });
});
