import { countsSchema } from '@farmx/common/stats';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_DOCTOR,
  AUTH_FARMER,
  AUTH_STAFF,
  IDEMPOTENCY_HEADER,
  adminTag,
  doctorTag,
  farmerTag,
} from '../../docs/shared.js';
import { CallSchema } from '../calls/index.js';
import { CONSULTATION_STATUSES } from './consultations.types.js';

export const CONSULTATIONS_AREA = 'Consultations';
const tag = farmerTag(CONSULTATIONS_AREA);
const dTag = doctorTag(CONSULTATIONS_AREA);
const aTag = adminTag(CONSULTATIONS_AREA);

const STATUS = Joi.string().valid(...CONSULTATION_STATUSES);
const MODE = Joi.string().valid('VOICE', 'CHAT', 'VIDEO');

const SlotSchema = Joi.object({
  start: Joi.string().isoDate().required(),
  end: Joi.string().isoDate().required(),
  date: Joi.string().required().description('IST date'),
  time: Joi.string().required().description('IST "HH:MM" ("11:30")'),
})
  .allow(null)
  .meta({ className: 'VetConsultSlot' });

const VetBriefSchema = Joi.object({
  vetId: Joi.string().required(),
  name: Joi.string().allow(null).required(),
  photoUrl: Joi.string().allow(null).required(),
  degrees: Joi.array().items(Joi.string()).required(),
  title: Joi.string().allow(null).required(),
})
  .allow(null)
  .meta({ className: 'VetBrief' });

const FlockSnapshotSchema = Joi.object({
  flockId: Joi.string().required(),
  shedId: Joi.string().allow(null),
  shedName: Joi.string(),
  birdType: Joi.string(),
  currentCount: Joi.number().integer(),
  ageDays: Joi.number().integer(),
})
  .allow(null)
  .meta({ className: 'VetConsultFlock' });

const PaymentCheckoutSchema = Joi.object({
  paymentId: Joi.string().required(),
  paymentNo: Joi.string().required(),
  status: Joi.string().required(),
  provider: Joi.string().required(),
  keyId: Joi.string().required(),
  providerOrderId: Joi.string().allow(null).required(),
  amountPaise: Joi.number().integer().required(),
  amount: Joi.string().required(),
  currency: Joi.string().required(),
  expiresAt: Joi.string().isoDate().required(),
}).meta({ className: 'VetPaymentCheckout' });

/** GET /consultations/{id}: everything the booking / waiting / call screens show. */
export const ConsultationSchema = Joi.object({
  consultationId: Joi.string().required(),
  consultNo: Joi.string().required().description('VC-26-0618'),
  status: STATUS.required(),
  statusReason: Joi.string().allow(null).required(),
  bookingType: Joi.string().valid('SCHEDULED', 'INSTANT').required(),
  mode: MODE.required(),
  farmId: Joi.string().required(),
  flock: FlockSnapshotSchema.required(),
  vet: VetBriefSchema.required(),
  slot: SlotSchema.required(),
  fee: Joi.string().required().description('₹ "299.00"'),
  feeQuoteVersion: Joi.number().integer().required(),
  holdExpiresAt: Joi.string().isoDate().allow(null).required(),
  paymentExpiresAt: Joi.string().isoDate().allow(null).required(),
  payment: Joi.object({
    paymentId: Joi.string().allow(null).required(),
    required: Joi.boolean().required(),
  }).required(),
  queue: Joi.object({
    position: Joi.number().integer().required(),
    waitingSince: Joi.string().isoDate().allow(null).required(),
  })
    .allow(null)
    .required(),
  call: CallSchema.allow(null).required(),
  canCall: Joi.boolean().required(),
  canCancel: Joi.boolean().required(),
  canReschedule: Joi.boolean().required(),
  canSwitchMode: Joi.boolean().required(),
  refund: Joi.object({
    status: Joi.string().valid('REQUESTED', 'PROCESSED', 'FAILED').required(),
    amount: Joi.string().allow(null).required(),
  })
    .allow(null)
    .required(),
  observation: Joi.string().allow(null).required(),
  attachments: Joi.array()
    .items(
      Joi.object({
        id: Joi.string().required(),
        kind: Joi.string().valid('IMAGE', 'VIDEO', 'PDF').required(),
        mime: Joi.string().required(),
        sizeBytes: Joi.number().integer().required(),
        fileName: Joi.string().allow(null).required(),
        url: Joi.string().allow(null).required().description('5-minute signed URL'),
      }),
    )
    .required(),
  share: Joi.object({
    purchasesAndRx: Joi.boolean().required(),
    rxHistory: Joi.boolean().required(),
  }).required(),
  context: Joi.object().allow(null).required(),
  whatsappReminder: Joi.boolean().required(),
  startedAt: Joi.string().isoDate().allow(null).required(),
  endedAt: Joi.string().isoDate().allow(null).required(),
  createdAt: Joi.string().isoDate().required(),
}).meta({ className: 'VetConsultation' });

