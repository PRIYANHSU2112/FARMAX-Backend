import { describe, expect, it } from 'vitest';

import { fyLabel, fyStart, istDay } from '../../src/shared/clock.js';

describe('accounting days', () => {
  it('uses India days and the April–March year', () => {
    expect(istDay(new Date('2027-03-31T18:29:59Z'))).toBe('2027-03-31');
    expect(istDay(new Date('2027-03-31T18:30:00Z'))).toBe('2027-04-01');
    expect([fyStart('2027-03-31'), fyLabel('2027-03-31')]).toEqual(['2026-04-01', '2627']);
    expect([fyStart('2027-04-01'), fyLabel('2027-04-01')]).toEqual(['2027-04-01', '2728']);
    expect(fyLabel('2099-05-01')).toBe('9900');
  });
});
