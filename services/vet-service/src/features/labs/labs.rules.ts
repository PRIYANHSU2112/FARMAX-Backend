import { invalid } from '../../middleware/http.js';
import type { LabBookingStatus, LabResultTemplate } from './labs.types.js';

/**
 * Pure lab rules (no I/O; unit-tested): result computation per template, the result line of a
 * card, the farmer-facing status and the tracking timeline.
 */

const r2 = (n: number) => Math.round(n * 100) / 100;

export interface TitreConfig {
  /** Protective mean titre (log₂). */
  target?: number;
  /** Interpretation by mean, highest `min` first wins. */
  bands?: { min: number; label: string }[];
}
export interface LimitConfig {
  limit: number;
  unit: string;
}

/** What the lab enters per template (validated in labs.validation.ts). */
export type ResultInput =
  | { titres: number[] }
  | { value: number }
  | { rows: { antibiotic: string; result: 'S' | 'I' | 'R'; mic?: string }[] }
  | { text: string };

/** Titre distribution (log₂ per bird) → bins, mean, SD, CV %, interpretation. */
export const titreStats = (titres: readonly number[], cfg: TitreConfig) => {
  const n = titres.length;
  const mean = titres.reduce((s, t) => s + t, 0) / n;
  const sd = n > 1 ? Math.sqrt(titres.reduce((s, t) => s + (t - mean) ** 2, 0) / (n - 1)) : 0;
  const bins = new Map<number, number>();
  for (const t of titres) bins.set(Math.round(t), (bins.get(Math.round(t)) ?? 0) + 1);
  const band = [...(cfg.bands ?? [])].sort((a, b) => b.min - a.min).find((b) => mean >= b.min);
  return {
    birds: n,
    bins: [...bins.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([titre, count]) => ({ titre, count })),
    mean: r2(mean),
    sd: r2(sd),
    cvPct: mean === 0 ? null : r2((sd / mean) * 100),
    target: cfg.target ?? null,
    meetsTarget: cfg.target === undefined ? null : mean >= cfg.target,
    interpretation: band?.label ?? null,
  };
};

/** The stored result `data` for one test, computed from the entry. 422 on a shape mismatch. */
export const computeResult = (template: LabResultTemplate, config: unknown, input: ResultInput) => {
  switch (template) {
    case 'TITRE_DISTRIBUTION':
      if (!('titres' in input)) throw invalid('body.data.titres', 'is required for a titre test');
      return titreStats(input.titres, config ?? {});
    case 'LIMIT_PASS_FAIL': {
      if (!('value' in input)) throw invalid('body.data.value', 'is required for a limit test');
      const c = config as LimitConfig | null;
      if (c?.limit === undefined) throw invalid('body.data', 'the test has no limit configured');
      return { value: input.value, limit: c.limit, unit: c.unit, passed: input.value <= c.limit };
    }
    case 'AST_TABLE':
      if (!('rows' in input)) throw invalid('body.data.rows', 'is required for an AST test');
      return { rows: input.rows };
    case 'TEXT':
      if (!('text' in input)) throw invalid('body.data.text', 'is required');
      return { text: input.text };
  }
};

/** "Result 14 ppb (limit 20) · Passed", "log₂ 7.2 · Protective antibody", "AST: 3 S · 1 I · 2 R". */
export const resultLine = (template: LabResultTemplate, data: unknown): string => {
  const d = data as Record<string, unknown>;
  switch (template) {
    case 'LIMIT_PASS_FAIL':
      return `Result ${String(d.value)} ${String(d.unit)} (limit ${String(d.limit)}) · ${d.passed === true ? 'Passed' : 'Failed'}`;
    case 'TITRE_DISTRIBUTION':
      return `log₂ ${Number(d.mean).toFixed(1)}${typeof d.interpretation === 'string' ? ` · ${d.interpretation}` : ''}`;
    case 'AST_TABLE': {
      const rows = (d.rows ?? []) as { result: string }[];
      const count = (r: string) => rows.filter((x) => x.result === r).length;
      return `AST: ${String(count('S'))} S · ${String(count('I'))} I · ${String(count('R'))} R`;
    }
    case 'TEXT':
      return String(d.text).slice(0, 80);
  }
};

export const DISPLAY_STATUSES = [
  'CONSENT_NEEDED',
  'PAYMENT_PENDING',
  'BOOKED',
  'READY',
  'COMPLETED',
  'CANCELLED',
  'CONDITIONAL',
] as const;
export type DisplayStatus = (typeof DISPLAY_STATUSES)[number];

/** The badge of a "My tests" card. */
export const displayStatusOf = (s: LabBookingStatus): DisplayStatus => {
  switch (s) {
    case 'AWAITING_FARMER_CONSENT':
      return 'CONSENT_NEEDED';
    case 'PENDING_PAYMENT':
      return 'PAYMENT_PENDING';
    case 'PICKUP_SCHEDULED':
    case 'SAMPLE_COLLECTED':
    case 'AT_LAB':
    case 'TESTING':
      return 'BOOKED';
    case 'RESULT_READY':
      return 'READY';
    case 'COMPLETED':
      return 'COMPLETED';
    default:
      return 'CANCELLED';
  }
};

export const DEFAULT_STEPS: { key: LabBookingStatus; title: string; description: string }[] = [
  {
    key: 'PICKUP_SCHEDULED',
    title: 'Pickup scheduled',
    description: 'Our agent collects the sample at your farm',
  },
  { key: 'SAMPLE_COLLECTED', title: 'Sample collected', description: 'Sample packed and sealed' },
  { key: 'AT_LAB', title: 'At the lab', description: 'Received and given an accession number' },
  { key: 'TESTING', title: 'Testing', description: 'The lab is running the tests' },
  { key: 'RESULT_READY', title: 'Result ready', description: 'Report released by the lab' },
];

const ORDER: readonly LabBookingStatus[] = [
  'PICKUP_SCHEDULED',
  'SAMPLE_COLLECTED',
  'AT_LAB',
  'TESTING',
  'RESULT_READY',
  'COMPLETED',
];

/**
 * Tracking timeline: each step with its time (done), or an ETA (pickup = the slot start, result =
 * collection + the longest turnaround), and which one is current.
 */
export const timelineOf = (
  steps: readonly { key: LabBookingStatus; title: string; description: string }[],
  b: {
    status: LabBookingStatus;
    at: Partial<Record<LabBookingStatus, Date | null>>;
    pickupStartsAt: Date;
    tatDays: number;
  },
) => {
  const reached = ORDER.indexOf(b.status === 'COMPLETED' ? 'RESULT_READY' : b.status);
  const collected = b.at.SAMPLE_COLLECTED ?? null;
  return steps.map((s) => {
    const idx = ORDER.indexOf(s.key);
    const done = reached >= 0 && idx <= reached;
    const eta = done
      ? null
      : s.key === 'PICKUP_SCHEDULED' || s.key === 'SAMPLE_COLLECTED'
        ? b.pickupStartsAt.toISOString()
        : s.key === 'RESULT_READY'
          ? new Date(
              (collected ?? b.pickupStartsAt).getTime() + b.tatDays * 86_400_000,
            ).toISOString()
          : null;
    return {
      step: s.key,
      title: s.title,
      description: s.description,
      done,
      current: idx === reached && b.status !== 'COMPLETED',
      at: done ? (b.at[s.key]?.toISOString() ?? null) : null,
      eta,
    };
  });
};