/** POST /consultations/holds → step 1 result (C-21b). */
export const HoldSchema = Joi.object({
  consultationId: Joi.string().required(),
  consultNo: Joi.string().required(),
  status: STATUS.required(),
  mode: MODE.required(),
  holdExpiresAt: Joi.string().isoDate().allow(null).required(),
  slot: SlotSchema.required(),
  vet: VetBriefSchema.required(),
  fee: Joi.string().required(),
  feeQuoteVersion: Joi.number().integer().required(),
}).meta({ className: 'VetConsultHold' });

export const ConfirmSchema = Joi.object({
  consultation: ConsultationSchema.required(),
  payment: PaymentCheckoutSchema.allow(null).required(),
}).meta({ className: 'VetConsultConfirm' });

export const ConsultCardSchema = Joi.object({
  consultationId: Joi.string().required(),
  consultNo: Joi.string().required(),
  status: STATUS.required(),
  bookingType: Joi.string().required(),
  mode: MODE.required(),
  vet: VetBriefSchema.required(),
  slot: SlotSchema.required(),
  shedName: Joi.string().allow(null).required(),
  fee: Joi.string().required(),
  createdAt: Joi.string().isoDate().required(),
}).meta({ className: 'VetConsultCard' });

/** C-21d "Ask a vet about this order". */
export const VetContextSchema = Joi.object({
  order: Joi.object({
    orderId: Joi.string().required(),
    orderNo: Joi.string().required(),
    consignmentNo: Joi.valid(null).required().description('Future (logistics)'),
  }).required(),
  product: Joi.object({
    variantId: Joi.string().required(),
    name: Joi.string().required(),
    sku: Joi.string().required(),
    imageUrl: Joi.valid(null).required().description('Future'),
    batchNo: Joi.string().allow(null).required(),
    manufacturer: Joi.valid(null).required().description('Future'),
  })
    .allow(null)
    .required(),
  flocks: Joi.array()
    .items(
      Joi.object({
        flockId: Joi.string().required(),
        shedName: Joi.string().required(),
        birds: Joi.number().integer().required(),
        ageDays: Joi.number().integer().required(),
        birdType: Joi.string().required(),
      }),
    )
    .required(),
  waitMinutes: Joi.number().integer().allow(null).required(),
  fee: Joi.string().required(),
  modes: Joi.array().items(Joi.object()).required(),
  goldBenefit: Joi.valid(null).required().description('Future (membership)'),
}).meta({ className: 'VetOrderContext' });

const QueueItemSchema = Joi.object({
  consultationId: Joi.string().required(),
  consultNo: Joi.string().required(),
  mode: MODE.required(),
  waitingSince: Joi.string().isoDate().allow(null).required(),
  waitedMinutes: Joi.number().integer().required(),
  flock: FlockSnapshotSchema.required(),
  question: Joi.string().allow(null).required(),
  hasOrderContext: Joi.boolean().required(),
  assignAttempts: Joi.number().integer().required(),
}).meta({ className: 'VetQueueItem' });

