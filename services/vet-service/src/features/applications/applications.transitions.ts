import { defineTransitions } from '../../adapters/transitions.js';
import type { ApplicationStatus } from './applications.types.js';

/** Freelance application: SUBMITTED → APPROVED | REJECTED (both terminal). */
export const APPLICATION_TRANSITIONS = defineTransitions<ApplicationStatus>('vet_application', [
  { from: 'SUBMITTED', to: 'APPROVED' },
  { from: 'SUBMITTED', to: 'REJECTED' },
]);
