import { describe, expect, it } from 'vitest';

import { moneyOf, refundParts } from '../../src/features/bookings/bookings.pricing.js';
import { loadByDay } from '../../src/features/seats/seats.service.js';

const r = (rupees: number) => BigInt(rupees) * 100n;
const ZERO = { taxablePaise: 0n, cgstPaise: 0n, sgstPaise: 0n, igstPaise: 0n };
/** The guide's ten days: ₹15,568 + CGST ₹1,401 + SGST ₹1,401 = ₹18,370. */
const billed = { taxablePaise: r(15_568), cgstPaise: r(1_401), sgstPaise: r(1_401), igstPaise: 0n };
const base = {
  billed,
  credited: ZERO,
  bonusUsedPaise: 0n,
  bonusRefundedPaise: 0n,
  withBonus: false,
};
const add = (a: typeof ZERO, b: typeof ZERO) => ({
  taxablePaise: a.taxablePaise + b.taxablePaise,
  cgstPaise: a.cgstPaise + b.cgstPaise,
  sgstPaise: a.sgstPaise + b.sgstPaise,
  igstPaise: a.igstPaise + b.igstPaise,
});

describe('money of a booking', () => {
  it('bonus is a whole-rupee pre-GST discount, capped by what is left after the launch discount', () => {
    const days = [
      { farePaise: r(1_000), discountPaise: r(100) },
      { farePaise: r(1_000), discountPaise: 0n },
    ];
    const m = moneyOf(days, 50_050n, '37', '37');
    expect(m.bonusUsedPaise).toBe(r(500));
    expect(m.taxablePaise).toBe(r(1_400));
    expect([m.cgstPaise, m.sgstPaise, m.igstPaise, m.totalPaise]).toEqual([
      r(126),
      r(126),
      0n,
      r(1_652),
    ]);
    expect(moneyOf(days, r(5_000), '36', '37')).toMatchObject({
      bonusUsedPaise: r(1_900),
      taxablePaise: 0n,
      totalPaise: 0n,
    });
  });
});

describe('the one refund calculator', () => {
  it('cancel ≥ 7 days: 90 % of every part, whole rupees, half up (₹16,533 of ₹18,370)', () => {
    const p = refundParts({ ...base, share: { num: 9n, den: 10n } });
    expect([p.taxablePaise, p.cgstPaise, p.sgstPaise, p.totalPaise]).toEqual([
      r(14_011),
      r(1_261),
      r(1_261),
      r(16_533),
    ]);
  });

  it('cancel 2–6 days: 50 % (each tax part rounds half up on its own)', () => {
    const p = refundParts({ ...base, share: { num: 1n, den: 2n } });
    expect([p.taxablePaise, p.cgstPaise, p.sgstPaise, p.totalPaise]).toEqual([
      r(7_784),
      r(701),
      r(701),
      r(9_186),
    ]);
  });

  it('cumulative: a later refund is capped by what is left, and REST takes exactly the remainder', () => {
    const first = refundParts({ ...base, share: { num: 9n, den: 10n } });
    const again = refundParts({ ...base, credited: first, share: { num: 9n, den: 10n } });
    expect(again.totalPaise).toBe(r(1_837));
    const rest = refundParts({ ...base, credited: first, share: 'REST' });
    expect(rest).toEqual(again);
    expect(add(first, rest)).toEqual(billed);
    expect(refundParts({ ...base, credited: billed, share: 'REST' }).totalPaise).toBe(0n);
  });

  it('manual credit: GST in the invoice proportion, the taxable part absorbs rounding (exact ₹1,180)', () => {
    const p = refundParts({
      ...base,
      share: { num: r(1_180), den: r(18_370) },
      exactTotalPaise: r(1_180),
    });
    expect([p.taxablePaise, p.cgstPaise, p.sgstPaise, p.totalPaise]).toEqual([
      r(1_000),
      r(90),
      r(90),
      r(1_180),
    ]);
  });

  it('bonus goes back to the bonus bucket only where the row returns it, never beyond what was used', () => {
    const withBonus = { ...base, bonusUsedPaise: r(1_000), withBonus: true };
    expect(refundParts({ ...withBonus, share: { num: 9n, den: 10n } }).bonusPaise).toBe(r(900));
    expect(
      refundParts({ ...withBonus, bonusRefundedPaise: r(900), share: 'REST' }).bonusPaise,
    ).toBe(r(100));
    expect(refundParts({ ...base, bonusUsedPaise: r(1_000), share: 'REST' }).bonusPaise).toBe(0n);
  });
});

describe('seat load per day', () => {
  const rows = [
    { mandalKey: 'WGD:A', day: '2027-01-10', capacity: 5, held: 2, sold: 1 },
    { mandalKey: 'WGD:A', day: '2027-01-11', capacity: 5, held: 0, sold: 5 },
    { mandalKey: 'WGD:B', day: '2027-01-11', capacity: 5, held: 1, sold: 0 },
  ];

  it('adds every audience mandal; a day is full when any mandal is', () => {
    const load = loadByDay(rows, ['WGD:A', 'WGD:B'], ['2027-01-10', '2027-01-11'], 5);
    expect(load.get('2027-01-10')).toEqual({ day: '2027-01-10', taken: 3, total: 10, full: false });
    expect(load.get('2027-01-11')).toEqual({ day: '2027-01-11', taken: 6, total: 10, full: true });
  });

  it('a lowered capacity never hides seats already taken; no card = the stored capacity', () => {
    expect(loadByDay(rows, ['WGD:A'], ['2027-01-11'], 2).get('2027-01-11')).toMatchObject({
      taken: 5,
      total: 5,
      full: true,
    });
    expect(loadByDay(rows, ['WGD:C'], ['2027-01-10'], null).get('2027-01-10')).toMatchObject({
      taken: 0,
      total: 0,
      full: true,
    });
  });
});
