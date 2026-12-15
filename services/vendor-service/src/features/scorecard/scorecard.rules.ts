/** D-79 P4 vendor scorecard (#108): 7 measures, score 0–100, grade A–D (pure, unit-tested). */

export interface Measure {
  key: string;
  label: string;
  /** null = nothing to measure this month (no receipts, no invoices, …) */
  value: number | null;
  target: number;
  unit: '%';
  higherIsBetter: boolean;
}

/** What the warehouse scorecard returns for one vendor and window (percentages, null = no data). */
export interface WarehouseScore {
  otifPct: number | null;
  receiptVariancePct: number | null;
  rejectionPct: number | null;
  expiryQualityPct: number | null;
  targets: { otifPct: number; receiptVariancePct: number; rejectionPct: number; expiryQualityPct: number };
}

export interface OwnFacts {
  /** coverage map of the profile ({ categoryId: date | null }); empty = nothing needs a licence */
  coverage: Readonly<Record<string, string | null>>;
  invoices: { matched: number; checked: number };
  registry: { passed: number; decided: number };
}

const pct = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 1000) / 10);

export function measuresOf(w: WarehouseScore | null, own: OwnFacts): Measure[] {
  const t = w?.targets ?? { otifPct: 95, receiptVariancePct: 2, rejectionPct: 1, expiryQualityPct: 90 };
  const cov = Object.values(own.coverage);
  return [
    { key: 'otif', label: 'On time in full', value: w?.otifPct ?? null, target: t.otifPct, unit: '%', higherIsBetter: true },
    { key: 'receiptVariance', label: 'Receipt variance', value: w?.receiptVariancePct ?? null, target: t.receiptVariancePct, unit: '%', higherIsBetter: false },
    { key: 'rejection', label: 'QC rejection', value: w?.rejectionPct ?? null, target: t.rejectionPct, unit: '%', higherIsBetter: false },
    { key: 'shelfLife', label: 'Shelf life at receipt (180+ days)', value: w?.expiryQualityPct ?? null, target: t.expiryQualityPct, unit: '%', higherIsBetter: true },
    { key: 'licenceCoverage', label: 'Licence coverage', value: pct(cov.filter((d) => d !== null).length, cov.length), target: 100, unit: '%', higherIsBetter: true },
    { key: 'invoiceMatch', label: 'Tax invoices matching sales', value: pct(own.invoices.matched, own.invoices.checked), target: 100, unit: '%', higherIsBetter: true },
    { key: 'registryPass', label: 'Registry checks passed', value: pct(own.registry.passed, own.registry.decided), target: 100, unit: '%', higherIsBetter: true },
  ];
}

/** One measure → 0–100 against its target (lower-is-better loses 10 points per point over target). */
export const pointsOf = (m: Measure): number | null => {
  if (m.value === null) return null;
  if (m.higherIsBetter) return m.target <= 0 ? 100 : Math.max(0, Math.min(100, (m.value / m.target) * 100));
  return m.value <= m.target ? 100 : Math.max(0, 100 - (m.value - m.target) * 10);
};

export function gradeOf(measures: readonly Measure[]): { score: number | null; grade: 'A' | 'B' | 'C' | 'D' | null } {
  const pts = measures.map(pointsOf).filter((p): p is number => p !== null);
  if (pts.length === 0) return { score: null, grade: null };
  const score = Math.round(pts.reduce((s, p) => s + p, 0) / pts.length);
  return { score, grade: score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : 'D' };
}

const ACTIONS: Record<string, { action: string; link: string }> = {
  otif: { action: 'Dispatch on the promised date with the full quantity; send late lines as a separate dispatch.', link: '/purchasing' },
  receiptVariance: { action: 'Count cartons before dispatch and match the challan to the purchase order.', link: '/consignments' },
  rejection: { action: 'Check batch, expiry and packaging before dispatch; read the QC reason on each receipt.', link: '/consignments' },
  shelfLife: { action: 'Send stock with at least 180 days of shelf life left.', link: '/expiry' },
  licenceCoverage: { action: 'Upload the renewals of lapsed licences so every category stays covered.', link: '/licences' },
  invoiceMatch: { action: 'Upload tax invoices that match your sales for each period.', link: '/settlements' },
  registryPass: { action: 'Correct the registry record that failed and tell FarmX.', link: '/licences' },
};

/** Recommended actions: every measure below target, the biggest gap first. */
export const actionsOf = (measures: readonly Measure[]) =>
  measures
    .map((m) => ({ m, p: pointsOf(m) }))
    .filter((x): x is { m: Measure; p: number } => x.p !== null && x.p < 100)
    .sort((a, b) => a.p - b.p)
    .map(({ m, p }) => ({
      actionId: m.key,
      measure: m.label,
      action: ACTIONS[m.key]?.action ?? 'Talk to your FarmX category manager.',
      impact: `Up to ${String(Math.round((100 - p) / 7))} points on your score`,
      link: ACTIONS[m.key]?.link ?? null,
    }));

/** [from, to) of an IST month as instants, and the 'YYYY-MM-DD' first / last days. */
export const monthWindow = (month: string) => {
  const [y = 2000, m = 1] = month.split('-').map(Number);
  const next = m === 12 ? `${String(y + 1)}-01` : `${String(y)}-${String(m + 1).padStart(2, '0')}`;
  const last = new Date(Date.parse(`${next}-01T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return { fromDay: `${month}-01`, toDay: last, from: new Date(`${month}-01T00:00:00+05:30`), to: new Date(`${next}-01T00:00:00+05:30`) };
};

/** The month before an IST day's month ('YYYY-MM'). */
export const previousMonth = (day: string): string => {
  const [y = 2000, m = 1] = day.split('-').map(Number);
  return m === 1 ? `${String(y - 1)}-12` : `${String(y)}-${String(m - 1).padStart(2, '0')}`;
};

/** "Nov 2026" */
export const monthLabel = (month: string): string => new Intl.DateTimeFormat('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${month}-15T00:00:00Z`));
