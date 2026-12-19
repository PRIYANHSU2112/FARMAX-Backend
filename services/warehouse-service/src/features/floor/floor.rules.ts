/**
 * D-74 W8 floor rules (pure, unit-tested): task states, put-away strategy catalogue + ranking,
 * step labels and bin grid states. Compatibility itself lives in storage (`checkBin`).
 */
import { AppError, ConflictError, ErrorCode } from '@farmx/common/errors';

import type { CompatResult } from '../storage/index.js';

export const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...details } });
export const unprocessable = (
  reason: string,
  message: string,
  details: Record<string, unknown> = {},
) => new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...details } });

/** Storage temperature by class (task detail; live readings are FUTURE, W10). */
export const TEMP_RANGE: Record<
  string,
  { minC: number | null; maxC: number | null; label: string }
> = {
  AMB: { minC: null, maxC: 30, label: 'Ambient (below 30 °C)' },
  AMB_CTL: { minC: 15, maxC: 25, label: 'Controlled ambient 15–25 °C' },
  CC_REF: { minC: 2, maxC: 8, label: 'Cold chain 2–8 °C' },
  CC_FRZ: { minC: -25, maxC: -15, label: 'Frozen −25 to −15 °C' },
  HAZ: { minC: null, maxC: null, label: 'Hazardous store' },
};

export const TASK_KINDS = ['PUTAWAY', 'REPLENISH', 'BIN_TRANSFER'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export const TASK_STATUSES = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'PENDING_APPROVAL',
  'DONE',
  'CANCELLED',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const OPEN_STATUSES: readonly TaskStatus[] = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'PENDING_APPROVAL',
];
export const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const DOC_KIND: Record<TaskKind, 'PA' | 'RP' | 'BT'> = {
  PUTAWAY: 'PA',
  REPLENISH: 'RP',
  BIN_TRANSFER: 'BT',
};

export const MANUAL_REASONS = ['QR_DAMAGED', 'QR_MISSING', 'SCANNER_FAULT', 'OTHER'] as const;
export const APPROVAL_TYPES = ['OVERRIDE', 'DEVIATION'] as const;
export const OVERRIDE_REASONS = [
  'SUGGESTED_FULL',
  'SUGGESTED_BLOCKED',
  'CLOSER_BIN',
  'CONSOLIDATE',
  'DAMAGED_BIN',
  'OTHER',
] as const;
export const BIN_EXCEPTION_TYPES = ['CAPACITY', 'TEMPERATURE', 'LOCATION'] as const;
export type BinExceptionType = (typeof BIN_EXCEPTION_TYPES)[number];

/** Minutes without progress after which a manager may hand an in-progress task to someone else. */
export const DEFAULT_STALE_MINUTES = 30;

// ── strategy (02.98–02.102) ──

export const STRATEGY_TYPES = [
  'FIXED_BIN',
  'FEFO_CONSOLIDATION',
  'SAME_CLASS_TEMP',
  'ZONE_RULES',
  'NEAREST_EMPTY',
] as const;
export type StrategyType = (typeof STRATEGY_TYPES)[number];
export interface StrategyRule {
  type: StrategyType;
  priority: number;
  enabled: boolean;
  params?: Record<string, unknown>;
}

export const DEFAULT_STRATEGY: readonly StrategyRule[] = STRATEGY_TYPES.map((type, i) => ({
  type,
  priority: i + 1,
  enabled: true,
}));

const LABEL: Record<StrategyType, { name: string; condition: string }> = {
  FIXED_BIN: { name: 'Fixed bin', condition: 'If the SKU has a fixed bin, use it first' },
  FEFO_CONSOLIDATION: {
    name: 'FEFO consolidation',
    condition: 'Prefer a bin that already holds this batch, then this SKU (expiry order kept)',
  },
  SAME_CLASS_TEMP: {
    name: 'Same temperature class',
    condition: 'Prefer zones of the SKU\x27s own temperature class',
  },
  ZONE_RULES: { name: 'Zone rules', condition: 'Prefer zones assigned to the SKU\x27s category' },
  NEAREST_EMPTY: {
    name: 'Nearest empty',
    condition: 'Prefer an empty bin, lowest level and slot first',
  },
};

