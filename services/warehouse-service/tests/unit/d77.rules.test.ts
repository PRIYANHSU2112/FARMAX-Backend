import { describe, expect, it } from 'vitest';

import {
  DEFAULT_WEEK,
  type WorkCalendar,
  addWorkingMinutes,
} from '../../src/features/calendar/calendar.rules.js';
import { localDate, localMidnight } from '../../src/middleware/time.js';
import {
  deliveredShares,
  discountShares,
} from '../../src/features/consignment/consignment.titles.js';
import { valueOne } from '../../src/features/valuation/valuation.service.js';
import {
  borneBy,
  daysTo,
  ladderTier,
  spread,
} from '../../src/features/quarantine/quarantine.rules.js';
import {
  docKindFor,
  ewayRequired,
  isEwayNo,
  istDay,
  lineTax,
  openQty,
  suggestQty,
} from '../../src/features/transfers/transfers.rules.js';

const TZ = 'Asia/Kolkata';
const cal = (
  days: [string, WorkCalendar['days'] extends ReadonlyMap<string, infer W> ? W : never][] = [],
): WorkCalendar => ({
  timeZone: TZ,
  week: DEFAULT_WEEK,
  days: new Map(days),
});
const due = (startIst: string, mins: number, c = cal()) => {
  const start = new Date(`${startIst}+05:30`);
  return addWorkingMinutes(start, mins, c, localDate(start, TZ), (ymd) =>
    localMidnight(ymd, TZ),
  ).toISOString();
};
const ist = (s: string) => new Date(`${s}+05:30`).toISOString();

describe('D-77 SLA working minutes (Mon–Sat 09:30–18:30 IST)', () => {
  it('Saturday 18:00 + 2 h → Monday 11:00 (30 min Sat, 90 min Mon)', () => {
    // 2026-12-12 is a Saturday.
    expect(due('2026-12-12T18:00:00', 120)).toBe(ist('2026-12-14T11:00:00'));
  });
  it('a Monday holiday moves it to Tuesday 11:00', () => {
    expect(due('2026-12-12T18:00:00', 120, cal([['2026-12-14', null]]))).toBe(
      ist('2026-12-15T11:00:00'),
    );
  });
  it('raised before opening starts the clock at opening', () => {
    expect(due('2026-12-14T07:00:00', 60)).toBe(ist('2026-12-14T10:30:00'));
  });
  it('fits inside the same day', () => {
    expect(due('2026-12-14T10:00:00', 120)).toBe(ist('2026-12-14T12:00:00'));
  });
  it('a limited-hours day counts only its window', () => {
    expect(
      due(
        '2026-12-14T17:00:00',
        180,
        cal([['2026-12-15', { opensAt: '10:00', closesAt: '11:00' }]]),
      ),
    ).toBe(ist('2026-12-16T10:00:00'));
  });
});

describe('D-77 W12 transfer rules', () => {
  it('same GSTIN → challan, different → stock-transfer invoice, missing → none', () => {
    expect(docKindFor('37AAAAA0000A1Z5', '37AAAAA0000A1Z5')).toEqual({
      kind: 'DC',
      treatment: 'SAME_GSTIN',
    });
    expect(docKindFor('37AAAAA0000A1Z5', '29AAAAA0000A1Z5')).toEqual({
      kind: 'STI',
      treatment: 'INTER_GSTIN',
    });
    expect(docKindFor(null, '29AAAAA0000A1Z5')).toBeNull();
  });
  it('e-way above the threshold only; 12 or 14-digit number; tax on STI only', () => {
    expect(ewayRequired(5_000_000, 5_000_000)).toBe(false);
    expect(ewayRequired(5_000_001, 5_000_000)).toBe(true);
    expect(isEwayNo('123456789012')).toBe(true);
    expect(isEwayNo('12345678901234')).toBe(true);
    for (const bad of ['12345678901', '1234567890123', '123456789012345', '12345678901a'])
      expect(isEwayNo(bad)).toBe(false);
    expect(lineTax(10_000, 18, 'STI')).toBe(1_800);
    expect(lineTax(10_000, 18, 'DC')).toBe(0);
    expect(lineTax(333, 5, 'STI')).toBe(17);
  });
  it('suggestion: top up to target, never below the source minimum, none above the reorder point', () => {
    const lane = {
      sourceMinQty: 50,
      destReorderPoint: 20,
      destTargetQty: 60,
      ruleType: 'REORDER_POINT' as const,
      coverDays: 14,
    };
    expect(
      suggestQty(lane, { destAvailable: 10, inbound: 5, sourceAvailable: 200, issued30: 0 }),
    ).toEqual({ targetQty: 60, qty: 45 });
    expect(
      suggestQty(lane, { destAvailable: 10, inbound: 0, sourceAvailable: 70, issued30: 0 }).qty,
    ).toBe(20);
    expect(
      suggestQty(lane, { destAvailable: 21, inbound: 0, sourceAvailable: 500, issued30: 0 }).qty,
    ).toBe(0);
    expect(
      suggestQty(lane, { destAvailable: 0, inbound: 0, sourceAvailable: 40, issued30: 0 }).qty,
    ).toBe(0);
    // Demand: 30-day issues 150 → 5 / day × 14 = 70 > target 60.
    expect(
      suggestQty(
        { ...lane, ruleType: 'DEMAND' },
        { destAvailable: 0, inbound: 0, sourceAvailable: 500, issued30: 150 },
      ),
    ).toEqual({ targetQty: 70, qty: 70 });
  });
  it('IST day and open quantity', () => {
    expect(istDay(new Date('2026-12-10T19:00:00Z'))).toBe('2026-12-11');
    expect(openQty({ qty: 30, receivedQty: 20, claimedQty: 4 })).toBe(6);
  });
});

