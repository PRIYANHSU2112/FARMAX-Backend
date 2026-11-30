import type {
  EventEnvelope,
  VetChatMessageUnreadV1,
  VetConsultationReminderV1,
  VetConsultationStatusChangedV1,
  VetLabBookingStatusChangedV1,
  VetNotesReminderV1,
  VetPrescriptionIssuedV1,
  VetRepeatCycleDueV1,
  VetRxReminderV1,
} from '@farmx/infra/events';

import type { NotificationDraft } from '../notifications/index.js';
import type { Rule } from './events.rules.js';

/**
 * vet-service events → notifications (D-63): ids, document numbers and statuses only, never clinical
 * text. Farmers get them in the customer app, vets in the staff console. WhatsApp reminders are
 * Future (push / in-app now). Dedupe keys are business keys, so a redelivered event never notifies
 * twice; a consult that is booked again on another slot notifies again.
 */
interface Entity {
  type:
    | 'vet_consultation'
    | 'vet_prescription'
    | 'vet_conversation'
    | 'vet_repeat_plan'
    | 'vet_lab_booking';
  id: string;
  data?: Record<string, string>;
}

const draft = (
  event: EventEnvelope,
  app: 'CUSTOMER' | 'ADMIN',
  audience: NotificationDraft['audience'],
  entity: Entity,
  d: Pick<NotificationDraft, 'dedupeKey' | 'templateKey' | 'vars'> &
    Partial<Pick<NotificationDraft, 'priority'>>,
): NotificationDraft => ({
  source: 'event',
  sourceEventId: event.id,
  category: app === 'CUSTOMER' ? 'ACCOUNT' : 'SYSTEM',
  priority: 'NORMAL',
  channels: ['PUSH'],
  ...d,
  app,
  audience,
  entityType: entity.type,
  entityId: entity.id,
  data: { entityType: entity.type, entityId: entity.id, ...entity.data },
});

const user = (id: string): NotificationDraft['audience'] => ({ kind: 'users', userIds: [id] });

/** Consultation statuses the farmer hears about (the rest are visible in the app). */
const CONSULT_TEMPLATES: Readonly<Record<string, { key: string; priority?: 'HIGH' }>> = {
  BOOKED: { key: 'vet.consult_booked' },
  ASSIGNED: { key: 'vet.consult_assigned', priority: 'HIGH' },
  COMPLETED: { key: 'vet.consult_completed' },
  CANCELLED_BY_VET: { key: 'vet.consult_cancelled', priority: 'HIGH' },
  NO_SHOW_VET: { key: 'vet.consult_no_show', priority: 'HIGH' },
  TIMED_OUT: { key: 'vet.consult_timed_out' },
  PAYMENT_FAILED: { key: 'vet.consult_payment_failed' },
};

/** Lab statuses the farmer hears about; their own actions are skipped. */
const LAB_TEMPLATES: Readonly<Record<string, { key: string; priority?: 'HIGH' }>> = {
  AWAITING_FARMER_CONSENT: { key: 'vet.lab_consent', priority: 'HIGH' },
  PICKUP_SCHEDULED: { key: 'vet.lab_scheduled' },
  SAMPLE_REJECTED: { key: 'vet.lab_sample_rejected', priority: 'HIGH' },
  RESULT_READY: { key: 'vet.lab_result_ready', priority: 'HIGH' },
  PAYMENT_FAILED: { key: 'vet.lab_payment_failed' },
  CANCELLED: { key: 'vet.lab_cancelled' },
  DECLINED: { key: 'vet.lab_consent_expired' },
};

