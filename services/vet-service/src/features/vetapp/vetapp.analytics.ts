import { whenOf } from './vetapp.mappers.js';
import type { AppMode } from './vetapp.types.js';

/**
 * Server port of the vet app's `analyse()` (`farmX-Vet/src/domain/analytics.ts`, D-81), on IST
 * days. Same output shape; `done` lists stay empty (the screens read counts only).
 */
const DAY = 86_400_000;
const IST = 330 * 60_000;
export type Period = 7 | 30 | 90;

export interface AnalysisConsult {
  status: string;
  mode: AppMode;
  fee: number;
  slotStart?: string;
  startedAt?: string;
  queuedAt?: string;
  createdAt: string;
  stars?: number;
  diagnosis: string;
}
export interface AnalysisRx {
  issuedAt: Date | null;
  isAntimicrobial: boolean;
}

/** Midnight IST of an instant, as epoch ms. */
export const startOfIstDay = (t: number) => Math.floor((t + IST) / DAY) * DAY - IST;

const share = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);
const avg = (xs: number[]) => (xs.length > 0 ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
const at = (c: AnalysisConsult) => Date.parse(whenOf(c));

const slice = (
  consults: readonly AnalysisConsult[],
  rx: readonly AnalysisRx[],
  from: number,
  to: number,
) => {
  const within = (t: number) => t >= from && t < to;
  const cs = consults.filter((c) => within(at(c)));
  const done = cs.filter((c) => c.status === 'COMPLETED');
  const issued = rx.filter((p) => p.issuedAt !== null && within(p.issuedAt.getTime()));
  return {
    done,
    cancelled: cs.filter(
      (c) => c.status === 'CANCELLED_BY_FARMER' || c.status === 'CANCELLED_BY_VET',
    ).length,
    missed: cs.filter((c) => c.status === 'NO_SHOW_FARMER' || c.status === 'NO_SHOW_VET').length,
    fees: done.reduce((s, c) => s + c.fee, 0),
    rating: avg(done.flatMap((c) => (c.stars === undefined ? [] : [c.stars]))),
    issued: issued.length,
    antimicrobialPct: share(issued.filter((p) => p.isAntimicrobial).length, issued.length),
  };
};

export const analyse = (
  consults: readonly AnalysisConsult[],
  rx: readonly AnalysisRx[],
  days: Period,
  now: number,
) => {
  const end = startOfIstDay(now) + DAY;
  const start = end - days * DAY;
  const cur = slice(consults, rx, start, end);
  const prev = slice(consults, rx, start - days * DAY, start);

  const step = days === 7 ? 1 : days === 30 ? 3 : 9;
  const buckets: {
    from: number;
    CHAT: number;
    VOICE: number;
    VIDEO: number;
    rating: number | null;
  }[] = [];
  const byMode: Record<AppMode, number> = { CHAT: 0, VOICE: 0, VIDEO: 0 };
  const diagnoses = new Map<string, number>();
  const hours = Array.from({ length: 24 }, () => 0);
  for (let from = start; from < end; from += step * DAY) {
    const inside = cur.done.filter((c) => at(c) >= from && at(c) < from + step * DAY);
    const count = (m: AppMode) => inside.filter((c) => c.mode === m).length;
    buckets.push({
      from,
      CHAT: count('CHAT'),
      VOICE: count('VOICE'),
      VIDEO: count('VIDEO'),
      rating: avg(inside.flatMap((c) => (c.stars === undefined ? [] : [c.stars]))),
    });
  }
  for (const c of cur.done) {
    byMode[c.mode] += 1;
    hours[new Date(at(c) + IST).getUTCHours()] =
      (hours[new Date(at(c) + IST).getUTCHours()] ?? 0) + 1;
    const d = c.diagnosis.trim();
    if (d !== '') diagnoses.set(d, (diagnoses.get(d) ?? 0) + 1);
  }
  const counts = (s: ReturnType<typeof slice>) => ({ ...s, done: [], completed: s.done.length });
  return {
    cur: counts(cur),
    prev: counts(prev),
    buckets,
    step,
    byMode,
    hours,
    diagnoses: [...diagnoses]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, count]) => ({ name, count })),
  };
};
