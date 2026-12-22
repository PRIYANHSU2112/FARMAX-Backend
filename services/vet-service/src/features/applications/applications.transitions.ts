import { defineTransitions } from '../../adapters/transitions.js';
import type { ApplicationStatus, InviteStatus } from './applications.types.js';

/**
 * Application (D-81): DRAFT → SUBMITTED → UNDER_REVIEW (claimed) → NEEDS_CHANGES → SUBMITTED …;
 * staff decide from SUBMITTED / UNDER_REVIEW (NEEDS_CHANGES may still be rejected); the applicant
 * withdraws any open one. APPROVED, REJECTED and WITHDRAWN are terminal (re-applying makes a new
 * row, so every past application stays visible).
 */
export const APPLICATION_TRANSITIONS = defineTransitions<ApplicationStatus>('vet_application', [
  { from: 'DRAFT', to: 'SUBMITTED' },
  { from: 'DRAFT', to: 'WITHDRAWN' },
  { from: 'SUBMITTED', to: 'UNDER_REVIEW' },
  { from: 'SUBMITTED', to: 'NEEDS_CHANGES' },
  { from: 'SUBMITTED', to: 'APPROVED' },
  { from: 'SUBMITTED', to: 'REJECTED' },
  { from: 'SUBMITTED', to: 'WITHDRAWN' },
  { from: 'UNDER_REVIEW', to: 'NEEDS_CHANGES' },
  { from: 'UNDER_REVIEW', to: 'APPROVED' },
  { from: 'UNDER_REVIEW', to: 'REJECTED' },
  { from: 'UNDER_REVIEW', to: 'WITHDRAWN' },
  { from: 'NEEDS_CHANGES', to: 'SUBMITTED' },
  { from: 'NEEDS_CHANGES', to: 'REJECTED' },
  { from: 'NEEDS_CHANGES', to: 'WITHDRAWN' },
]);

/** Invite (D-81): PENDING → ACCEPTED (by the account of that phone) | REVOKED | EXPIRED. */
export const INVITE_TRANSITIONS = defineTransitions<InviteStatus>('vet_invite', [
  { from: 'PENDING', to: 'ACCEPTED' },
  { from: 'PENDING', to: 'REVOKED' },
  { from: 'PENDING', to: 'EXPIRED', systemOnly: 'EXPIRY' },
]);
