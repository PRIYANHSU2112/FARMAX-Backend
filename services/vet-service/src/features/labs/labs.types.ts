import { defineTransitions } from '../../adapters/transitions.js';

/** Enum value lists of the labs feature (same order as the Prisma enums; drift-tested). */
export const LAB_BOOKING_STATUSES = [
  'AWAITING_FARMER_CONSENT',
  'PENDING_PAYMENT',
  'PICKUP_SCHEDULED',
  'SAMPLE_COLLECTED',
  'AT_LAB',
  'TESTING',
  'RESULT_READY',
  'COMPLETED',
  'DECLINED',
  'PAYMENT_FAILED',
  'CANCELLED',
  'SAMPLE_REJECTED',
] as const;
export type LabBookingStatus = (typeof LAB_BOOKING_STATUSES)[number];
export const LAB_REQUESTED_BY = ['FARMER', 'VET'] as const;
export const SAMPLE_TYPES = [
  'BLOOD_SERUM',
  'LIVE_BIRDS',
  'CARCASS',
  'FEED',
  'WATER',
  'SWAB',
  'DROPPINGS',
  'EGGS',
  'OTHER',
] as const;
export type SampleType = (typeof SAMPLE_TYPES)[number];
export const LAB_RESULT_TEMPLATES = [
  'TITRE_DISTRIBUTION',
  'LIMIT_PASS_FAIL',
  'AST_TABLE',
  'TEXT',
] as const;
export type LabResultTemplate = (typeof LAB_RESULT_TEMPLATES)[number];
export const LAB_RESULT_STATUSES = ['ENTERED', 'RELEASED'] as const;

/** Statuses an admin moves a booking to (the rest are set by consent, payment or the result release). */
export const ADMIN_LAB_MOVES = [
  'SAMPLE_COLLECTED',
  'AT_LAB',
  'TESTING',
  'SAMPLE_REJECTED',
] as const;
export type AdminLabMove = (typeof ADMIN_LAB_MOVES)[number];

/** Terminal states that give the pickup capacity back (once, guarded by slotReleasedAt). */
export const SLOT_RELEASING: readonly LabBookingStatus[] = [
  'DECLINED',
  'PAYMENT_FAILED',
  'CANCELLED',
  'SAMPLE_REJECTED',
];

/**
 * Lab booking (D-63 phase 7): vet request → farmer consent → payment → pickup → lab (accession)
 * → testing → result released (maker ≠ checker) → viewed. Late capture after a payment failure
 * re-takes the slot (#42); a rejected sample is re-picked or refunded.
 */
export const LAB_BOOKING_TRANSITIONS = defineTransitions<LabBookingStatus>('lab_booking', [
  { from: 'AWAITING_FARMER_CONSENT', to: 'PENDING_PAYMENT' },
  { from: 'AWAITING_FARMER_CONSENT', to: 'DECLINED' },
  { from: 'AWAITING_FARMER_CONSENT', to: 'CANCELLED' },
  { from: 'PENDING_PAYMENT', to: 'PICKUP_SCHEDULED' },
  { from: 'PENDING_PAYMENT', to: 'PAYMENT_FAILED' },
  { from: 'PENDING_PAYMENT', to: 'CANCELLED' },
  { from: 'PAYMENT_FAILED', to: 'PICKUP_SCHEDULED', systemOnly: 'LATE_CAPTURE' },
  { from: 'PICKUP_SCHEDULED', to: 'SAMPLE_COLLECTED' },
  { from: 'PICKUP_SCHEDULED', to: 'SAMPLE_REJECTED' },
  { from: 'PICKUP_SCHEDULED', to: 'CANCELLED' },
  { from: 'SAMPLE_COLLECTED', to: 'AT_LAB' },
  { from: 'SAMPLE_COLLECTED', to: 'SAMPLE_REJECTED' },
  { from: 'AT_LAB', to: 'TESTING' },
  { from: 'AT_LAB', to: 'SAMPLE_REJECTED' },
  { from: 'TESTING', to: 'RESULT_READY' },
  { from: 'RESULT_READY', to: 'COMPLETED' },
  { from: 'SAMPLE_REJECTED', to: 'PICKUP_SCHEDULED', systemOnly: 'REPICKUP' },
  { from: 'SAMPLE_REJECTED', to: 'CANCELLED' },
]);

export interface LabBookingInput {
  farmId: string;
  flockId: string;
  testIds: string[];
  pickupSlotId: string;
  consultationId?: string;
}

export interface LabRequestInput {
  /** D-81: or `farmId` (a patient within the window, from the patient record). */
  consultationId?: string;
  farmId?: string;
  flockId: string;
  testIds: string[];
  pickupSlotId: string;
  note?: string;
}

export interface LabTestInput {
  labId: string;
  categoryId: string;
  name: string;
  sampleType: SampleType;
  price: string;
  tatDays: number;
  sampleGuide: string;
  pickupInstructions?: string | null;
  timelineSteps?: { key: LabBookingStatus; title: string; description: string }[] | null;
  resultTemplate: LabResultTemplate;
  resultConfig?: Record<string, unknown> | null;
}
