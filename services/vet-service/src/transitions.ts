import type { TransitionTable } from './adapters/transitions.js';
import { APPLICATION_TRANSITIONS, INVITE_TRANSITIONS } from './features/applications/index.js';
import { FOLLOW_UP_TRANSITIONS } from './features/clinical/index.js';
import { CONSULTATION_TRANSITIONS } from './features/consultations/index.js';
import { DISPENSE_TRANSITIONS } from './features/dispensing/index.js';
import { FLOCK_TRANSITIONS, SHED_TRANSITIONS } from './features/flocks/index.js';
import { LAB_BOOKING_TRANSITIONS } from './features/labs/index.js';
import { OUTSIDE_RX_TRANSITIONS, RX_TRANSITIONS } from './features/prescriptions/index.js';
import { REPEAT_CYCLE_TRANSITIONS, REPEAT_PLAN_TRANSITIONS } from './features/repeats/index.js';
import { VET_TRANSITIONS } from './features/vets/index.js';

/**
 * Every state machine of vet-service, in one list: the migration seeds `vet_state_transitions`
 * from it (`pnpm --filter @farmx/vet-service transitions:sql`) and a DB test asserts the table
 * equals it, both ways. Add each new entity here in the phase that builds it.
 */
export const ALL_TRANSITIONS: readonly TransitionTable[] = [
  SHED_TRANSITIONS,
  FLOCK_TRANSITIONS,
  VET_TRANSITIONS,
  APPLICATION_TRANSITIONS,
  INVITE_TRANSITIONS,
  CONSULTATION_TRANSITIONS,
  FOLLOW_UP_TRANSITIONS,
  RX_TRANSITIONS,
  OUTSIDE_RX_TRANSITIONS,
  DISPENSE_TRANSITIONS,
  REPEAT_PLAN_TRANSITIONS,
  REPEAT_CYCLE_TRANSITIONS,
  LAB_BOOKING_TRANSITIONS,
];
