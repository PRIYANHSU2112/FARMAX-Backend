import { defineTransitions } from '../../adapters/transitions.js';

/** Enum value lists of the clinical feature (same order as the Prisma enums; drift-tested). */
export const FOLLOW_UP_TYPES = ['FIELD_VISIT', 'REVIEW_CONSULT', 'LAB'] as const;
export type FollowUpType = (typeof FOLLOW_UP_TYPES)[number];

export const FOLLOW_UP_STATUSES = ['CONDITIONAL', 'CONFIRMED', 'NOT_NEEDED', 'DONE'] as const;
export type FollowUpStatus = (typeof FOLLOW_UP_STATUSES)[number];

/** Follow-up state machine: a conditional plan is confirmed, dropped or done. */
export const FOLLOW_UP_TRANSITIONS = defineTransitions<FollowUpStatus>('follow_up', [
  { from: 'CONDITIONAL', to: 'CONFIRMED' },
  { from: 'CONDITIONAL', to: 'NOT_NEEDED' },
  { from: 'CONDITIONAL', to: 'DONE' },
  { from: 'CONFIRMED', to: 'DONE' },
  { from: 'CONFIRMED', to: 'NOT_NEEDED' },
]);

export interface NotesInput {
  history?: string | null;
  observations?: string | null;
  provisionalDiagnosis?: string | null;
  differentials?: string[];
  advice?: string | null;
}

export interface FollowUpInput {
  type: FollowUpType;
  status: 'CONDITIONAL' | 'CONFIRMED';
  dueDate?: string;
  condition?: string;
  note?: string;
  labTestName?: string;
}

export interface FollowUpListQuery {
  status?: FollowUpStatus;
  type?: FollowUpType;
  vetId?: string;
  farmId?: string;
  cursor?: string;
  limit: number;
}
