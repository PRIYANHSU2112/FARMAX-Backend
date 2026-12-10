import { inflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { workbook } from '../../src/adapters/xlsx.js';
import {
  nextRunAt,
  periodBefore,
  previousRange,
  ratio,
} from '../../src/features/reports/reports.metrics.js';

/** Reads one file out of a zip the writer made (local headers only; enough for a self-check). */
function entry(zip: Buffer, name: string): string {
  let at = 0;
  while (zip.readUInt32LE(at) === 0x04034b50) {
    const size = zip.readUInt32LE(at + 18);
    const nameLen = zip.readUInt16LE(at + 26);
    const file = zip.subarray(at + 30, at + 30 + nameLen).toString();
    const body = zip.subarray(at + 30 + nameLen, at + 30 + nameLen + size);
    if (file === name) return inflateRawSync(body).toString();
    at += 30 + nameLen + size;
  }
  throw new Error(`${name} not in zip`);
}

describe('report maths', () => {
  it('ratio rounds and returns null on zero', () => {
    expect(ratio(4412, 142380)).toBe(0.031);
    expect(ratio(1, 0)).toBeNull();
    expect(ratio(1460000n, 202800n, 2)).toBe(7.2);
  });

  it('previous range has the same length just before', () => {
    expect(previousRange('2026-10-01', '2026-10-31')).toEqual({
      from: '2026-08-31',
      to: '2026-09-30',
    });
  });

  it('weekly runs on Mondays 07:00 IST and reports the last Mon–Sun', () => {
    // Wednesday 2026-12-09 10:00 IST → Monday 2026-12-14 07:00 IST.
    const next = nextRunAt('WEEKLY', new Date('2026-12-09T10:00:00+05:30'));
    expect(next.toISOString()).toBe('2026-12-14T01:30:00.000Z');
    // Monday 06:00 IST → that same Monday 07:00.
    expect(nextRunAt('WEEKLY', new Date('2026-12-14T06:00:00+05:30')).toISOString()).toBe(
      '2026-12-14T01:30:00.000Z',
    );
    expect(periodBefore('WEEKLY', next)).toEqual({ from: '2026-12-07', to: '2026-12-13' });
  });

  it('monthly runs on the 1st 07:00 IST (December rolls the year) and reports last month', () => {
    const next = nextRunAt('MONTHLY', new Date('2026-12-09T10:00:00+05:30'));
    expect(next.toISOString()).toBe('2027-01-01T01:30:00.000Z');
    expect(periodBefore('MONTHLY', next)).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });
});

describe('xlsx writer', () => {
  it('writes a workbook whose sheet holds numbers and escaped text', () => {
    const file = workbook([
      {
        name: 'Summary',
        rows: [
          ['Metric', 'Value'],
          ['Impressions', 142380],
          ['Note', 'A & B <c>'],
          ['Empty', null],
        ],
      },
    ]);
    expect(file.subarray(0, 2).toString()).toBe('PK');
    const sheet = entry(file, 'xl/worksheets/sheet1.xml');
    expect(sheet).toContain('<c r="B2" s="0"><v>142380</v></c>');
    expect(sheet).toContain('A &amp; B &lt;c&gt;');
    expect(sheet).not.toContain('r="B4"');
    expect(entry(file, 'xl/workbook.xml')).toContain('name="Summary"');
  });
});
