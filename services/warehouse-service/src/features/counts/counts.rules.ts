import { AppError, ConflictError, ErrorCode } from '@farmx/common/errors';

import type { StockStatus } from '../stock/index.js';

/** D-74 W13 cycle count rules (pure). */
export const COUNT_TYPES = ['BIN', 'RACK', 'ZONE', 'SKU', 'ABC'] as const;
export type CountType = (typeof COUNT_TYPES)[number];
export const COUNT_STATUSES = [
  'SCHEDULED',
  'FROZEN',
  'IN_PROGRESS',
  'VARIANCE',
  'RECOUNT',
  'PENDING_APPROVAL',
  'COMPLETED',
  'CANCELLED',
] as const;
export type CountStatus = (typeof COUNT_STATUSES)[number];
export const CLOSED: readonly CountStatus[] = ['COMPLETED', 'CANCELLED'];
export const FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY'] as const;
export type Frequency = (typeof FREQUENCIES)[number];
export const ABC_CLASSES = ['A', 'B', 'C'] as const;

/** Statuses a counter counts on the shelf (fulfilment-owned reserved / picked / packed are not lines). */
export const COUNTABLE: readonly StockStatus[] = ['AVAILABLE', 'QC_HOLD', 'QUARANTINED', 'DAMAGED', 'EXPIRED', 'RETURNED'];
/** A scope larger than this is split into several counts. */
export const MAX_BINS = 500;

export interface CountSettings {
  /** APPROVAL (Figma default): variance bins stay frozen until the adjustment is decided. */
  freezeUntil: 'APPROVAL' | 'SUBMIT';
  freezeMaxHours: number;
  maxRecounts: number;
}
export const COUNT_DEFAULTS: CountSettings = { freezeUntil: 'APPROVAL', freezeMaxHours: 8, maxRecounts: 2 };
export const SETTING_KEYS = { freezeUntil: 'count.freezeUntil', freezeMaxHours: 'count.freezeMaxHours', maxRecounts: 'count.maxRecounts' } as const;

export const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...details } });
export const unprocessable = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...details } });

export interface ShelfCols {
  available: number;
  reserved: number;
  qcHold: number;
  quarantined: number;
  damaged: number;
  expired: number;
  returned: number;
}

/** On-shelf system quantity of one position column (AVAILABLE includes reserved units still on the shelf). */
export function systemQtyOf(p: ShelfCols, status: StockStatus): number {
  switch (status) {
    case 'AVAILABLE':
      return p.available + p.reserved;
    case 'QC_HOLD':
      return p.qcHold;
    case 'QUARANTINED':
      return p.quarantined;
    case 'DAMAGED':
      return p.damaged;
    case 'EXPIRED':
      return p.expired;
    case 'RETURNED':
      return p.returned;
    default:
      return 0;
  }
}

export interface LineQty {
  systemQty: number;
  countedQty: number | null;
  recountQty: number | null;
}
/** The counted figure that decides (a recount replaces the first count). */
export const finalQty = (l: LineQty): number | null => l.recountQty ?? l.countedQty;
export const varianceOf = (l: LineQty): number => (finalQty(l) ?? 0) - l.systemQty;
export const variancePct = (l: LineQty): number | null =>
  l.systemQty > 0 ? Math.round((varianceOf(l) / l.systemQty) * 10_000) / 100 : finalQty(l) === null || finalQty(l) === 0 ? 0 : null;

/** Next run of a schedule strictly after `from` (same time of day; month end clamps). */
export function nextRun(from: Date, frequency: Frequency): Date {
  const d = new Date(from);
  if (frequency === 'DAILY') d.setUTCDate(d.getUTCDate() + 1);
  else if (frequency === 'WEEKLY') d.setUTCDate(d.getUTCDate() + 7);
  else {
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + 1);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
  }
  return d;
}

/** Bins with no variance after a submit / recount (their freeze is released). */
export function cleanBins(lines: readonly (LineQty & { binId: string })[], scope: readonly string[]): string[] {
  const dirty = new Set(lines.filter((l) => varianceOf(l) !== 0).map((l) => l.binId));
  return scope.filter((b) => !dirty.has(b));
}
