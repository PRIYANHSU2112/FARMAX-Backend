import Joi from 'joi';

import type { RouteDocs } from '../server/docs/index.js';
import { type StatsRange, istRange, istToday } from '../stats/index.js';
import {
  type BusinessCalendar,
  WORKING_DAY_MINUTES,
  addBusinessMinutes,
  approvalsCalendar,
} from '../time/index.js';

/**
 * D-76: one shape for every marketplace metric of farmX-matrix.pdf. Each metric is computed once,
 * by the service that owns its data; the dashboard and the section pages read the same answer.
 */

export type MetricUnit = 'INR' | 'PCT' | 'COUNT' | 'HOURS' | 'DAYS';
/** PDF colours: leaf = target met, maize = close, danger = off target; NO_DATA = nothing to judge. */
export type KpiState = 'LEAF' | 'MAIZE' | 'DANGER' | 'NO_DATA';
export type KpiCode =
  'K1' | 'K2' | 'K3' | 'K4' | 'K5' | 'K6' | 'K9' | 'K11' | 'K13' | 'K14' | 'K15';

export interface MetricValue {
  key: string;
  /** null = no data in the period, or not available. */
  value: number | null;
  unit: MetricUnit;
  /** The same metric over the period before (same length). */
  previous?: number | null;
  /** % change against `previous`; null when there is nothing to compare with. */
  changePct?: number | null;
  numerator?: number;
  denominator?: number;
  kpi?: KpiCode;
  target?: number;
  state?: KpiState;
  /** false = its source module is not built yet; `reason` says what it waits for. */
  available: boolean;
  reason?: string;
}

/** The 11 platform KPIs of the console home (PDF page 10). */
export const PLATFORM_KPIS: Record<
  KpiCode,
  { target: number; unit: MetricUnit; zeroTolerance?: true }
> = {
  K1: { target: 99, unit: 'PCT' },
  K2: { target: 98, unit: 'PCT' },
  K3: { target: 100, unit: 'PCT' },
  K4: { target: 35, unit: 'PCT' },
  K5: { target: 0, unit: 'INR', zeroTolerance: true },
  K6: { target: 95, unit: 'PCT' },
  K9: { target: 80, unit: 'PCT' },
  K11: { target: 40, unit: 'PCT' },
  K13: { target: 60, unit: 'PCT' },
  K14: { target: 70, unit: 'PCT' },
  K15: { target: 95, unit: 'PCT' },
};

const KPI_CODES = Object.keys(PLATFORM_KPIS) as KpiCode[];

/** Maize = at most this many points below target (owner's decision 2026-12-10; not in the PDF). */
export const MAIZE_POINTS = 5;

/**
 * State of a KPI value. Zero-tolerance KPIs (K5) are leaf only at 0: pass the count of events
 * (write-offs), not the ₹ total, so an unvalued write-off is still danger.
 */
export const kpiState = (code: KpiCode, value: number | null | undefined): KpiState => {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'NO_DATA';
  const k = PLATFORM_KPIS[code];
  if (k.zeroTolerance === true) return value <= 0 ? 'LEAF' : 'DANGER';
  if (value >= k.target) return 'LEAF';
  return value >= k.target - MAIZE_POINTS ? 'MAIZE' : 'DANGER';
};

/** n ÷ d as a percent with 1 decimal; null when d is 0. */
export const pct = (n: number, d: number): number | null =>
  d === 0 ? null : Math.round((n * 1000) / d) / 10;

/** % change of `cur` against `prev` (1 decimal); null when there is nothing to compare with. */
export const changePct = (cur: number | null, prev: number | null | undefined): number | null =>
  cur === null || prev === null || prev === undefined || prev === 0
    ? null
    : Math.round(((cur - prev) * 1000) / Math.abs(prev)) / 10;

/** A plain metric, optionally against the previous period. */
export const metric = (
  key: string,
  unit: MetricUnit,
  value: number | null,
  previous?: number | null,
): MetricValue => ({
  key,
  unit,
  value,
  available: true,
  ...(previous === undefined ? {} : { previous, changePct: changePct(value, previous) }),
});

