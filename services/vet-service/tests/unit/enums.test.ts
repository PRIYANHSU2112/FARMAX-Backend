import {
  AdjustmentSource,
  AttachmentKind,
  BirdType,
  BookingType,
  CallProvider,
  CallStatus,
  DoseUnit,
  FollowUpStatus,
  FollowUpType,
  OutsideRxStatus,
  RxFrequency,
  RxRoute,
  RxSource,
  RxStatus,
  RxWarningStatus,
  RxWarningType,
  ShareTokenKind,
  ChatRole,
  ConsentType,
  ConsultEventType,
  ConsultMode,
  ConsultRefundStatus,
  ConsultationStatus,
  FlockAdjustmentType,
  FlockStatus,
  MessageKind,
  OutboxTarget,
  ShedHousing,
  ShedStatus,
  SystemCardType,
  VetApplicationStatus,
  VetDocKind,
  VetDocumentType,
  VetKind,
  VetOptionKind,
  VetServiceType,
  VetStatus,
  DispenseExceptionType,
  DispenseStatus,
  RxLineRefundStatus,
  RepeatCycleStatus,
  RepeatPlanStatus,
  LabBookingStatus,
  LabRequestedBy,
  LabResultStatus,
  LabResultTemplate,
  SampleType,
} from '@farmx/database/client';
import { describe, expect, it } from 'vitest';

import { CONSULT_MODES } from '../../src/adapters/modes.js';
import {
  DISPENSE_EXCEPTION_TYPES,
  DISPENSE_STATUSES,
  RX_LINE_REFUND_STATUSES,
} from '../../src/features/dispensing/dispensing.types.js';
import {
  REPEAT_CYCLE_STATUSES,
  REPEAT_PLAN_STATUSES,
} from '../../src/features/repeats/repeats.types.js';
import {
  LAB_BOOKING_STATUSES,
  LAB_REQUESTED_BY,
  LAB_RESULT_STATUSES,
  LAB_RESULT_TEMPLATES,
  SAMPLE_TYPES,
} from '../../src/features/labs/labs.types.js';
import { APPLICATION_STATUSES } from '../../src/features/applications/applications.types.js';
import { CALL_PROVIDERS, CALL_STATUSES } from '../../src/features/calls/calls.types.js';
import {
  CHAT_ROLES,
  MESSAGE_KINDS,
  OUTBOX_TARGETS,
  SYSTEM_CARD_TYPES,
} from '../../src/features/chat/chat.types.js';
import { FOLLOW_UP_STATUSES, FOLLOW_UP_TYPES } from '../../src/features/clinical/clinical.types.js';
import {
  DOSE_UNITS,
  OUTSIDE_RX_STATUSES,
  RX_FREQUENCIES,
  RX_ROUTES,
  RX_SOURCES,
  RX_STATUSES,
  RX_WARNING_STATUSES,
  RX_WARNING_TYPES,
  SHARE_TOKEN_KINDS,
} from '../../src/features/prescriptions/prescriptions.types.js';
import {
  ATTACHMENT_KINDS,
  BOOKING_TYPES,
  CONSENT_TYPES,
  CONSULT_EVENT_TYPES,
  CONSULT_REFUND_STATUSES,
  CONSULTATION_STATUSES,
  VET_DOC_KINDS,
} from '../../src/features/consultations/consultations.types.js';
import {
  ADJUSTMENT_SOURCES,
  ADJUSTMENT_TYPES,
  BIRD_TYPES,
  FLOCK_STATUSES,
  SHED_HOUSINGS,
  SHED_STATUSES,
} from '../../src/features/flocks/flocks.types.js';
import { OPTION_KINDS } from '../../src/features/options/options.types.js';
import {
  VET_DOCUMENT_TYPES,
  VET_KINDS,
  VET_SERVICE_TYPES,
  VET_STATUSES,
} from '../../src/features/vets/vets.types.js';

