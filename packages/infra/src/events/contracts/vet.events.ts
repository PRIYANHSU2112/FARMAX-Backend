/**
 * Event contracts PUBLISHED by vet-service (D-63). Producer-owned, docs/event-contracts.md.
 * Ids, codes and statuses only: never names, phones or clinical text.
 * Consumers:
 *  - payment-service: `refund_requested` (refund of a captured VET_SERVICE payment; sourceRef dedups).
 *  - notification-service: every event except `refund_requested` (push / in-app; D-63).
 */
import type { EventEnvelope } from '../envelope.js';
import type { VetPaymentReferenceType } from './payment.events.js';

export const VET_EVENT_SOURCE = 'vet-service';

export const VET_EVENTS = {
  refundRequested: 'vet.refund_requested.v1',
  consultationStatusChanged: 'vet.consultation_status_changed.v1',
  consultationReminder: 'vet.consultation_reminder.v1',
  chatMessageUnread: 'vet.chat_message_unread.v1',
  notesReminder: 'vet.notes_reminder.v1',
  prescriptionIssued: 'vet.prescription_issued.v1',
  rxReminder: 'vet.rx_reminder.v1',
  repeatCycleDue: 'vet.repeat_cycle_due.v1',
  labBookingStatusChanged: 'vet.lab_booking_status_changed.v1',
  applicationSubmitted: 'vet.application_submitted.v1',
  applicationDecided: 'vet.application_decided.v1',
  registrationExpiring: 'vet.registration_expiring.v1',
  rtcSessionChanged: 'vet.rtc_session_changed.v1',
} as const;

export type VetEventType = (typeof VET_EVENTS)[keyof typeof VET_EVENTS];

/**
 * Refund a captured VET_SERVICE payment (decided by vet-service at a terminal state). `sourceRef`
 * is unique per decision (`consult:<id>:<reason>`), so a redelivered event never refunds twice.
 * The outcome comes back as payment.vet_service_refunded.v1.
 */
export interface VetRefundRequestedV1 {
  sourceRef: string;
  paymentId: string;
  referenceType: VetPaymentReferenceType;
  referenceId: string;
  amountPaise: number;
  reason: string;
  /** null = system decision (timeout, no-show, late capture). */
  requestedBy: string | null;
}

/** A consultation changed status (booked, assigned, cancelled, completed, no-show …). */
export interface VetConsultationStatusChangedV1 {
  consultationId: string;
  consultNo: string;
  farmId: string;
  farmerUserId: string;
  vetId: string | null;
  bookingType: 'SCHEDULED' | 'INSTANT';
  mode: 'VOICE' | 'CHAT' | 'VIDEO';
  from: string;
  to: string;
  slotStart: string | null;
  reason: string | null;
  /** D-76 (additive): the product the consult is about (`context.variantId`); null / absent = none. */
  variantId?: string | null;
}

/** T-minus reminder of a booked consultation (push now; WhatsApp when the farmer opted in). */
export interface VetConsultationReminderV1 {
  consultationId: string;
  consultNo: string;
  farmerUserId: string;
  vetId: string;
  slotStart: string;
  mode: 'VOICE' | 'CHAT' | 'VIDEO';
  minutesBefore: number;
  whatsapp: boolean;
}

/** Offline push: N chat messages not delivered to this user ~20 s after they arrived (collapsed). */
export interface VetChatMessageUnreadV1 {
  conversationId: string;
  userId: string;
  role: 'FARMER' | 'VET';
  unread: number;
  lastSeq: number;
  /** D-81, VET role only: VET = FarmX Vet app, INTERNAL = web doctor panel. Absent = INTERNAL. */
  recipientApp?: 'VET' | 'INTERNAL';
}

/** The vet has not finalized consultation notes (12 h / 20 h reminders; 24 h = overdue, admin). */
export interface VetNotesReminderV1 {
  consultationId: string;
  vetId: string;
  /** The vet's staff user (null = not linked). Absent on events published before 2026-11-29. */
  vetUserId?: string | null;
  /** D-81: which app gets the vet reminder (absent = INTERNAL, the web doctor panel). */
  recipientApp?: 'VET' | 'INTERNAL';
  stage: number;
  overdue: boolean;
  hoursSinceEnd: number;
}

/** A prescription was issued (signed): the farmer is told; reminders follow if it is not bought. */
export interface VetPrescriptionIssuedV1 {
  rxId: string;
  rxNo: string;
  farmId: string;
  farmerUserId: string;
  vetId: string;
  consultationId: string | null;
  itemCount: number;
  isAntimicrobial: boolean;
  validTill: string;
}

