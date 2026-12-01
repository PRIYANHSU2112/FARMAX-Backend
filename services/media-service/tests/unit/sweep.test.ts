import { describe, expect, it } from 'vitest';

import { planSweep, type RefsFile, sweepProblems } from '../../src/features/media/sweep.js';

const A = '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e01';
const B = '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e02';
const now = new Date('2026-12-01T00:00:00Z');
const old = new Date('2026-09-01T00:00:00Z');
const object = (key: string, lastModified = old) => ({ key, size: 10, lastModified });
const plan = (objects: ReturnType<typeof object>[], referenced: string[]) =>
  planSweep(objects, { folder: 'dev', referencedIds: new Set(referenced), now, minAgeDays: 30 });

describe('planSweep', () => {
  it('removes old files nobody links to, image and thumbnail together', () => {
    const p = plan(
      [
        object(`dev/${A}-t.webp`),
        object(`dev/${A}-t200.webp`),
        object(`dev/${B}-t.webp`),
        object(`dev/${B}-t200.webp`),
      ],
      [A],
    );
    expect(p.remove.map((o) => o.key)).toEqual([`dev/${B}-t.webp`, `dev/${B}-t200.webp`]);
    expect(p.kept.referenced).toBe(2);
  });
  it('keeps young files, private folders, other folders and unknown names', () => {
    const p = plan(
      [
        object(`dev/${A}.webp`, new Date('2026-11-20T00:00:00Z')),
        object(`dev/support/${A}.pdf`),
        object(`prod/${A}.webp`),
        object('dev/logo.png'),
        object(`dev/${A}.exe`),
      ],
      [],
    );
    expect(p.remove).toEqual([]);
    expect(p.kept).toEqual({ referenced: 0, young: 1, notMedia: 4 });
  });
});

describe('sweepProblems', () => {
  const refs = (over: Partial<RefsFile> = {}): RefsFile => ({
    database: 'db',
    createdAt: '2026-11-30T12:00:00Z',
    ids: [A],
    ...over,
  });
  const small = plan([object(`dev/${B}.webp`), object(`dev/${A}.webp`)], [A]);
  it('is fine with fresh references and a small clean-up', () => {
    expect(sweepProblems([refs()], small, 2, now)).toEqual([]);
  });
  it('refuses without, with stale and with empty references', () => {
    expect(sweepProblems([], small, 2, now)).toHaveLength(1);
    expect(
      sweepProblems([refs({ createdAt: '2026-11-01T00:00:00Z' })], small, 2, now),
    ).toHaveLength(1);
    expect(sweepProblems([refs({ ids: [] })], small, 2, now)).toHaveLength(1);
  });
  it('refuses to remove more than half of the files', () => {
    const big = plan([object(`dev/${A}.webp`), object(`dev/${B}.webp`)], []);
    expect(sweepProblems([refs()], big, 2, now)[0]).toContain('More than half');
  });
});
