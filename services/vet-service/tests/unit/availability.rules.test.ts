import { describe, expect, it } from 'vitest';

import {
  type Rule,
  type SlotContext,
  daySlots,
  istToUtc,
  isoWeekday,
  nextSlot,
  ruleProblems,
  slotDays,
  toHhmm,
  toMinute,
} from '../../src/features/availability/availability.rules.js';

const MON: Rule = {
  weekday: 1,
  startMinute: 480, // 08:00
  endMinute: 600, // 10:00
  slotMinutes: 30,
  modes: ['VOICE', 'CHAT'],
  validFrom: null,
  validTo: null,
};

/** Sunday 2026-11-29 20:00 IST. The next Monday is 2026-11-30. */
const NOW = new Date('2026-11-29T14:30:00.000Z');

const ctx = (over: Partial<SlotContext> = {}): SlotContext => ({
  rules: [MON],
  vetModes: ['VOICE', 'CHAT'],
  timeOff: [],
  holidays: new Set(),
  now: NOW,
  minLeadMinutes: 60,
  horizonDays: 14,
  ...over,
});

describe('time helpers (IST = UTC + 05:30, no DST)', () => {
  it('converts HH:MM ⇄ minutes and IST wall clock → UTC', () => {
    expect(toMinute('08:30')).toBe(510);
    expect(toMinute('24:00')).toBe(1440);
    expect(toHhmm(510)).toBe('08:30');
    expect(istToUtc('2026-11-30', 480).toISOString()).toBe('2026-11-30T02:30:00.000Z');
    expect(isoWeekday('2026-11-30')).toBe(1);
    expect(isoWeekday('2026-11-29')).toBe(7);
  });
});

describe('ruleProblems', () => {
  it('refuses windows that overlap on a weekday while their validity overlaps', () => {
    expect(ruleProblems([MON, { ...MON, startMinute: 570, endMinute: 660 }])).toHaveLength(1);
    // Same hours, but valid in different periods → fine.
    expect(
      ruleProblems([
        { ...MON, validTo: '2026-12-31' },
        { ...MON, validFrom: '2027-01-01' },
      ]),
    ).toEqual([]);
    // Different weekdays → fine.
    expect(ruleProblems([MON, { ...MON, weekday: 2 }])).toEqual([]);
  });

  it('refuses an end before the start and a slot longer than its window', () => {
    expect(ruleProblems([{ ...MON, endMinute: 400 }])[0]?.path).toBe('body.rules.0.end');
    expect(ruleProblems([{ ...MON, endMinute: 500 }])[0]?.path).toBe('body.rules.0.slotMinutes');
  });
});

describe('daySlots / slotDays / nextSlot', () => {
  it('cuts the window into IST slots on the rule weekday only', () => {
    const slots = daySlots(ctx(), '2026-11-30');
    expect(slots.map((s) => s.time)).toEqual(['08:00', '08:30', '09:00', '09:30']);
    expect(slots.every((s) => s.available)).toBe(true);
    expect(daySlots(ctx(), '2026-12-01')).toEqual([]);
  });

  it('marks slots that start too soon, fall in time off, or are beyond the window', () => {
    // 07:45 IST Monday: 08:00 and 08:30 start within the 60-minute lead.
    const early = ctx({ now: new Date('2026-11-30T02:15:00.000Z') });
    expect(daySlots(early, '2026-11-30').map((s) => s.available)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    const off = ctx({
      timeOff: [
        {
          startsAt: new Date('2026-11-30T03:00:00.000Z'),
          endsAt: new Date('2026-11-30T03:30:00.000Z'),
        },
      ],
    });
    expect(daySlots(off, '2026-11-30').map((s) => s.available)).toEqual([true, false, true, true]);
    const short = ctx({ horizonDays: 1 });
    expect(daySlots(short, '2026-11-30').some((s) => s.available)).toBe(false);
  });

  it('skips holidays and modes the vet or the rule does not offer', () => {
    expect(daySlots(ctx({ holidays: new Set(['2026-11-30']) }), '2026-11-30')).toEqual([]);
    expect(daySlots(ctx({ mode: 'VIDEO' }), '2026-11-30')).toEqual([]);
    expect(daySlots(ctx({ vetModes: ['CHAT'] }), '2026-11-30')[0]?.modes).toEqual(['CHAT']);
  });

  it('builds the date strip and finds the next bookable slot', () => {
    const strip = slotDays(ctx(), '2026-11-30', 7);
    expect(strip.map((d) => d.weekday)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    expect(nextSlot(ctx())?.start).toBe('2026-11-30T02:30:00.000Z');
    expect(nextSlot(ctx({ rules: [] }))).toBeNull();
  });
});