/**
 * The stored strategy as the code may use it. A saved row can hold rule types this version does not
 * know, miss newer ones, or not be a list at all; such a row used to crash the read (500). Known rules
 * keep their saved order, missing ones follow disabled, and priorities are 1..n again.
 */
export function readStrategy(raw: unknown): StrategyRule[] {
  if (!Array.isArray(raw)) return DEFAULT_STRATEGY.map((r) => ({ ...r }));
  const saved = (raw as (Partial<StrategyRule> | null)[])
    .filter((r): r is StrategyRule => STRATEGY_TYPES.includes(r?.type as StrategyType))
    .filter((r, i, all) => all.findIndex((x) => x.type === r.type) === i)
    .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity) || 0);
  if (saved.length === 0) return DEFAULT_STRATEGY.map((r) => ({ ...r }));
  const missing = STRATEGY_TYPES.filter((type) => !saved.some((r) => r.type === type));
  return [
    ...saved.map((r) => ({ ...r, enabled: r.enabled !== false })),
    ...missing.map((type) => ({ type, enabled: false, priority: 0 })),
  ].map((r, i) => ({ ...r, priority: i + 1 }));
}

export const strategyView = (rules: readonly StrategyRule[]) =>
  [...rules]
    .sort((a, b) => a.priority - b.priority)
    .map((r) => ({ ...r, name: LABEL[r.type].name, condition: LABEL[r.type].condition }));

/** Every type exactly once, priorities 1..n distinct (422 otherwise). */
export function strategyIssues(rules: readonly StrategyRule[]): string[] {
  const out: string[] = [];
  const types = new Set(rules.map((r) => r.type));
  if (types.size !== rules.length) out.push('each rule type may appear once');
  for (const t of STRATEGY_TYPES) if (!types.has(t)) out.push(`rule ${t} is missing`);
  const pr = rules.map((r) => r.priority).sort((a, b) => a - b);
  if (pr.some((p, i) => p !== i + 1)) out.push('priorities must be 1..n without gaps');
  return out;
}

// ── ranking ──

export interface RankBin {
  id: string;
  code: string;
  fixedVariantId: string | null;
  zoneTemperatureClass: string;
  zoneCategoryIds: readonly string[];
  level: number | null;
  position: number | null;
  usedUnits: number;
  variants: readonly string[];
  batches: readonly string[];
}

export interface RankItem {
  variantId: string;
  batchId: string;
  temperatureClass: string;
  categoryPath: readonly string[];
}

const scoreOf = (t: StrategyType, b: RankBin, i: RankItem): number => {
  switch (t) {
    case 'FIXED_BIN':
      return b.fixedVariantId === i.variantId ? 0 : 1;
    case 'FEFO_CONSOLIDATION':
      return b.batches.includes(i.batchId) ? 0 : b.variants.includes(i.variantId) ? 1 : 2;
    case 'SAME_CLASS_TEMP':
      return b.zoneTemperatureClass === i.temperatureClass ? 0 : 1;
    case 'ZONE_RULES':
      return b.zoneCategoryIds.some((c) => i.categoryPath.includes(c)) ? 0 : 1;
    case 'NEAREST_EMPTY':
      return b.usedUnits === 0 ? 0 : 1;
  }
};

/**
 * Compatible bins ranked by the enabled strategy rules in priority order (lexicographic), then
 * level, slot and code. Returns each bin with the rule that decided its place (the first rule it
 * wins on), for the "Suggested by" chip.
 */
