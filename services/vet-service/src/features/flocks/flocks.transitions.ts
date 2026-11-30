import { defineTransitions } from '../../adapters/transitions.js';
import type { FlockStatus, ShedStatus } from './flocks.types.js';

/** Shed: ACTIVE ⇄ INACTIVE → ARCHIVED (terminal; refused while a flock is placed). */
export const SHED_TRANSITIONS = defineTransitions<ShedStatus>('shed', [
  { from: 'ACTIVE', to: 'INACTIVE' },
  { from: 'INACTIVE', to: 'ACTIVE' },
  { from: 'ACTIVE', to: 'ARCHIVED' },
  { from: 'INACTIVE', to: 'ARCHIVED' },
]);

/** Flock: ACTIVE → DEPLETED | SOLD | CLOSED (all terminal; a closed flock takes no adjustments). */
export const FLOCK_TRANSITIONS = defineTransitions<FlockStatus>('flock', [
  { from: 'ACTIVE', to: 'DEPLETED' },
  { from: 'ACTIVE', to: 'SOLD' },
  { from: 'ACTIVE', to: 'CLOSED' },
]);
