import { defineTransitions } from '../../adapters/transitions.js';

/** Enum value lists of the repeats feature (same order as the Prisma enums; drift-tested). */
export const REPEAT_PLAN_STATUSES = [
  'ACTIVE',
  'PAUSED',
  'CANCELLING',
  'ENDED',
  'CANCELLED',
  'REVIEW_REQUIRED',
] as const;
export type RepeatPlanStatus = (typeof REPEAT_PLAN_STATUSES)[number];
export const REPEAT_CYCLE_STATUSES = [
  'SCHEDULED',
  'ORDER_CREATED',
  'PAID',
  'DELIVERED',
  'SKIPPED',
  'CANCELLED',
] as const;
export type RepeatCycleStatus = (typeof REPEAT_CYCLE_STATUSES)[number];

/** Auto-repeat plan: cancel goes through CANCELLING (no new cycle orders, #25); the last cycle asks for a review. */
export const REPEAT_PLAN_TRANSITIONS = defineTransitions<RepeatPlanStatus>('repeat_plan', [
  { from: 'ACTIVE', to: 'PAUSED' },
  { from: 'PAUSED', to: 'ACTIVE' },
  { from: 'ACTIVE', to: 'CANCELLING' },
  { from: 'PAUSED', to: 'CANCELLING' },
  { from: 'REVIEW_REQUIRED', to: 'CANCELLING' },
  { from: 'CANCELLING', to: 'CANCELLED' },
  { from: 'ACTIVE', to: 'REVIEW_REQUIRED' },
  { from: 'REVIEW_REQUIRED', to: 'ENDED' },
  { from: 'ACTIVE', to: 'ENDED' },
]);

/** One delivery of a plan: paid by the farmer before the cut-off, or skipped (no penalty). */
export const REPEAT_CYCLE_TRANSITIONS = defineTransitions<RepeatCycleStatus>('repeat_cycle', [
  { from: 'SCHEDULED', to: 'ORDER_CREATED' },
  { from: 'SCHEDULED', to: 'SKIPPED' },
  { from: 'SCHEDULED', to: 'CANCELLED' },
  { from: 'ORDER_CREATED', to: 'PAID' },
  { from: 'ORDER_CREATED', to: 'SKIPPED' },
  { from: 'ORDER_CREATED', to: 'CANCELLED' },
  { from: 'PAID', to: 'DELIVERED' },
]);

export interface RepeatListQuery {
  status?: RepeatPlanStatus;
  farmId?: string;
  vetId?: string;
  cursor?: string;
  limit: number;
}
