import { defineTransitions } from '../../adapters/transitions.js';

/** Enum value lists of the dispensing feature (same order as the Prisma enums; drift-tested). */
export const DISPENSE_STATUSES = ['RESERVED', 'COMMITTED', 'RELEASED', 'REVERSED'] as const;
export type DispenseStatus = (typeof DISPENSE_STATUSES)[number];
/** Automatic line refund of an exception (OVER_REVERSAL has none). */
export const RX_LINE_REFUND_STATUSES = ['PENDING', 'REQUESTED', 'MANUAL'] as const;
export const DISPENSE_EXCEPTION_TYPES = [
  'OVER_CAP_LATE_COMMIT',
  'RX_TERMINAL',
  'OVER_REVERSAL',
] as const;
export type DispenseExceptionType = (typeof DISPENSE_EXCEPTION_TYPES)[number];

/**
 * Dispense state machine (D-63 #29 / #35 / #36): a reservation commits when the order is
 * confirmed or is released; a released row can still commit when a late payment lands
 * (`LATE_COMMIT`, cap re-checked); a fully reversed row is REVERSED.
 */
export const DISPENSE_TRANSITIONS = defineTransitions<DispenseStatus>('rx_dispense', [
  { from: 'RESERVED', to: 'COMMITTED' },
  { from: 'RESERVED', to: 'RELEASED' },
  { from: 'RELEASED', to: 'COMMITTED', systemOnly: 'LATE_COMMIT' },
  { from: 'COMMITTED', to: 'REVERSED' },
]);

export interface ReserveInput {
  checkoutRef: string;
  farmId: string;
  userId: string;
  ttlSeconds: number;
  lines: { rxId: string; rxItemId: string; variantId: string; packs: number }[];
}
