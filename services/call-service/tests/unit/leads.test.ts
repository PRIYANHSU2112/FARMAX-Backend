import { describe, expect, it } from 'vitest';

import { textPdf } from '../../src/adapters/pdf.js';
import {
  type ExpertDay,
  afterDisposition,
  atIst,
  csvCell,
  decodeLeadCursor,
  encodeLeadCursor,
  expertSlots,
  farmBand,
  istDateOf,
  istDayStart,
  istMinute,
  istWeekday,
  leadScore,
  leadStatusOf,
  plusDays,
  poolSlots,
  waLink,
} from '../../src/features/bookings/bookings.rules.js';

// 2026-12-14 is a Monday.
const MON = '2026-12-14';

const expert = (over: Partial<ExpertDay> = {}): ExpertDay => ({
  id: 'e1',
  channels: ['PHONE', 'VIDEO'],
  maxPerDay: 8,
  rules: [{ weekday: 1, startMinute: 540, endMinute: 660, channels: [], validFrom: null, validTo: null }],
  breaks: [],
  timeOffs: [],
  busy: [],
  bookedThatDay: 0,
  ...over,
});
const query = { date: MON, channel: 'PHONE', slotMinutes: 30, buffer: { before: 0, after: 10 }, notBefore: new Date(0), holiday: false };