describe('D-77 W14 quarantine rules', () => {
  it('who pays a write-off: vendor risk only on vendor-owned stock (Decision 10)', () => {
    expect(borneBy('EXPIRY', 'SOR')).toBe('VENDOR');
    expect(borneBy('AGEING', 'JIT')).toBe('VENDOR');
    expect(borneBy('VENDOR_CAUSED', 'SOR')).toBe('VENDOR');
    expect(borneBy('DAMAGE', 'SOR')).toBe('FARMX');
    expect(borneBy('LOSS', 'JIT')).toBe('FARMX');
    expect(borneBy('EXPIRY', 'FARMX')).toBe('FARMX');
  });

  it('near-expiry ladder: non-overlapping tiers', () => {
    expect(ladderTier(-1).tier).toBe('EXPIRED');
    expect(ladderTier(0).tier).toBe('RETURN_OR_LIQUIDATE');
    expect(ladderTier(30).tier).toBe('RETURN_OR_LIQUIDATE');
    expect(ladderTier(31).tier).toBe('MARKDOWN');
    expect(ladderTier(60).tier).toBe('MARKDOWN');
    expect(ladderTier(61).tier).toBe('WATCH');
    const today = new Date('2026-12-11T00:00:00Z');
    expect(daysTo(new Date('2027-01-10T00:00:00Z'), today)).toBe(30);
    expect(daysTo(null, today)).toBeNull();
  });

  it('spread fills positions in order and refuses a short total', () => {
    const rows = [
      { id: 'a', have: 5 },
      { id: 'b', have: 3 },
    ];
    expect(spread(rows, 7).map((p) => [p.row.id, p.qty])).toEqual([
      ['a', 5],
      ['b', 2],
    ]);
    expect(spread(rows, 9)).toEqual([]);
  });
});

describe('D-77 W21.09 valueOne (WAC periodic + FIFO, paise)', () => {
  const start = new Date('2026-12-01T00:00:00+05:30');
  const nov = { at: new Date('2026-11-05T10:00:00Z'), qty: 10, valuePaise: 1000n };
  const dec = { at: new Date('2026-12-03T10:00:00Z'), qty: 10, valuePaise: 2000n };

  it('first run: WAC over every costed receipt; FIFO keeps the newest layers', () => {
    expect(valueOne(15, [nov, dec], start, null, 999n)).toEqual({
      qty: 15,
      inQty: 10,
      inValuePaise: 2000n,
      wacUnitPaise: 150n,
      wacValuePaise: 2250n,
      fifoValuePaise: 2500n,
      basisMissingQty: 0,
      costBasis: 'WAC',
    });
  });

  it('later run: previous WAC × previous qty rolls into the month receipts', () => {
    const r = valueOne(
      20,
      [nov, { ...dec, valuePaise: 3000n }],
      start,
      { qty: 10, wacUnitPaise: 100n },
      null,
    );
    expect(r).toMatchObject({
      wacUnitPaise: 200n,
      wacValuePaise: 4000n,
      fifoValuePaise: 4000n,
      costBasis: 'WAC',
    });
  });

  it('no receipt: last PO price; nothing at all: NOT costed', () => {
    expect(valueOne(4, [], start, null, 250n)).toMatchObject({
      wacUnitPaise: 250n,
      wacValuePaise: 1000n,
      fifoValuePaise: 1000n,
      costBasis: 'PO_PRICE',
      basisMissingQty: 0,
    });
    expect(valueOne(4, [], start, null, null)).toMatchObject({
      wacUnitPaise: null,
      wacValuePaise: null,
      fifoValuePaise: null,
      costBasis: 'NONE',
      basisMissingQty: 4,
    });
  });
});

describe('D-84 offers per allocation', () => {
  it('gives the units of a lot their share of the line, half a paisa up', () => {
    const line = { lineQty: 3, vendorDiscountPaise: 1000n, farmxDiscountPaise: 5n };
    expect([1, 2, 3].map((q) => discountShares(line, q))).toEqual([
      { vendorDiscountPaise: 333n, farmxDiscountPaise: 2n },
      { vendorDiscountPaise: 667n, farmxDiscountPaise: 3n },
      { vendorDiscountPaise: 1000n, farmxDiscountPaise: 5n },
    ]);
  });
});

describe('D-84 delivered units per allocation', () => {
  const row = (allocationId: string, lineNo: number, pickedQty: number, deliveredQty: number) => ({
    allocationId,
    lineNo,
    pickedQty,
    deliveredQty,
  });
  it("hands a line's delivered units to its lots in order, never more than were delivered", () => {
    const shares = deliveredShares([
      row('a', 1, 4, 6),
      row('b', 1, 4, 6),
      row('c', 2, 5, 0),
      row('d', 3, 2, 9),
    ]);
    expect([...shares]).toEqual([
      ['a', 4],
      ['b', 2],
      ['c', 0],
      ['d', 2],
    ]);
  });
});