const SLOT_EX = {
  start: '2026-12-01T06:00:00.000Z',
  end: '2026-12-01T06:30:00.000Z',
  date: '2026-12-01',
  time: '11:30',
};
const VET_EX = {
  vetId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9201',
  name: 'Dr. K. Srinivas',
  photoUrl: null,
  degrees: ['BVSc', 'MVSc'],
  title: 'Poultry Specialist',
};
const CONSULT_EX = {
  consultationId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9301',
  consultNo: 'VC-26-0618',
  status: 'BOOKED',
  statusReason: null,
  bookingType: 'SCHEDULED',
  mode: 'VOICE',
  farmId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9001',
  flock: {
    flockId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9003',
    shedId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9002',
    shedName: 'Shed 3',
    birdType: 'LAYER',
    currentCount: 15200,
    ageDays: 196,
  },
  vet: VET_EX,
  slot: SLOT_EX,
  fee: '299.00',
  feeQuoteVersion: 3,
  holdExpiresAt: null,
  paymentExpiresAt: null,
  payment: { paymentId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9501', required: false },
  queue: null,
  call: null,
  canCall: false,
  canCancel: true,
  canReschedule: true,
  canSwitchMode: true,
  refund: null,
  observation: 'Egg drop 6% since Monday, mild rales in Shed 3',
  attachments: [],
  share: { purchasesAndRx: true, rxHistory: false },
  context: null,
  whatsappReminder: true,
  startedAt: null,
  endedAt: null,
  createdAt: '2026-11-28T05:00:00.000Z',
};
const CHECKOUT_EX = {
  paymentId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9501',
  paymentNo: 'TXN-261128-1A2B3C4D',
  status: 'PENDING',
  provider: 'MOCK',
  keyId: 'mock_key',
  providerOrderId: 'order_mock_1',
  amountPaise: 29900,
  amount: '299.00',
  currency: 'INR',
  expiresAt: '2026-11-28T05:10:00.000Z',
};

const MODE_422 = {
  summary: 'VIDEO (Future) or VOICE without a telephony vendor',
  message: 'VIDEO consults are not available yet',
  details: { reason: 'MODE_UNAVAILABLE', mode: 'VIDEO', why: 'COMING_SOON' },
};

export const consultationsDocs = {
  hold: {
    tag,
    summary: 'Hold a slot (C-21b, step 1 of 2)',
    description:
      'Holds `slotStart` with the chosen vet, or **"Any vet"** (`vetId: null`): the best 5 vets for this farm that offer that time are tried in turn, each in its own savepoint (a taken slot → next vet). Your previous hold expires first. The hold lasts `holdTtlMinutes`; the fee and `feeQuoteVersion` are frozen. `flockId` must be an ACTIVE flock of the farm (422); `context.orderId` must be this farm\'s order (404). 409 `SLOT_TAKEN` (with `alternatives`) when every vet is taken, 409 `SLOT_UNAVAILABLE` when the vet does not offer that time, 409 `HOLD_IN_PROGRESS` on a parallel hold. VIDEO / VOICE without a vendor → 422 `MODE_UNAVAILABLE` (before any payment).',
    auth: AUTH_FARMER,
    headers: IDEMPOTENCY_HEADER,
    errors: [400, 404, 409, 422],
    errorExamples: { 422: MODE_422 },
    requestExample: {
      farmId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9001',
      vetId: null,
      mode: 'VOICE',
      flockId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9003',
      slotStart: '2026-12-01T06:00:00.000Z',
      whatsappReminder: true,
      language: 'HI',
    },
    success: {
      status: 201,
      description: 'Held',
      data: HoldSchema,
      example: {
        success: true,
        data: {
          consultationId: CONSULT_EX.consultationId,
          consultNo: 'VC-26-0618',
          status: 'HOLD',
          mode: 'VOICE',
          holdExpiresAt: '2026-11-28T05:10:00.000Z',
          slot: SLOT_EX,
          vet: VET_EX,
          fee: '299.00',
          feeQuoteVersion: 3,
        },
      },
    },
  },
  prepare: {
    tag,
    summary: 'Help the vet prepare (C-21c, step 2 of 2)',
    description:
      'Observation text, photos / video / PDF (media-service `POST /v1/media/upload?purpose=vet_clinical` receipts; replaces the current set) and the "share my purchases & prescriptions" consent (append-only). Allowed until the session starts.',
    auth: AUTH_FARMER,
    errors: [404, 409, 422],
    success: {
      status: 200,
      description: 'Saved',
      data: ConsultationSchema,
      example: { success: true, data: CONSULT_EX },
    },
  },
  confirm: {
    tag,
    summary: 'Confirm and pay ("Book video consult · 11:30")',
    description:
      'HOLD → PENDING_PAYMENT and the payment intent (payment-service, purpose VET_SERVICE). Open the gateway checkout with `payment`. Paid → BOOKED (`payment.vet_service_captured.v1`); not paid within `paymentWindowMinutes` → PAYMENT_FAILED. A repeat call while PENDING_PAYMENT returns the same intent. 409 `HOLD_EXPIRED`, 409 `FEE_QUOTE_CHANGED`, 422 `MODE_UNAVAILABLE`.',
    auth: AUTH_FARMER,
    errors: [404, 409, 422, 503],
    success: {
      status: 200,
      description: 'Payment intent',
      data: ConfirmSchema,
      example: {
        success: true,
        data: { consultation: { ...CONSULT_EX, status: 'PENDING_PAYMENT' }, payment: CHECKOUT_EX },
      },
    },
  },
  instant: {
    tag,
    summary: 'Consult now (instant queue; C-21a / C-21d "Video now")',
    description:
      'An instant request (fee `instantFee`), paid up front; paid → WAITING in the queue (position on GET). Any online vet may accept it; nobody within `instantMaxWaitMinutes` → TIMED_OUT + full refund. One open instant request per farmer (409 `INSTANT_ALREADY_OPEN`). VIDEO is Future → 422 `MODE_UNAVAILABLE` (show Voice / Chat).',
    auth: AUTH_FARMER,
    headers: IDEMPOTENCY_HEADER,
    errors: [400, 404, 409, 422, 503],
    errorExamples: { 422: MODE_422 },
    success: {
      status: 201,
      description: 'Created',
      data: ConfirmSchema,
      example: {
        success: true,
        data: {
          consultation: {
            ...CONSULT_EX,
            bookingType: 'INSTANT',
            status: 'PENDING_PAYMENT',
            vet: null,
            slot: null,
          },
          payment: CHECKOUT_EX,
        },
      },
    },
  },
  get: {
    tag,
    summary: 'A consultation (status, slot, call, queue)',
    description:
      'Status, slot, vet, flock snapshot, payment / refund state, queue position (WAITING), the latest masked call (`call`) and what the app may offer now (`canCall`, `canCancel`, `canReschedule`, `canSwitchMode`).',
    auth: AUTH_FARMER,
    errors: [404],
    success: {
      status: 200,
      description: 'Consultation',
      data: ConsultationSchema,
      example: { success: true, data: CONSULT_EX },
    },
  },
  listMine: {
    tag,
    summary: 'My consultations',
    description: 'UPCOMING (paid / in progress), PAST or ALL; newest first; keyset `cursor`.',
    auth: AUTH_FARMER,
    errors: [404],
    success: {
      status: 200,
      description: 'Page',
      data: Joi.array().items(ConsultCardSchema),
      paginated: true,
    },
  },
  cancel: {
    tag,
    summary: 'Cancel a consultation',
    description:
      'HOLD / PENDING_PAYMENT: nothing was paid (an open payment is voided; a late payment is refunded). WAITING / ASSIGNED: full refund. BOOKED: full refund when at least `cancelFullRefundMinutes` before the slot, otherwise no refund. In progress / finished → 409 `NOT_CANCELLABLE`.',
    auth: AUTH_FARMER,
    errors: [404, 409],
    success: { status: 200, description: 'Cancelled', data: ConsultationSchema },
  },
  reschedule: {
    tag,
    summary: 'Reschedule (same vet)',
    description:
      'A BOOKED consult moves to another slot of the same vet, at least `cancelFullRefundMinutes` before the current slot (409 `RESCHEDULE_WINDOW_CLOSED`). Taken → 409 `SLOT_TAKEN` with `alternatives`.',
    auth: AUTH_FARMER,
    errors: [404, 409, 422],
    success: { status: 200, description: 'Rescheduled', data: ConsultationSchema },
  },
  mode: {
    tag,
    summary: 'Switch VOICE ⇄ CHAT',
    description:
      '"You can switch during the consultation." The vet must offer the mode (409 `MODE_NOT_OFFERED`); VIDEO / VOICE without a vendor → 422 `MODE_UNAVAILABLE`.',
    auth: AUTH_FARMER,
    errors: [404, 409, 422],
    success: { status: 200, description: 'Switched', data: ConsultationSchema },
  },
  vetContext: {
    tag,
    summary: 'Ask a vet about this order (C-21d)',
    description:
      "The order (must belong to this farm, else 404 — also for farm supervisors in future), the product line (`variantId`, default the first line), the farm's active flocks, the instant fee and modes. Product image / manufacturer, consignment no and the Gold benefit have no source yet (null).",
    auth: AUTH_FARMER,
    errors: [404, 422, 503],
    success: { status: 200, description: 'Context', data: VetContextSchema },
  },
  queue: {
    tag: dTag,
    summary: 'Instant queue',
    description: 'Paid instant requests waiting for a vet (oldest first; only modes you offer).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    success: { status: 200, description: 'Queue', data: Joi.array().items(QueueItemSchema) },
  },
  accept: {
    tag: dTag,
    summary: 'Accept an instant request',
    description:
      'One winner: the request becomes ASSIGNED to you with a session slot from now (`instantSlotMinutes`). Start within `assignStartMinutes` or it returns to the queue. 409 `ALREADY_TAKEN`, 409 `VET_SLOT_CONFLICT` (you have a booking in that window), 409 `VET_BUSY` (one live consult per vet).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409],
    success: { status: 200, description: 'Assigned', data: ConsultationSchema },
  },
  doctorList: {
    tag: dTag,
    summary: 'My consultations',
    description:
      'Your consultations (filter by IST `date` of the slot and `status`); newest first.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    success: {
      status: 200,
      description: 'Page',
      data: Joi.array().items(ConsultCardSchema),
      paginated: true,
    },
  },
  doctorGet: {
    tag: dTag,
    summary: 'One of my consultations',
    description:
      "Another vet's consultation answers 404. (The clinical workspace arrives in phase 5.)",
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: { status: 200, description: 'Consultation', data: ConsultationSchema },
  },
  caseFile: {
    tag: dTag,
    summary: 'Add a case file (vet app)',
    description:
      "D-81. Used by: Room / call snapshot → addCaseFile(). Upload to media-service first (`purpose=vet_clinical`), then send the receipt. ASSIGNED, IN_PROGRESS or COMPLETED consults of this vet only (else 409 `INVALID_TRANSITION`; another vet's consult → 404). The farmer's own attachment edits never remove it.",
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    rateLimit: '30 per vet per minute',
    requestExample: { receipt: 'v1.eyJr…' },
    errors: [404, 409, 422],
    success: { status: 201, description: 'Added', data: Joi.object({ id: Joi.string().guid() }) },
  },
  start: {
    tag: dTag,
    summary: 'Start the session',
    description:
      'BOOKED (from 10 minutes before the slot; 409 `TOO_EARLY`) or ASSIGNED → IN_PROGRESS. One live consult per vet (409 `VET_BUSY`).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409],
    success: { status: 200, description: 'Started', data: ConsultationSchema },
  },
  complete: {
    tag: dTag,
    summary: 'Complete the session',
    description:
      'IN_PROGRESS → COMPLETED. Optional `followUps[]` (FIELD_VISIT / REVIEW_CONSULT / LAB; CONDITIONAL or CONFIRMED). Then write + finalize the notes (summary) and issue prescriptions.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409],
    success: { status: 200, description: 'Completed', data: ConsultationSchema },
  },
  noShow: {
    tag: dTag,
    summary: 'Farmer did not join',
    description:
      'BOOKED / IN_PROGRESS → NO_SHOW_FARMER (no refund), at least `noShowGraceMinutes` after the slot start (409 `TOO_EARLY`).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409],
    success: { status: 200, description: 'Marked', data: ConsultationSchema },
  },
  adminList: {
    tag: aTag,
    summary: 'Consultations',
    description:
      "Newest first. A WAREHOUSE grant lists the consults of that warehouse's vets; vet-less instant requests need GLOBAL.",
    auth: AUTH_STAFF,
    permission: 'vets.view',
    success: {
      status: 200,
      description: 'Page',
      data: Joi.array().items(ConsultCardSchema),
      paginated: true,
    },
  },
  adminStats: {
    tag: aTag,
    summary: 'Consultation counts for a date range',
    description:
      'Consultations booked between two India days (both inclusive, at most 92 days apart), by status and mode. Same scope as the list.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [422],
    success: {
      status: 200,
      description: 'Counts',
      data: Joi.object({
        from: Joi.string(),
        to: Joi.string(),
        total: Joi.number().integer(),
        byStatus: countsSchema('Consultations per status'),
        byMode: countsSchema('Consultations per mode'),
      }),
    },
  },
  adminGet: {
    tag: aTag,
    summary: 'A consultation (with its history)',
    description:
      'The consultation, the farmer id and every event (status changes, reschedules, refunds).',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [404],
    success: {
      status: 200,
      description: 'Consultation',
      data: ConsultationSchema.keys({ farmerUserId: Joi.string(), events: Joi.array() }),
    },
  },
  reassign: {
    tag: aTag,
    summary: 'Reassign to another vet',
    description:
      "Same slot, another ACTIVE vet you manage who offers the mode (409 `VET_SLOT_CONFLICT` when that vet is booked then). The farmer's fee is unchanged. This is how BOOKINGS_AFFECTED is cleared before leave / time off.",
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409, 422],
    success: { status: 200, description: 'Reassigned', data: ConsultationSchema },
  },
  adminCancel: {
    tag: aTag,
    summary: 'Cancel (FarmX / vet side)',
    description:
      'PENDING_PAYMENT / BOOKED / WAITING / ASSIGNED → CANCELLED_BY_VET; a paid consult is refunded in full. A HOLD simply expires. Reason + audit.',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409],
    success: { status: 200, description: 'Cancelled', data: ConsultationSchema },
  },
} satisfies Record<string, RouteDocs>;