/** An issued Rx was not bought: reminder stage 1 (6 h), 2 (24 h), 3 (48 h). */
export interface VetRxReminderV1 {
  rxId: string;
  rxNo: string;
  farmId: string;
  farmerUserId: string;
  stage: number;
}

/** An auto-repeat cycle is open for payment (from 3 days before it is due). */
export interface VetRepeatCycleDueV1 {
  planId: string;
  cycleId: string;
  cycleNo: number;
  rxId: string;
  farmerUserId: string;
  dueOn: string;
  cutoffAt: string;
}

/** A lab booking changed status (consent needed, pickup scheduled, rejected, result ready, ended). */
export interface VetLabBookingStatusChangedV1 {
  bookingId: string;
  bookingNo: string;
  farmId: string;
  farmerUserId: string;
  vetId: string | null;
  from: string | null;
  to: string;
  /** System reasons are codes (EXPIRED, PAYMENT_TIMEOUT); free text never travels. */
  reasonCode: string | null;
  /** Who caused it: the farmer is not told about their own action. */
  by: 'FARMER' | 'STAFF' | 'SYSTEM';
}

/** D-81: a vet application was submitted or resubmitted (staff review queue alert). */
export interface VetApplicationSubmittedV1 {
  applicationId: string;
  applicantUserId: string;
  source: 'FARMER_APP' | 'VET_APP';
  /** true = a resubmit after NEEDS_CHANGES. */
  resubmitted: boolean;
}

/**
 * D-81: staff answered an application (push to the applicant's app). APPROVED carries the vet
 * profile; NEEDS_CHANGES / REJECTED notes stay in vet-service (free text never travels).
 */
export interface VetApplicationDecidedV1 {
  applicationId: string;
  applicantUserId: string;
  source: 'FARMER_APP' | 'VET_APP';
  status: 'APPROVED' | 'REJECTED' | 'NEEDS_CHANGES';
  vetId: string | null;
}

/** D-81: a vet's council registration ends in `daysLeft` days (30, 7, 1); push to the vet. */
export interface VetRegistrationExpiringV1 {
  vetId: string;
  userId: string;
  /** Which app gets the push: VET = FarmX Vet app, INTERNAL = web doctor panel (ADMIN app). */
  recipientApp: 'VET' | 'INTERNAL';
  validTill: string;
  daysLeft: number;
}

/**
 * D-81 P4: an in-app call ended (ENDED, MISSED, DECLINED, BUSY, CANCELLED, FAILED). Notification
 * rules tell the callee about a MISSED call; `calleeApp` picks the app (VET, INTERNAL = web doctor
 * panel, CUSTOMER = farmer app).
 */
export interface VetRtcSessionChangedV1 {
  sessionId: string;
  consultationId: string;
  farmId: string;
  vetId: string | null;
  mode: 'VOICE' | 'VIDEO';
  status: 'ENDED' | 'MISSED' | 'DECLINED' | 'BUSY' | 'CANCELLED' | 'FAILED';
  callerUserId: string;
  callerRole: 'FARMER' | 'VET';
  calleeUserId: string;
  calleeApp: 'VET' | 'INTERNAL' | 'CUSTOMER';
  connectedSec: number;
  endedAt: string;
}

export interface VetEventMap {
  'vet.refund_requested.v1': VetRefundRequestedV1;
  'vet.consultation_status_changed.v1': VetConsultationStatusChangedV1;
  'vet.consultation_reminder.v1': VetConsultationReminderV1;
  'vet.chat_message_unread.v1': VetChatMessageUnreadV1;
  'vet.notes_reminder.v1': VetNotesReminderV1;
  'vet.prescription_issued.v1': VetPrescriptionIssuedV1;
  'vet.rx_reminder.v1': VetRxReminderV1;
  'vet.repeat_cycle_due.v1': VetRepeatCycleDueV1;
  'vet.lab_booking_status_changed.v1': VetLabBookingStatusChangedV1;
  'vet.application_submitted.v1': VetApplicationSubmittedV1;
  'vet.application_decided.v1': VetApplicationDecidedV1;
  'vet.registration_expiring.v1': VetRegistrationExpiringV1;
  'vet.rtc_session_changed.v1': VetRtcSessionChangedV1;
}

export type VetEvent<T extends VetEventType = VetEventType> = EventEnvelope<T, VetEventMap[T]>;
