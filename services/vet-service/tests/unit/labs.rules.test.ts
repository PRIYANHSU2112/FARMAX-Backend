import { describe, expect, it } from 'vitest';

import {
  DEFAULT_STEPS,
  computeResult,
  displayStatusOf,
  resultLine,
  timelineOf,
  titreStats,
} from '../../src/features/labs/labs.rules.js';

describe('lab result rules', () => {
  it('titre distribution → bins, mean, SD, CV, interpretation by band', () => {
    const s = titreStats([6, 7, 7, 8, 8, 8, 7, 9, 7, 5], {
      target: 7,
      bands: [
        { min: 7, label: 'Protective antibody' },
        { min: 0, label: 'Low' },
      ],
    });
    expect(s).toMatchObject({
      birds: 10,
      mean: 7.2,
      meetsTarget: true,
      interpretation: 'Protective antibody',
    });
    expect(s.bins).toEqual([
      { titre: 5, count: 1 },
      { titre: 6, count: 1 },
      { titre: 7, count: 4 },
      { titre: 8, count: 3 },
      { titre: 9, count: 1 },
    ]);
    expect(s.sd).toBeCloseTo(1.14, 2);
    expect(resultLine('TITRE_DISTRIBUTION', s)).toBe('log₂ 7.2 · Protective antibody');
  });

  it('limit pass / fail (Figma "Result 14 ppb (limit 20) · Passed")', () => {
    const r = computeResult('LIMIT_PASS_FAIL', { limit: 20, unit: 'ppb' }, { value: 14 });
    expect(r).toEqual({ value: 14, limit: 20, unit: 'ppb', passed: true });
    expect(resultLine('LIMIT_PASS_FAIL', r)).toBe('Result 14 ppb (limit 20) · Passed');
    expect(
      computeResult('LIMIT_PASS_FAIL', { limit: 20, unit: 'ppb' }, { value: 25 }),
    ).toMatchObject({ passed: false });
  });

  it('a shape that does not fit the template → 422; AST summary line', () => {
    expect(() =>
      computeResult('LIMIT_PASS_FAIL', { limit: 20, unit: 'ppb' }, { text: 'x' }),
    ).toThrow();
    expect(() => computeResult('LIMIT_PASS_FAIL', null, { value: 1 })).toThrow();
    const ast = computeResult('AST_TABLE', null, {
      rows: [
        { antibiotic: 'Enrofloxacin', result: 'S' },
        { antibiotic: 'Colistin', result: 'R' },
      ],
    });
    expect(resultLine('AST_TABLE', ast)).toBe('AST: 1 S · 0 I · 1 R');
  });

  it('display status of My tests cards', () => {
    expect(displayStatusOf('AWAITING_FARMER_CONSENT')).toBe('CONSENT_NEEDED');
    expect(displayStatusOf('AT_LAB')).toBe('BOOKED');
    expect(displayStatusOf('RESULT_READY')).toBe('READY');
    expect(displayStatusOf('SAMPLE_REJECTED')).toBe('CANCELLED');
  });

  it('timeline: done steps carry their time, the next ones an ETA (result = collection + TAT)', () => {
    const collected = new Date('2026-12-01T05:00:00Z');
    const t = timelineOf(DEFAULT_STEPS, {
      status: 'AT_LAB',
      at: {
        PICKUP_SCHEDULED: new Date('2026-11-30T05:00:00Z'),
        SAMPLE_COLLECTED: collected,
        AT_LAB: new Date('2026-12-01T09:00:00Z'),
      },
      pickupStartsAt: new Date('2026-12-01T04:30:00Z'),
      tatDays: 3,
    });
    expect(t.map((s) => [s.step, s.done, s.current])).toEqual([
      ['PICKUP_SCHEDULED', true, false],
      ['SAMPLE_COLLECTED', true, false],
      ['AT_LAB', true, true],
      ['TESTING', false, false],
      ['RESULT_READY', false, false],
    ]);
    expect(t[4]?.eta).toBe('2026-12-04T05:00:00.000Z');
  });
});