/** Joi lists (validation may not import the DB client) must equal the Prisma enums exactly. */
describe('enum drift: API value lists == Prisma enums', () => {
  it.each([
    ['ShedHousing', SHED_HOUSINGS, ShedHousing],
    ['ShedStatus', SHED_STATUSES, ShedStatus],
    ['BirdType', BIRD_TYPES, BirdType],
    ['FlockStatus', FLOCK_STATUSES, FlockStatus],
    ['FlockAdjustmentType', ADJUSTMENT_TYPES, FlockAdjustmentType],
    ['AdjustmentSource', ADJUSTMENT_SOURCES, AdjustmentSource],
    ['ConsultMode', CONSULT_MODES, ConsultMode],
    ['VetKind', VET_KINDS, VetKind],
    ['VetStatus', VET_STATUSES, VetStatus],
    ['VetServiceType', VET_SERVICE_TYPES, VetServiceType],
    ['VetDocumentType', VET_DOCUMENT_TYPES, VetDocumentType],
    ['VetOptionKind', OPTION_KINDS, VetOptionKind],
    ['VetApplicationStatus', APPLICATION_STATUSES, VetApplicationStatus],
    ['ConsultationStatus', CONSULTATION_STATUSES, ConsultationStatus],
    ['BookingType', BOOKING_TYPES, BookingType],
    ['ConsentType', CONSENT_TYPES, ConsentType],
    ['ConsultRefundStatus', CONSULT_REFUND_STATUSES, ConsultRefundStatus],
    ['ConsultEventType', CONSULT_EVENT_TYPES, ConsultEventType],
    ['AttachmentKind', ATTACHMENT_KINDS, AttachmentKind],
    ['VetDocKind', VET_DOC_KINDS, VetDocKind],
    ['CallProvider', CALL_PROVIDERS, CallProvider],
    ['CallStatus', CALL_STATUSES, CallStatus],
    ['MessageKind', MESSAGE_KINDS, MessageKind],
    ['SystemCardType', SYSTEM_CARD_TYPES, SystemCardType],
    ['ChatRole', CHAT_ROLES, ChatRole],
    ['OutboxTarget', OUTBOX_TARGETS, OutboxTarget],
    ['FollowUpType', FOLLOW_UP_TYPES, FollowUpType],
    ['FollowUpStatus', FOLLOW_UP_STATUSES, FollowUpStatus],
    ['RxStatus', RX_STATUSES, RxStatus],
    ['RxSource', RX_SOURCES, RxSource],
    ['RxRoute', RX_ROUTES, RxRoute],
    ['RxFrequency', RX_FREQUENCIES, RxFrequency],
    ['DoseUnit', DOSE_UNITS, DoseUnit],
    ['RxWarningType', RX_WARNING_TYPES, RxWarningType],
    ['RxWarningStatus', RX_WARNING_STATUSES, RxWarningStatus],
    ['OutsideRxStatus', OUTSIDE_RX_STATUSES, OutsideRxStatus],
    ['ShareTokenKind', SHARE_TOKEN_KINDS, ShareTokenKind],
    ['DispenseStatus', DISPENSE_STATUSES, DispenseStatus],
    ['DispenseExceptionType', DISPENSE_EXCEPTION_TYPES, DispenseExceptionType],
    ['RxLineRefundStatus', RX_LINE_REFUND_STATUSES, RxLineRefundStatus],
    ['RepeatPlanStatus', REPEAT_PLAN_STATUSES, RepeatPlanStatus],
    ['RepeatCycleStatus', REPEAT_CYCLE_STATUSES, RepeatCycleStatus],
    ['LabBookingStatus', LAB_BOOKING_STATUSES, LabBookingStatus],
    ['LabRequestedBy', LAB_REQUESTED_BY, LabRequestedBy],
    ['SampleType', SAMPLE_TYPES, SampleType],
    ['LabResultTemplate', LAB_RESULT_TEMPLATES, LabResultTemplate],
    ['LabResultStatus', LAB_RESULT_STATUSES, LabResultStatus],
  ] as const)('%s', (_name, list, prismaEnum) => {
    expect([...list].sort()).toEqual(Object.values(prismaEnum).sort());
  });
});