/** A percent KPI from its counts, with target and state. */
export const kpiMetric = (
  key: string,
  code: KpiCode,
  numerator: number,
  denominator: number,
): MetricValue => {
  const value = pct(numerator, denominator);
  return {
    key,
    kpi: code,
    unit: 'PCT',
    value,
    numerator,
    denominator,
    target: PLATFORM_KPIS[code].target,
    state: kpiState(code, value),
    available: true,
  };
};

/** A metric whose source module is not built yet: shown as "Not available yet — <reason>". */
export const unavailable = (key: string, unit: MetricUnit, reason: string): MetricValue => ({
  key,
  unit,
  value: null,
  available: false,
  reason,
});

/** Swagger / response schema of one metric. */
export const metricValueSchema = Joi.object({
  key: Joi.string().required(),
  value: Joi.number().allow(null).required(),
  unit: Joi.string().valid('INR', 'PCT', 'COUNT', 'HOURS', 'DAYS').required(),
  previous: Joi.number().allow(null),
  changePct: Joi.number().allow(null),
  numerator: Joi.number(),
  denominator: Joi.number(),
  kpi: Joi.string().valid(...KPI_CODES),
  target: Joi.number(),
  state: Joi.string().valid('LEAF', 'MAIZE', 'DANGER', 'NO_DATA'),
  available: Joi.boolean().required(),
  reason: Joi.string(),
})
  .description('One metric (D-76): value, previous period, target and state')
  .meta({ className: 'MetricValue' });

// ── Months (India time) ──

/** Furthest month a monthly view may go back (a YoY view of last year needs 24 + 1). */
export const MAX_MONTHS_BACK = 24;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** `month` + `by` months, `YYYY-MM`. */
export const shiftMonth = (month: string, by: number): string => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const t = y * 12 + (m - 1) + by;
  return `${String(Math.floor(t / 12))}-${String((t % 12) + 1).padStart(2, '0')}`;
};

/** This India month, `YYYY-MM`. */
export const istMonth = (now = Date.now()): string => istToday(now).slice(0, 7);

/** India month → half-open instants `gte` ≤ t < `lt`. */
export const istMonthRange = (month: string): { gte: Date; lt: Date } => ({
  gte: new Date(`${month}-01T00:00:00.000+05:30`),
  lt: new Date(`${shiftMonth(month, 1)}-01T00:00:00.000+05:30`),
});

/** Query of a monthly metrics API: optional `month` (default this month), not in the future. */
export const monthQuery = (extra: Record<string, Joi.Schema> = {}): Joi.ObjectSchema =>
  Joi.object({
    month: Joi.string()
      .pattern(MONTH)
      .custom((value: string, helpers) => {
        const now = istMonth();
        if (value > now) return helpers.error('month.future');
        if (value < shiftMonth(now, -MAX_MONTHS_BACK)) return helpers.error('month.old');
        return value;
      })
      .description(
        `Month, YYYY-MM (India time); default this month; at most ${String(MAX_MONTHS_BACK)} months back`,
      )
      .messages({
        'string.pattern.base': '{{#label}} must be a month, YYYY-MM',
        'month.future': '{{#label}} must not be in the future',
        'month.old': `{{#label}} may be at most ${String(MAX_MONTHS_BACK)} months back`,
      }),
    ...extra,
  });

// ── #74 Approvals SLA ──

/** One approval item: when it entered its queue and when it was decided (null = still open). */
export interface SlaRow {
  enteredAt: Date;
  decidedAt: Date | null;
  /** The due time the queue stored on the item (its own SLA); overrides enteredAt + slaMinutes. */
  dueAt?: Date | null;
}

