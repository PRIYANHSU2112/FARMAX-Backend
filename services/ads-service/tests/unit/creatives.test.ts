import { describe, expect, it } from 'vitest';

import {
  type BusinessCalendar,
  addBusinessMinutes,
  businessMinutesBetween,
  calendarOf,
} from '../../src/adapters/business-time.js';
import {
  type Layers,
  type ReviewTerm,
  findTerms,
  precheck,
  textDensity,
} from '../../src/features/creatives/creatives.rules.js';

const terms: ReviewTerm[] = [
  { kind: 'BANNED_WORD', term: '100% safe', suggestion: null },
  { kind: 'PROHIBITED_CLAIM', term: 'stops', suggestion: 'aids protection against' },
  { kind: 'DISEASE_TERM', term: 'ibd', suggestion: null },
];
const layers = (headline: string, extra: Partial<Layers> = {}): Layers => ({
  headline,
  cta: 'VIEW_PRODUCT',
  textBoxes: [{ x: 0.05, y: 0.1, w: 0.4, h: 0.2 }],
  ...extra,
});
const banner = { url: 'u', key: 'k', width: 2400, height: 600, bytes: 300_000, sha256: 's' };
const byCheck = (r: ReturnType<typeof precheck>) =>
  Object.fromEntries(r.results.map((c) => [c.check, c]));

describe('the eight prechecks (guide rule 13)', () => {
  it('a clean creative passes all eight; no size yet still passes (P3 product card only)', () => {
    const ok = precheck({
      format: 'IMAGE',
      layers: layers('Aids protection for broilers'),
      renditions: { P2_CATEGORY_BANNER: banner },
      terms,
      product: { rx: false },
    });
    expect(ok.passed).toBe(true);
    expect(ok.results.map((r) => r.check)).toEqual([
      'RESOLUTION',
      'FILE_SIZE_LENGTH',
      'TEXT_DENSITY',
      'BANNED_WORDS',
      'PRICE_CONSISTENCY',
      'RX_FLAG',
      'LINKED_OFFER_EXPIRY',
      'PROHIBITED_CLAIMS',
    ]);
    expect(
      precheck({
        ...ok,
        format: 'IMAGE',
        layers: layers('Hi there'),
        renditions: {},
        terms,
        product: null,
      }).passed,
    ).toBe(true);
  });

  it('each failure names its code and the fix', () => {
    const r = byCheck(
      precheck({
        format: 'IMAGE',
        layers: layers('Stops IBD, 100% safe, only ₹120', {
          cta: 'SEE_OFFER',
          textBoxes: [{ x: 0, y: 0, w: 0.5, h: 0.5 }],
        }),
        renditions: {
          P1_HOME_HERO: { ...banner, width: 1200, height: 600, bytes: 600_000 },
          P3_SPONSORED_PRODUCT: banner,
        },
        terms,
        product: null,
      }),
    );
    expect(r.RESOLUTION).toMatchObject({ passed: false, code: 'CV-01' });
    expect(r.RESOLUTION?.fix).toContain('P1_HOME_HERO needs 2400×1200');
    expect(r.RESOLUTION?.fix).toContain('P3_SPONSORED_PRODUCT uses the product card');
    expect(r.FILE_SIZE_LENGTH).toMatchObject({ passed: false, code: 'CV-02' });
    expect(r.TEXT_DENSITY).toMatchObject({
      passed: false,
      code: 'CV-03',
      detail: '25% (limit 20%)',
    });
    expect(r.BANNED_WORDS).toMatchObject({ passed: false, code: 'CV-04' });
    expect(r.PRICE_CONSISTENCY).toMatchObject({ passed: false, code: 'CV-05' });
    expect(r.LINKED_OFFER_EXPIRY).toMatchObject({ passed: false, code: 'CV-11' });
    expect(r.PROHIBITED_CLAIMS).toMatchObject({
      passed: false,
      code: 'CV-06',
      fix: '"stops" → "aids protection against"',
    });
    // The Rx flag never fails: it adds the Clinical Lead step.
    expect(r.RX_FLAG).toMatchObject({ passed: true });
  });

  it('Rx product or a disease term adds the Clinical Lead; word boundaries only', () => {
    const base = { format: 'IMAGE' as const, renditions: {}, terms };
    expect(
      precheck({ ...base, layers: layers('Aids protection against IBD'), product: null })
        .needsClinical,
    ).toBe(true);
    expect(
      precheck({ ...base, layers: layers('Vitamin pack'), product: { rx: true } }).needsClinical,
    ).toBe(true);
    expect(
      precheck({ ...base, layers: layers('Ibdx tonic, nonstops'), product: null }).needsClinical,
    ).toBe(false);
    expect(findTerms('NONSTOP stops', terms, 'PROHIBITED_CLAIM')).toHaveLength(1);
    expect(findTerms('it is 100% safe.', terms, 'BANNED_WORD')).toHaveLength(1);
  });

  it('motion: ≤ 2 MB, ≤ 10 s, a poster, same shape at half size or more', () => {
    const clip = {
      ...banner,
      width: 1920,
      height: 960,
      bytes: 1_400_000,
      durationSeconds: 8,
      poster: { url: 'p', width: 1920, height: 960, bytes: 90_000 },
    };
    const run = (r: object) =>
      byCheck(
        precheck({ format: 'VIDEO', layers: layers('Hello'), renditions: r, terms, product: null }),
      );
    expect(run({ P1_HOME_HERO: clip }).FILE_SIZE_LENGTH?.passed).toBe(true);
    expect(run({ P1_HOME_HERO: clip }).RESOLUTION?.passed).toBe(true);
    expect(run({ P1_HOME_HERO: { ...clip, durationSeconds: 12 } }).FILE_SIZE_LENGTH?.passed).toBe(
      false,
    );
    expect(run({ P1_HOME_HERO: { ...clip, poster: undefined } }).FILE_SIZE_LENGTH?.passed).toBe(
      false,
    );
    expect(run({ P6_CLEARANCE: clip }).RESOLUTION?.fix).toBe('P6_CLEARANCE takes images only');
  });

  it('text density adds the boxes, clipped to the canvas', () => {
    expect(textDensity([{ x: 0.9, y: 0.9, w: 0.5, h: 0.5 }])).toBeCloseTo(0.01);
    expect(textDensity([])).toBe(0);
  });
});