export function rankBins<B extends RankBin>(
  bins: readonly B[],
  item: RankItem,
  rules: readonly StrategyRule[],
): { bin: B; decidedBy: StrategyType | null }[] {
  const active = [...rules].filter((r) => r.enabled).sort((a, b) => a.priority - b.priority);
  const keyed = bins.map((bin) => ({ bin, key: active.map((r) => scoreOf(r.type, bin, item)) }));
  keyed.sort((a, b) => {
    for (let k = 0; k < a.key.length; k++) {
      const d = (a.key[k] ?? 0) - (b.key[k] ?? 0);
      if (d !== 0) return d;
    }
    return (
      (a.bin.level ?? 999) - (b.bin.level ?? 999) ||
      (a.bin.position ?? 9999) - (b.bin.position ?? 9999) ||
      a.bin.code.localeCompare(b.bin.code)
    );
  });
  return keyed.map(({ bin, key }) => {
    const k = key.findIndex((s) => s === 0);
    return { bin, decidedBy: k === -1 ? null : (active[k]?.type ?? null) };
  });
}

// ── labels ──

export interface StepFacts {
  kind: TaskKind;
  status: TaskStatus;
  qty: number;
  scannedQty: number;
  allocatedBinId: string | null;
  binVerifiedAt: Date | null;
  sourceScannedAt: Date | null;
}

/** Next step of a task: drives the "Ready / Ready to scan" chips. */
export function stepOf(t: StepFacts): { step: string; label: string } {
  if (t.status === 'DONE')
    return { step: 'DONE', label: t.kind === 'PUTAWAY' ? 'Stored' : 'Moved' };
  if (t.status === 'CANCELLED') return { step: 'CANCELLED', label: 'Cancelled' };
  if (t.status === 'PENDING_APPROVAL') return { step: 'APPROVAL', label: 'Awaiting approval' };
  if (t.kind !== 'PUTAWAY' && t.sourceScannedAt === null)
    return { step: 'SCAN_SOURCE', label: 'Scan source bin' };
  if (t.kind === 'PUTAWAY' && t.scannedQty < t.qty)
    return { step: 'SCAN_ITEMS', label: 'Ready to scan' };
  if (t.allocatedBinId === null) return { step: 'ALLOCATE_BIN', label: 'Choose bin' };
  if (t.binVerifiedAt === null) return { step: 'VERIFY_BIN', label: 'Scan bin' };
  return { step: 'CONFIRM', label: 'Ready' };
}

// ── bins ──

/** Fill % from the strictest known limit (units, kg, m³); null when nothing is known. */
export function fillPct(
  used: { units: number; kg: number; m3: number },
  max: { units: number | null; kg: number; m3: number },
): number | null {
  const parts = [
    max.units !== null && max.units > 0 ? used.units / max.units : null,
    max.kg > 0 && used.kg > 0 ? used.kg / max.kg : null,
    max.m3 > 0 && used.m3 > 0 ? used.m3 / max.m3 : null,
  ].filter((x): x is number => x !== null);
  if (parts.length === 0) return used.units > 0 ? null : 0;
  return Math.round(Math.max(...parts) * 1000) / 10;
}

export type BinState = 'AVAILABLE' | 'OCCUPIED' | 'FULL' | 'RESERVED' | 'BLOCKED' | 'FROZEN';

export function binState(b: {
  status: string;
  zoneStatus: string;
  openException: boolean;
  frozen: boolean;
  usedUnits: number;
  allocatedUnits: number;
  fillPct: number | null;
}): BinState {
  if (b.status !== 'ACTIVE' || b.zoneStatus !== 'ACTIVE' || b.openException) return 'BLOCKED';
  if (b.frozen) return 'FROZEN';
  if (b.fillPct !== null && b.fillPct >= 100) return 'FULL';
  if (b.usedUnits === 0 && b.allocatedUnits > 0) return 'RESERVED';
  return b.usedUnits > 0 ? 'OCCUPIED' : 'AVAILABLE';
}

/** Compatibility checks as screen rows (02.15 "Checks"). */
export const checksOf = (r: CompatResult) =>
  (
    [
      'TEMPERATURE',
      'CATEGORY_NOT_ALLOWED',
      'SECURE_ZONE',
      'FOOD_GRADE',
      'HAZARD',
      'SEGREGATION',
      'PURPOSE',
      'FIXED_BIN',
      'UNITS',
      'WEIGHT',
      'VOLUME',
      'FROZEN',
      'BLOCKED',
    ] as const
  ).map((key) => ({ key, ok: !r.reasons.includes(key) }));
