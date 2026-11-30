import type { ConsultMode } from '../../adapters/modes.js';

/**
 * Enum value lists of the consultations feature (same order as the Prisma enums; the enum drift
 * test compares them, because only repositories may import the generated client).
 */
export const CONSULTATION_STATUSES = [
  'HOLD',
  'PENDING_PAYMENT',
  'BOOKED',
  'WAITING',
  'ASSIGNED',
  'IN_PROGRESS',
  'COMPLETED',
  'EXPIRED',
  'PAYMENT_FAILED',
  'TIMED_OUT',
  'CANCELLED_BY_FARMER',
  'CANCELLED_BY_VET',
  'NO_SHOW_FARMER',
  'NO_SHOW_VET',
] as const;
export type ConsultationStatus = (typeof CONSULTATION_STATUSES)[number];

export const BOOKING_TYPES = ['SCHEDULED', 'INSTANT'] as const;
export type BookingType = (typeof BOOKING_TYPES)[number];

export const CONSENT_TYPES = ['PURCHASES_AND_RX', 'RX_HISTORY'] as const;
export type ConsentType = (typeof CONSENT_TYPES)[number];

export const CONSULT_REFUND_STATUSES = ['REQUESTED', 'PROCESSED', 'FAILED'] as const;

export const CONSULT_EVENT_TYPES = [
  'CREATED',
  'STATUS_CHANGED',
  'PREPARED',
  'RESCHEDULED',
  'MODE_CHANGED',
  'REASSIGNED',
  'REFUND_REQUESTED',
  'REFUND_PROCESSED',
  'REFUND_FAILED',
  'PAYMENT_MISMATCH',
] as const;
export type ConsultEventType = (typeof CONSULT_EVENT_TYPES)[number];

export const ATTACHMENT_KINDS = ['IMAGE', 'VIDEO', 'PDF'] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

export const VET_DOC_KINDS = ['VC', 'RX', 'LT'] as const;
export type VetDocKind = (typeof VET_DOC_KINDS)[number];

/** Statuses inside the EXCLUDE constraint (they block the vet's time). */
export const SLOT_BLOCKING: readonly ConsultationStatus[] = [
  'HOLD',
  'PENDING_PAYMENT',
  'BOOKED',
  'ASSIGNED',
  'IN_PROGRESS',
];

/** A farmer's live consults (late-capture rebook check, "upcoming" list). */
export const OPEN_STATUSES: readonly ConsultationStatus[] = [
  'HOLD',
  'PENDING_PAYMENT',
  'BOOKED',
  'WAITING',
  'ASSIGNED',
  'IN_PROGRESS',
];

/** Paid and not yet finished: a cancel / timeout / no-show from here refunds. */
export const PAID_OPEN: readonly ConsultationStatus[] = ['BOOKED', 'WAITING', 'ASSIGNED'];

/** Booked work that an availability / leave edit must not orphan (→ 409 BOOKINGS_AFFECTED). */
export const PROTECTED_BOOKINGS: readonly ConsultationStatus[] = [
  'PENDING_PAYMENT',
  'BOOKED',
  'ASSIGNED',
  'IN_PROGRESS',
];

/** Context ids from "Ask a vet about this order", "Book a technical call", "Ask for Review". */
export interface ConsultContext {
  orderId?: string;
  consignmentNo?: string;
  variantId?: string;
  batchNo?: string;
  rxId?: string;
  repeatPlanId?: string;
}

export interface HoldInput {
  farmId: string;
  /** null = "Any vet" (the server tries the best 5 for that slot). */
  vetId: string | null;
  mode: ConsultMode;
  flockId?: string;
  slotStart: string;
  whatsappReminder: boolean;
  context?: ConsultContext;
  /** "Any vet" ranking hints (chips). */
  language?: string;
  speciality?: string;
}

export interface PrepareInput {
  observation?: string | null;
  /** media-service receipts (purpose vet_clinical); replaces the current set. */
  attachments?: string[];
  sharePurchasesAndRx: boolean;
}

export interface InstantInput {
  farmId: string;
  mode: ConsultMode;
  flockId?: string;
  question?: string;
  context?: ConsultContext;
  shareRxHistory: boolean;
  whatsappReminder: boolean;
}

export interface MyListQuery {
  scope: 'UPCOMING' | 'PAST' | 'ALL';
  farmId?: string;
  cursor?: string;
  limit: number;
}

export interface DoctorListQuery {
  date?: string;
  status?: ConsultationStatus;
  cursor?: string;
  limit: number;
}

export interface AdminListQuery {
  status?: ConsultationStatus;
  vetId?: string;
  farmId?: string;
  from?: string;
  to?: string;
  cursor?: string;
  limit: number;
}

/** Why a refund was decided (part of the payment-service sourceRef). */
export type RefundReason =
  | 'FARMER_CANCEL'
  | 'VET_CANCEL'
  | 'TIMED_OUT'
  | 'NO_SHOW_VET'
  | 'LATE_CAPTURE'
  | 'AMOUNT_MISMATCH'
  | 'ORPHAN_PAYMENT';