describe('review SLA in working time (Mon–Sat 09:30–18:30 IST, holidays off)', () => {
  const cal: BusinessCalendar = calendarOf({
    workingHours: {
      timezone: 'Asia/Kolkata',
      weekdays: [1, 2, 3, 4, 5, 6],
      start: '09:30',
      end: '18:30',
    },
    holidays: ['2026-12-25'],
  });
  const ist = (s: string) => new Date(`${s}+05:30`);

  it('gate 1 = 4 working hours, rolling past closing time', () => {
    expect(addBusinessMinutes(ist('2026-12-21T10:00:00'), 240, cal)).toEqual(
      ist('2026-12-21T14:00:00'),
    );
    expect(addBusinessMinutes(ist('2026-12-21T17:30:00'), 240, cal)).toEqual(
      ist('2026-12-22T12:30:00'),
    );
  });

  it('skips Sunday and a holiday; starts at the next opening when paid at night', () => {
    // Saturday 17:00 + 1 working day (540 min): 90 min Saturday, Sunday off, Monday 09:30 + 450.
    expect(addBusinessMinutes(ist('2026-12-19T17:00:00'), 540, cal)).toEqual(
      ist('2026-12-21T17:00:00'),
    );
    // Thursday 24th 22:00: Friday 25th is a holiday → Saturday 26th 09:30 + 4 h.
    expect(addBusinessMinutes(ist('2026-12-24T22:00:00'), 240, cal)).toEqual(
      ist('2026-12-26T13:30:00'),
    );
    expect(
      businessMinutesBetween(ist('2026-12-19T17:00:00'), ist('2026-12-21T10:30:00'), cal),
    ).toBe(150);
  });
});
