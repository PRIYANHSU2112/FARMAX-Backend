import { TIME_ZONE } from '../../middleware/http.js';
import type { ConsultationStatus } from './consultations.types.js';

/**
 * Pure consultation rules (no I/O; unit-tested): document numbers, money in paise, the farmer
 * cancel refund window, and the mapping of a constraint error raised inside a savepoint.
 */

const IST_YEAR = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric' });

/** The IST calendar year (counters restart on 1 Jan IST). */
export const istYear = (now: Date = new Date()): number => Number(IST_YEAR.format(now));

/** VC-26-0618 (4 digits minimum; grows past 9999). */
export const docNo = (kind: 'VC' | 'RX' | 'LT', year: number, n: number): string =>
  `${kind}-${String(year % 100).padStart(2, '0')}-${String(n).padStart(4, '0')}`;

/** "299.00" → 29900 (exact; the fee is a Decimal(14,2) string, never a float). */
export const paiseOf = (amount: string): number => {
  const m = /^(\d+)\.(\d{2})$/.exec(amount);
  if (m === null) throw new Error(`not a money string: ${amount}`);
  return Number(m[1]) * 100 + Number(m[2]);
};

/**
 * Refund of a farmer cancel (D-63): nothing was paid in HOLD / PENDING_PAYMENT (an open intent
 * is cancelled instead); WAITING / ASSIGNED (instant, no vet started) → full; BOOKED → full when
 * at least `fullRefundMinutes` before the slot, otherwise none.
 */
export const farmerCancelRefund = (input: {
  status: ConsultationStatus;
  slotStart: Date | null;
  now: Date;
  fullRefundMinutes: number;
  fee: string;
}): string | null => {
  switch (input.status) {
    case 'WAITING':
    case 'ASSIGNED':
      return input.fee;
    case 'BOOKED':
      return input.slotStart !== null &&
        input.slotStart.getTime() - input.now.getTime() >= input.fullRefundMinutes * 60_000
        ? input.fee
        : null;
    default:
      return null;
  }
};

/** Statuses farmers / vets are told about (vet.consultation_status_changed.v1). */
export const NOTIFY_STATUSES: ReadonlySet<ConsultationStatus> = new Set([
  'BOOKED',
  'WAITING',
  'ASSIGNED',
  'IN_PROGRESS',
  'COMPLETED',
  'PAYMENT_FAILED',
  'TIMED_OUT',
  'CANCELLED_BY_FARMER',
  'CANCELLED_BY_VET',
  'NO_SHOW_FARMER',
  'NO_SHOW_VET',
]);

/** Error text incl. causes / driver meta (Prisma 7 adapter errors do not name the constraint on top). */
const errorText = (v: unknown, depth = 0): string => {
  if (v === null || v === undefined || depth > 4) return '';
  if (v instanceof Error) {
    const e = v as Error & { cause?: unknown; meta?: unknown; code?: string };
    return [
      e.message,
      e.code ?? '',
      errorText(e.meta, depth + 1),
      errorText(e.cause, depth + 1),
    ].join(' ');
  }
  try {
    return JSON.stringify(v);
  } catch {
    return '';
  }
};

export type Violation = { kind: 'EXCLUSION' } | { kind: 'UNIQUE'; text: string };

/**
 * Which constraint a write in a SAVEPOINT hit (D-63 #19): 23P01 / the no-overlap constraint →
 * EXCLUSION; 23505 / P2002 → UNIQUE (the caller branches on the constraint name or the fields in
 * `text`, which differ per call site). Anything else → null (rethrow).
 */
export const violationOf = (err: unknown): Violation | null => {
  const text = errorText(err);
  if (/23P01|exclusion constraint|consultations_no_overlap/i.test(text))
    return { kind: 'EXCLUSION' };
  if (/23505|P2002|unique constraint|duplicate key/i.test(text)) return { kind: 'UNIQUE', text };
  return null;
};

const IST_TIME = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** IST wall clock "HH:MM" of an instant (slot chip text). */
export const istTimeOf = (at: Date): string => IST_TIME.format(at);

/**
 * Instant queue estimate (minutes): a free vet accepts within the assign window; beyond the vets
 * online, every extra "round" of requests adds one session. null when nobody is online.
 */
export const waitMinutesOf = (
  waiting: number,
  online: number | null,
  s: { assignStartMinutes: number; instantSlotMinutes: number },
): number | null => {
  if (online === null || online <= 0) return null;
  if (waiting < online) return s.assignStartMinutes;
  return Math.ceil((waiting + 1 - online) / online) * s.instantSlotMinutes + s.assignStartMinutes;
};