export interface ApprovalSla {
  from: string;
  to: string;
  /** Working minutes allowed (Monday–Saturday 09:30–18:30 India time, minus holidays). */
  slaMinutes: number;
  /** Items that entered the queue in the dates. */
  entered: number;
  /** Of those: decided inside the SLA. */
  inSla: number;
  /** Of those: decided late, or still open past the SLA. */
  missed: number;
  /** inSla ÷ (inSla + missed); items still open inside the SLA are not judged yet. */
  inSlaPct: number | null;
  /** Open now, whenever they entered; and of those, past the SLA. */
  open: number;
  overdue: number;
  oldestOpenAt: string | null;
  asOf: string;
}

/**
 * #74: rows = items that entered in the range plus every item still open. An item is late when it
 * was decided (or is still open) after `slaMinutes` of working time from entry.
 */
export const approvalSla = (
  range: StatsRange,
  rows: readonly SlaRow[],
  slaMinutes: number,
  cal: BusinessCalendar | null,
  now = new Date(),
): ApprovalSla => {
  const { gte, lt } = istRange(range);
  let entered = 0;
  let inSla = 0;
  let missed = 0;
  let open = 0;
  let overdue = 0;
  let oldest: Date | null = null;
  for (const r of rows) {
    // Walks the SLA length only, however old the item is.
    const late =
      (r.decidedAt ?? now) > (r.dueAt ?? addBusinessMinutes(r.enteredAt, slaMinutes, cal));
    if (r.decidedAt === null) {
      open += 1;
      if (late) overdue += 1;
      if (oldest === null || r.enteredAt < oldest) oldest = r.enteredAt;
    }
    if (r.enteredAt < gte || r.enteredAt >= lt) continue;
    entered += 1;
    if (late) missed += 1;
    else if (r.decidedAt !== null) inSla += 1;
  }
  return {
    from: range.from,
    to: range.to,
    slaMinutes,
    entered,
    inSla,
    missed,
    inSlaPct: pct(inSla, inSla + missed),
    open,
    overdue,
    oldestOpenAt: oldest === null ? null : oldest.toISOString(),
    asOf: now.toISOString(),
  };
};

/** #74 for a queue read as rows (`SLA_HOLIDAYS` clock; SLA default one working day). */
export const approvalSlaOf = async (
  range: StatsRange,
  rows: (gte: Date, lt: Date) => Promise<readonly SlaRow[]>,
  holidays?: string,
  slaMinutes = WORKING_DAY_MINUTES,
): Promise<ApprovalSla> => {
  const { gte, lt } = istRange(range);
  return approvalSla(range, await rows(gte, lt), slaMinutes, approvalsCalendar(holidays));
};

export const approvalSlaSchema = Joi.object({
  from: Joi.string().example('2026-11-11'),
  to: Joi.string().example('2026-12-10'),
  slaMinutes: Joi.number().integer().example(540),
  entered: Joi.number().integer().example(40),
  inSla: Joi.number().integer().example(33),
  missed: Joi.number().integer().example(4),
  inSlaPct: Joi.number().allow(null).example(89.2),
  open: Joi.number().integer().example(6),
  overdue: Joi.number().integer().example(1),
  oldestOpenAt: Joi.string().isoDate().allow(null),
  asOf: Joi.string().isoDate(),
})
  .description('Approvals SLA of one queue (D-76 #74)')
  .meta({ className: 'ApprovalSla' });

/** Swagger of one queue's `…/sla` route (D-76 #74). */
export const approvalSlaDocs = (d: {
  tag: string;
  queue: string;
  permission: string;
  auth?: string;
  /** How entry, decision and the SLA are read for this queue. */
  rule: string;
}): RouteDocs => ({
  tag: d.tag,
  summary: `Approvals SLA: ${d.queue}`,
  description: `India days \`from\`..\`to\` (at most 92 apart) by the day an item entered the queue. ${d.rule} Working time = Monday–Saturday 09:30–18:30 India time minus \`SLA_HOLIDAYS\`. \`inSlaPct\` = decided inside the SLA ÷ (decided inside + decided late + still open past it); \`open\` / \`overdue\` count every open item, whenever it entered.`,
  ...(d.auth === undefined ? {} : { auth: d.auth }),
  permission: d.permission,
  success: { status: 200, description: 'SLA', data: approvalSlaSchema },
  errors: [422],
});