describe('IST calendar helpers', () => {
  it('maps IST midnight and minutes both ways', () => {
    expect(istDayStart(MON).toISOString()).toBe('2026-12-13T18:30:00.000Z');
    expect(istDateOf(new Date('2026-12-13T18:30:00.000Z'))).toBe(MON);
    expect(istDateOf(new Date('2026-12-13T18:29:59.000Z'))).toBe('2026-12-13');
    expect(istWeekday(MON)).toBe(1);
    expect(istMinute(atIst(MON, 615))).toBe(615);
    expect(plusDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('expertSlots / poolSlots', () => {
  it('cuts the rule into slots and skips busy ranges with their buffer', () => {
    expect(expertSlots(expert(), query).map((s) => istMinute(s.startAt))).toEqual([540, 570, 600, 630]);
    // 09:30–10:00 booked; the 10-minute after-buffer of the 09:00 slot reaches into it.
    const busy = [{ start: atIst(MON, 570), end: atIst(MON, 600) }];
    expect(expertSlots(expert({ busy }), query).map((s) => istMinute(s.startAt))).toEqual([600, 630]);
  });

  it('is empty on a holiday, at the daily cap, for a channel not offered or another weekday', () => {
    expect(expertSlots(expert(), { ...query, holiday: true })).toEqual([]);
    expect(expertSlots(expert({ bookedThatDay: 8 }), query)).toEqual([]);
    expect(expertSlots(expert(), { ...query, channel: 'FARM_VISIT' })).toEqual([]);
    expect(expertSlots(expert(), { ...query, date: plusDays(MON, 1) })).toEqual([]);
  });

  it('respects breaks, time-off and minimum notice', () => {
    expect(expertSlots(expert({ breaks: [{ weekday: null, startMinute: 600, endMinute: 630 }] }), query).map((s) => istMinute(s.startAt))).toEqual([540, 570, 630]);
    expect(expertSlots(expert({ timeOffs: [{ startAt: atIst(MON, 0), endAt: atIst(MON, 600) }] }), query).map((s) => istMinute(s.startAt))).toEqual([600, 630]);
    expect(expertSlots(expert(), { ...query, notBefore: atIst(MON, 590) }).map((s) => istMinute(s.startAt))).toEqual([600, 630]);
  });

  it('pools experts: a slot lists every expert free then', () => {
    const grid = poolSlots([expert(), expert({ id: 'e2', rules: [{ weekday: 1, startMinute: 600, endMinute: 690, channels: ['PHONE'], validFrom: null, validTo: null }] })], query);
    expect(grid.map((s) => [istMinute(s.startAt), s.expertIds])).toEqual([
      [540, ['e1']],
      [570, ['e1']],
      [600, ['e1', 'e2']],
      [630, ['e1', 'e2']],
      [660, ['e2']],
    ]);
  });
});

describe('leadScore', () => {
  const cfg = { sqlMin: 70, mqlMin: 40, valueBands: [[10_000, 40], [50_000, 50], [1_000, 20]] as [number, number][], routingConsentPoints: 10, intentPoints: 5, maxIntentPoints: 20 };

  it('adds value band, timeframe, capped intents and consent', () => {
    const r = leadScore({ valueRupees: 60_000, timeframeWeight: 20, intentWeights: [10, 10, 10], routingConsent: true }, cfg);
    expect(r.parts.map((p) => p.points)).toEqual([50, 20, 20, 10]);
    expect(r).toMatchObject({ score: 100, tier: 'SQL' });
  });

  it('unknown value scores 0 for value; no routing consent is always ENQUIRY', () => {
    const r = leadScore({ valueRupees: null, timeframeWeight: 30, intentWeights: [0, 0], routingConsent: false }, cfg);
    expect(r.parts[0]).toEqual({ label: 'Order value (not known yet)', points: 0 });
    expect(r).toMatchObject({ score: 40, tier: 'ENQUIRY' });
    expect(leadScore({ valueRupees: 12_000, timeframeWeight: 0, intentWeights: [], routingConsent: true }, cfg)).toMatchObject({ score: 50, tier: 'MQL' });
  });
});

describe('lead status and dispositions', () => {
  const b = (status: string, extra: object = {}) => ({ status, disposition: null, slaBreachedAt: null, disputeAcceptedAt: null, ...extra });

  it('derives one portal status', () => {
    expect(leadStatusOf(b('CONFIRMED'))).toBe('NEW');
    expect(leadStatusOf(b('CONFIRMED', { slaBreachedAt: new Date() }))).toBe('ESCALATED');
    expect(leadStatusOf(b('IN_PROGRESS'))).toBe('ACKNOWLEDGED');
    expect(leadStatusOf(b('COMPLETED'))).toBe('CALL_DONE');
    expect(leadStatusOf(b('COMPLETED', { disposition: 'CONVERTED' }))).toBe('CONVERTED');
    expect(leadStatusOf(b('COMPLETED', { disposition: 'CONVERTED', disputeAcceptedAt: new Date() }))).toBe('CLOSED');
    expect(leadStatusOf(b('NO_SHOW'))).toBe('CLOSED');
  });

  it('NOT_REACHABLE keeps the lead open until the attempts run out', () => {
    expect(afterDisposition('NOT_REACHABLE', 1, 3)).toBe('ACKNOWLEDGED');
    expect(afterDisposition('NOT_REACHABLE', 3, 3)).toBe('NO_SHOW');
    expect(afterDisposition('PRICE_OBJECTION', 1, 3)).toBe('COMPLETED');
  });
});

describe('vendor-facing formatting', () => {
  it('shows a size band, never the flock size', () => {
    expect(farmBand(null)).toBe('Not stated');
    expect(farmBand(4_999)).toBe('Under 5,000 birds');
    expect(farmBand(20_000)).toBe('20,000 – 50,000 birds');
    expect(farmBand(80_000)).toBe('50,000+ birds');
  });

  it('builds a wa.me link with the India prefix for 10 digits', () => {
    expect(waLink('98765 43210', 'Hi & bye')).toBe('https://wa.me/919876543210?text=Hi%20%26%20bye');
    expect(waLink('+91 98765 43210', 'x')).toBe('https://wa.me/919876543210?text=x');
  });

  it('neutralises spreadsheet formulas and quotes CSV cells', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(42)).toBe('42');
  });

  it('round-trips the lead cursor and rejects junk', () => {
    const c = { s: 78, t: '2026-12-14T04:30:00.000Z', i: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d6a01' };
    expect(decodeLeadCursor(encodeLeadCursor(c))).toEqual(c);
    expect(decodeLeadCursor('not-base64-json')).toBeNull();
    expect(decodeLeadCursor(Buffer.from(JSON.stringify({ s: '1', t: 'x', i: 'y' })).toString('base64url'))).toBeNull();
    expect(decodeLeadCursor(undefined)).toBeNull();
  });
});

describe('textPdf', () => {
  it('writes a valid single-file PDF with one page per 46 lines and escaped text', () => {
    const pdf = textPdf('Leads (₹)', Array.from({ length: 50 }, (_, i) => `row ${String(i)} (a\\b)`)).toString('latin1');
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pdf).toContain('/Count 2');
    expect(pdf).toContain('(Leads \\(Rs \\)) Tj');
    expect(pdf).toContain('(row 0 \\(a\\\\b\\)) \'');
    const xref = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
    expect(pdf.slice(xref, xref + 4)).toBe('xref');
  });

  it('still has one page when there are no rows', () => {
    expect(textPdf('Empty', []).toString('latin1')).toContain('/Count 1');
  });
});
