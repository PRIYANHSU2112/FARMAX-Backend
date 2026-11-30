import { defineTransitions } from '../../adapters/transitions.js';
import type { ConsultationStatus } from './consultations.types.js';

/**
 * Consultation state machine (D-63). Scheduled: HOLD → PENDING_PAYMENT → BOOKED → IN_PROGRESS →
 * COMPLETED. Instant: PENDING_PAYMENT → WAITING → ASSIGNED (slot set on accept) → IN_PROGRESS →
 * COMPLETED. Terminal states free the slot through the EXCLUDE `WHERE`. System-only edges:
 *  - LATE_CAPTURE: PAYMENT_FAILED → BOOKED (scheduled only; the capture consumer, #15 / #41);
 *  - ASSIGN_TIMEOUT: ASSIGNED → WAITING (the vet did not start; slots cleared, #39).
 */
export const CONSULTATION_TRANSITIONS = defineTransitions<ConsultationStatus>('consultation', [
  { from: 'HOLD', to: 'PENDING_PAYMENT' },
  { from: 'HOLD', to: 'EXPIRED' },
  { from: 'HOLD', to: 'CANCELLED_BY_FARMER' },
  { from: 'PENDING_PAYMENT', to: 'BOOKED' },
  { from: 'PENDING_PAYMENT', to: 'WAITING' },
  { from: 'PENDING_PAYMENT', to: 'PAYMENT_FAILED' },
  { from: 'PENDING_PAYMENT', to: 'CANCELLED_BY_FARMER' },
  { from: 'PENDING_PAYMENT', to: 'CANCELLED_BY_VET' },
  { from: 'PAYMENT_FAILED', to: 'BOOKED', systemOnly: 'LATE_CAPTURE' },
  { from: 'BOOKED', to: 'IN_PROGRESS' },
  { from: 'BOOKED', to: 'CANCELLED_BY_FARMER' },
  { from: 'BOOKED', to: 'CANCELLED_BY_VET' },
  { from: 'BOOKED', to: 'NO_SHOW_FARMER' },
  { from: 'BOOKED', to: 'NO_SHOW_VET' },
  { from: 'WAITING', to: 'ASSIGNED' },
  { from: 'WAITING', to: 'TIMED_OUT' },
  { from: 'WAITING', to: 'CANCELLED_BY_FARMER' },
  { from: 'WAITING', to: 'CANCELLED_BY_VET' },
  { from: 'ASSIGNED', to: 'IN_PROGRESS' },
  { from: 'ASSIGNED', to: 'WAITING', systemOnly: 'ASSIGN_TIMEOUT' },
  { from: 'ASSIGNED', to: 'NO_SHOW_VET' },
  { from: 'ASSIGNED', to: 'CANCELLED_BY_FARMER' },
  { from: 'ASSIGNED', to: 'CANCELLED_BY_VET' },
  { from: 'IN_PROGRESS', to: 'COMPLETED' },
  { from: 'IN_PROGRESS', to: 'NO_SHOW_FARMER' },
  { from: 'IN_PROGRESS', to: 'NO_SHOW_VET' },
]);
