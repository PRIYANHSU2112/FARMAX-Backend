import { type MetricValue, metric, shiftMonth } from '@farmx/common/metrics';

/** Personas in PDF order: farmer, hatchery, feed mill, retail (B2C buyers hold BACKYARD Farm IDs). */
export const PERSONAS = ['POULTRY_FARM', 'HATCHERY', 'FEED_MILL', 'BACKYARD'] as const;

export interface FarmMetrics {
  month: string;
  /** registered (submitted, not merged), verified (ACTIVE), newFarms (registered this month vs last). */
  metrics: MetricValue[];
  /** 13 months ending with `month`: farms registered and verified that month, per persona. */
  byMonth: {
    month: string;
    persona: string;
    registered: number;
    verified: number;
  }[];
  asOf: string;
}

export const toFarmMetrics = (
  month: string,
  totals: { registered: number; verified: number },
  rows: readonly { month: string; persona: string; registered: number; verified: number }[],
  asOf: string,
): FarmMetrics => {
  const at = new Map(rows.map((r) => [`${r.month}|${r.persona}`, r]));
  const registeredIn = (m: string) =>
    rows.filter((r) => r.month === m).reduce((n, r) => n + r.registered, 0);
  const months = Array.from({ length: 13 }, (_, i) => shiftMonth(month, i - 12));
  return {
    month,
    metrics: [
      metric('registered', 'COUNT', totals.registered),
      metric('verified', 'COUNT', totals.verified),
      metric('newFarms', 'COUNT', registeredIn(month), registeredIn(shiftMonth(month, -1))),
    ],
    byMonth: months.flatMap((m) =>
      PERSONAS.map((persona) => ({
        month: m,
        persona,
        registered: at.get(`${m}|${persona}`)?.registered ?? 0,
        verified: at.get(`${m}|${persona}`)?.verified ?? 0,
      })),
    ),
    asOf,
  };
};
