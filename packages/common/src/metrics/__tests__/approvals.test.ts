import { describe, expect, it } from 'vitest';

import { approvalsCalendar, businessMinutesBetween } from '../../time/index.js';
import { approvalSla } from '../index.js';

const at = (s: string) => new Date(`${s}:00+05:30`);
const row = (entered: string, decided: string | null) => ({
  enteredAt: at(entered),
  decidedAt: decided === null ? null : at(decided),
});

describe('approvals clock (D-76 #74)', () => {
  const cal = approvalsCalendar('2026-12-08');

  it('Monday–Saturday 09:30–18:30 India time; Sunday and holidays add nothing', () => {
    expect(businessMinutesBetween(at('2026-12-12T18:00'), at('2026-12-14T18:00'), cal)).toBe(540);
    expect(businessMinutesBetween(at('2026-12-08T10:00'), at('2026-12-09T18:00'), cal)).toBe(510);
    expect(approvalsCalendar('').holidays.size).toBe(0);
    expect([...approvalsCalendar(' 2026-12-25 ,2027-01-26').holidays]).toEqual([
      '2026-12-25',
      '2027-01-26',
    ]);
  });

  it('judges items by the day they entered; open ones count now, whenever they entered', () => {
    const rows = [
      row('2026-12-07T10:00', '2026-12-08T09:59'), // Mon → Tue: 539 min, in SLA
      row('2026-12-07T10:00', '2026-12-09T10:01'), // 510 + 0 (holiday) + 31: late
      row('2026-12-12T18:00', '2026-12-14T18:00'), // Sat 30 + Sun 0 + Mon 510 = 540: in SLA
      row('2026-12-09T10:00', null), // open 660 min at now: late, overdue
      row('2026-12-10T11:00', null), // open 60 min: not judged yet
      row('2026-12-01T10:00', null), // entered before the dates: open and overdue only
      row('2026-12-08T10:00', '2026-12-09T18:00'), // holiday entry: 510, in SLA
    ];
    const r = approvalSla(
      { from: '2026-12-07', to: '2026-12-13' },
      rows,
      540,
      cal,
      at('2026-12-10T12:00'),
    );
    expect(r).toMatchObject({
      entered: 6,
      inSla: 3,
      missed: 2,
      inSlaPct: 60,
      open: 3,
      overdue: 2,
      oldestOpenAt: at('2026-12-01T10:00').toISOString(),
      slaMinutes: 540,
    });
  });

  it('nothing judged → null percent', () => {
    const r = approvalSla({ from: '2026-12-07', to: '2026-12-07' }, [], 540, cal);
    expect(r).toMatchObject({ entered: 0, inSlaPct: null, open: 0, oldestOpenAt: null });
  });

  it('a stored due time overrides the SLA length', () => {
    const now = at('2026-12-07 12:00');
    const r = approvalSla(
      { from: '2026-12-07', to: '2026-12-07' },
      [
        { ...row('2026-12-07 10:00', '2026-12-07 11:00'), dueAt: at('2026-12-07 10:30') },
        { ...row('2026-12-07 10:00', null), dueAt: at('2026-12-07 11:30') },
        { ...row('2026-12-07 10:00', null), dueAt: null },
      ],
      540,
      cal,
      now,
    );
    expect(r).toMatchObject({ entered: 3, inSla: 0, missed: 2, open: 2, overdue: 1 });
  });
});