export const VET_RULES: Readonly<Record<string, Rule>> = {
  'vet.consultation_status_changed.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as VetConsultationStatusChangedV1;
      const t = CONSULT_TEMPLATES[d.to];
      if (t === undefined) return [];
      // ASSIGNED can repeat (re-queue); a rescheduled BOOKED carries its new slot.
      const once = d.to === 'ASSIGNED' ? event.id : (d.slotStart ?? '');
      return [
        draft(
          event,
          'CUSTOMER',
          user(d.farmerUserId),
          { type: 'vet_consultation', id: d.consultationId, data: { consultNo: d.consultNo } },
          {
            dedupeKey: `vet.consult:${d.consultationId}:${d.to}:${once}`,
            templateKey: t.key,
            vars: { consultNo: d.consultNo },
            ...(t.priority === undefined ? {} : { priority: t.priority }),
          },
        ),
      ];
    },
  },
  'vet.consultation_reminder.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as VetConsultationReminderV1;
      return [
        draft(
          event,
          'CUSTOMER',
          user(d.farmerUserId),
          { type: 'vet_consultation', id: d.consultationId, data: { consultNo: d.consultNo } },
          {
            dedupeKey: `vet.reminder:${d.consultationId}:${d.slotStart}`,
            templateKey: 'vet.consult_reminder',
            priority: 'HIGH',
            vars: { consultNo: d.consultNo, minutes: d.minutesBefore },
          },
        ),
      ];
    },
  },
  'vet.chat_message_unread.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as VetChatMessageUnreadV1;
      return [
        draft(
          event,
          d.role === 'VET' ? 'ADMIN' : 'CUSTOMER',
          user(d.userId),
          { type: 'vet_conversation', id: d.conversationId },
          {
            dedupeKey: `vet.chat:${d.conversationId}:${d.userId}:${String(d.lastSeq)}`,
            templateKey: 'vet.chat_unread',
            priority: 'HIGH',
            vars: { unread: d.unread },
          },
        ),
      ];
    },
  },
  /** 12 h / 20 h → the vet; 24 h → the vet desk (`vets.manage`). */
  'vet.notes_reminder.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as VetNotesReminderV1;
      const entity: Entity = { type: 'vet_consultation', id: d.consultationId };
      const key = `vet.notes:${d.consultationId}:${String(d.stage)}`;
      if (d.overdue)
        return [
          draft(event, 'ADMIN', { kind: 'permission', permission: 'vets.manage' }, entity, {
            dedupeKey: `${key}:desk`,
            templateKey: 'vet.notes_overdue',
            priority: 'HIGH',
            vars: { hours: d.hoursSinceEnd },
          }),
        ];
      if (d.vetUserId == null) return [];
      return [
        draft(event, 'ADMIN', user(d.vetUserId), entity, {
          dedupeKey: key,
          templateKey: 'vet.notes_reminder',
          vars: { hours: d.hoursSinceEnd },
        }),
      ];
    },
  },
  'vet.prescription_issued.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as VetPrescriptionIssuedV1;
      return [
        draft(
          event,
          'CUSTOMER',
          user(d.farmerUserId),
          { type: 'vet_prescription', id: d.rxId, data: { rxNo: d.rxNo } },
          {
            dedupeKey: `vet.rx_issued:${d.rxId}`,
            templateKey: 'vet.rx_issued',
            priority: 'HIGH',
            vars: { rxNo: d.rxNo, items: d.itemCount },
          },
        ),
      ];
    },
  },
  'vet.rx_reminder.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as VetRxReminderV1;
      return [
        draft(
          event,
          'CUSTOMER',
          user(d.farmerUserId),
          { type: 'vet_prescription', id: d.rxId, data: { rxNo: d.rxNo } },
          {
            dedupeKey: `vet.rx_reminder:${d.rxId}:${String(d.stage)}`,
            templateKey: 'vet.rx_reminder',
            vars: { rxNo: d.rxNo },
          },
        ),
      ];
    },
  },
  'vet.repeat_cycle_due.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as VetRepeatCycleDueV1;
      return [
        draft(
          event,
          'CUSTOMER',
          user(d.farmerUserId),
          { type: 'vet_repeat_plan', id: d.planId, data: { cycleId: d.cycleId } },
          {
            dedupeKey: `vet.repeat_cycle:${d.cycleId}`,
            templateKey: 'vet.repeat_cycle_due',
            vars: { cycleNo: d.cycleNo, dueOn: d.dueOn },
          },
        ),
      ];
    },
  },
  'vet.lab_booking_status_changed.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as VetLabBookingStatusChangedV1;
      const t = LAB_TEMPLATES[d.to];
      if (t === undefined || d.by === 'FARMER') return [];
      if (d.to === 'DECLINED' && d.reasonCode !== 'EXPIRED') return [];
      return [
        // event.id: a re-pickup schedules again, a vet may request again.
        draft(
          event,
          'CUSTOMER',
          user(d.farmerUserId),
          { type: 'vet_lab_booking', id: d.bookingId, data: { bookingNo: d.bookingNo } },
          {
            dedupeKey: `vet.lab:${d.bookingId}:${d.to}:${event.id}`,
            templateKey: t.key,
            vars: { bookingNo: d.bookingNo },
            ...(t.priority === undefined ? {} : { priority: t.priority }),
          },
        ),
      ];
    },
  },
};
