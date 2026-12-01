import { defineTransitions } from '../../adapters/transitions.js';
import type { VetStatus } from './vets.types.js';

/**
 * Vet: ACTIVE ⇄ ON_LEAVE; ACTIVE / ON_LEAVE → BLOCKED (registration lapsed or admin);
 * → INACTIVE; back to ACTIVE needs a registration valid today (checked in the service).
 */
export const VET_TRANSITIONS = defineTransitions<VetStatus>('vet', [
  { from: 'ACTIVE', to: 'ON_LEAVE' },
  { from: 'ON_LEAVE', to: 'ACTIVE' },
  { from: 'ACTIVE', to: 'BLOCKED' },
  { from: 'ON_LEAVE', to: 'BLOCKED' },
  { from: 'BLOCKED', to: 'ACTIVE' },
  { from: 'ACTIVE', to: 'INACTIVE' },
  { from: 'ON_LEAVE', to: 'INACTIVE' },
  { from: 'BLOCKED', to: 'INACTIVE' },
  { from: 'INACTIVE', to: 'ACTIVE' },
]);
