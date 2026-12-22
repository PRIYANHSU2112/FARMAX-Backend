import { countsSchema } from '@farmx/common/stats';
import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_DOCTOR,
  AUTH_FARMER,
  AUTH_STAFF_GLOBAL,
  IDEMPOTENCY_HEADER,
  IF_MATCH_HEADER,
  VERSION_CONFLICT,
  adminTag,
  doctorTag,
  farmerTag,
} from '../../docs/shared.js';
import { DISPLAY_STATUSES } from './labs.rules.js';
import { LAB_BOOKING_STATUSES, LAB_RESULT_TEMPLATES, SAMPLE_TYPES } from './labs.types.js';

export const LABS_AREA = 'Lab tests';
const tag = farmerTag(LABS_AREA);
const dTag = doctorTag(LABS_AREA);
const aTag = adminTag(LABS_AREA);
const STAFF = { auth: AUTH_STAFF_GLOBAL, permission: 'vets.labs' } as const;

/** Lab tests Details: tracking timeline + released results. */
export const LabBookingSchema = Joi.object({
  bookingId: Joi.string().required(),
  bookingNo: Joi.string().required().description('LT-26-0042'),
  status: Joi.string()
    .valid(...LAB_BOOKING_STATUSES)
    .required(),
  displayStatus: Joi.string()
    .valid(...DISPLAY_STATUSES)
    .required(),
  statusReason: Joi.string().allow(null).required(),
  accessionNo: Joi.string().allow(null).required(),
  testName: Joi.string().required(),
  labName: Joi.string().required(),
  shedName: Joi.string().required(),
  flockType: Joi.string().required(),
  orderedBy: Joi.object({
    type: Joi.string().valid('FARMER', 'VET'),
    name: Joi.string().allow(null),
  }).required(),
  note: Joi.string().allow(null).required(),
  amount: Joi.string().required(),
  pickup: Joi.object({
    startsAt: Joi.string(),
    endsAt: Joi.string(),
    instructions: Joi.array().items(Joi.string()),
  })
    .allow(null)
    .required(),
  kitDispatched: Joi.boolean().required(),
  consentExpiresAt: Joi.string().allow(null).required(),
  paymentExpiresAt: Joi.string().allow(null).required(),
  timeline: Joi.array()
    .items(
      Joi.object({
        step: Joi.string(),
        title: Joi.string(),
        description: Joi.string(),
        done: Joi.boolean(),
        current: Joi.boolean(),
        at: Joi.string().allow(null),
        eta: Joi.string().allow(null),
      }),
    )
    .required(),
  tests: Joi.array()
    .items(
      Joi.object({
        itemId: Joi.string(),
        testName: Joi.string(),
        category: Joi.string().allow(''),
        sampleType: Joi.string().valid(...SAMPLE_TYPES),
        price: Joi.string(),
        resultTemplate: Joi.string().valid(...LAB_RESULT_TEMPLATES),
        result: Joi.object({
          line: Joi.string().description(
            '"Result 14 ppb (limit 20) · Passed" / "log₂ 7.2 · Protective antibody"',
          ),
          data: Joi.object().description(
            'TITRE: bins, mean, sd, cvPct, target, interpretation · LIMIT: value, limit, unit, passed · AST: rows · TEXT: text',
          ),
          remarks: Joi.string().allow(null),
          releasedAt: Joi.string().allow(null),
        }).allow(null),
      }),
    )
    .required(),
  reportReady: Joi.boolean().required(),
  surveillance: Joi.valid(null).required().description('"Batch Active Surveillance": Future (FMS)'),
}).meta({ className: 'VetLabBooking' });

/** My tests: lab bookings + field visits. */
export const MyTestsSchema = Joi.object({
  items: Joi.array()
    .items(Joi.object().unknown(true))
    .required()
    .description(
      'kind LAB_BOOKING {bookingId, title, labName, pickupWindow, shedName, sampleNote, displayStatus, resultLine} · FIELD_VISIT {followUpId, title, vetName, date, condition, displayStatus}',
    ),
  readyCount: Joi.number().integer().required(),
  nextCursor: Joi.string().allow(null).required(),
  limit: Joi.number().integer().required(),
}).meta({ className: 'VetMyTests' });

export const labsDocs = {
  categories: {
    tag,
    summary: 'Lab test categories (chips)',
    description: 'Serology, Feed Aflatoxin, Water … ("All Tests" is the app chip).',
    auth: AUTH_FARMER,
    success: { status: 200, description: 'Categories' },
  },
  catalog: {
    tag,
    summary: 'Browse catalog',
    description:
      'Active tests by category code and name search: name, category, lab, sample type, price, turnaround days, sample guide.',
    auth: AUTH_FARMER,
    success: { status: 200, description: 'Page', paginated: true },
  },
  test: {
    tag,
    summary: 'Lab test details',
    description:
      'Incl. pickup instructions ("Keep 2 fresh birds chilled at 4 °C") and the tracking steps.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Test' },
  },
  slots: {
    tag,
    summary: 'Pickup slots',
    description:
      'Open slots (capacity left) serving the farm territory for 14 days, from `labMinLeadHours` ahead; `testIds` narrows to their lab.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Slots' },
  },
  book: {
    tag,
    summary: 'Book tests ("Selected Tests N items · Book Test")',
    description:
      'All tests from one lab, a slot of that lab serving the farm. Takes a pickup place (`booked + 1 WHERE booked < capacity`, 409 `SLOT_FULL`), creates LT-yy-NNNN in PENDING_PAYMENT and returns the payment intent (VET_SERVICE / LAB_BOOKING). Unpaid by `paymentExpiresAt` → PAYMENT_FAILED and the place is given back.',
    auth: AUTH_FARMER,
    headers: IDEMPOTENCY_HEADER,
    errors: [404, 409, 422, 503],
    success: { status: 201, description: 'Booking + payment intent' },
  },
  myTests: {
    tag,
    summary: 'My tests',
    description:
      'Lab bookings (displayStatus CONSENT_NEEDED / PAYMENT_PENDING / BOOKED / READY / COMPLETED / CANCELLED, result line) and upcoming field visits (CONDITIONAL / BOOKED). `readyCount` = the badge.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'My tests', data: MyTestsSchema },
  },
  detail: {
    tag,
    summary: 'Lab test booking details',
    description:
      'Status, accession number, tests, shed / flock type, ordered by, pickup, kit, timeline (done / current / ETA) and released results. Opening a READY result marks it COMPLETED.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Booking', data: LabBookingSchema },
  },
  report: {
    tag,
    summary: 'Official PDF certificate',
    description: 'application/pdf once the result is released (409 `RESULT_NOT_READY`). ETag.',
    auth: AUTH_FARMER,
    errors: [404, 409],
    success: { status: 200, description: 'PDF' },
  },
  pay: {
    tag,
    summary: 'Payment intent again',
    description: 'For a PENDING_PAYMENT booking (idempotent per booking).',
    auth: AUTH_FARMER,
    errors: [404, 409, 503],
    success: { status: 200, description: 'Booking + payment intent' },
  },
  cancel: {
    tag,
    summary: 'Cancel a lab booking',
    description:
      'Before collection only (PENDING_PAYMENT / PICKUP_SCHEDULED); a paid booking is refunded in full; the pickup place is given back.',
    auth: AUTH_FARMER,
    errors: [404, 409],
    success: { status: 200, description: 'Booking', data: LabBookingSchema },
  },
  consent: {
    tag,
    summary: 'Approve / decline a vet-requested test',
    description:
      'APPROVE → PENDING_PAYMENT + payment intent; DECLINE → DECLINED (place given back). Unanswered by `consentExpiresAt` → DECLINED (EXPIRED).',
    auth: AUTH_FARMER,
    errors: [404, 409],
    success: { status: 200, description: 'Booking (+ payment intent)' },
  },
  request: {
    tag: dTag,
    summary: 'Request lab tests for a patient',
    description:
      'From an own consultation, or (D-81) with `farmId` instead from the patient record (patient window; exactly one of the two). Holds the pickup place; the farmer must approve within `labConsentHours` (always before the slot). Used by: Lab request → requestLab().',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409, 422],
    success: { status: 200, description: 'Booking', data: LabBookingSchema },
  },
  seen: {
    tag: dTag,
    summary: 'Mark a lab result as seen (vet app)',
    description: "D-81. Used by: Labs → markLabSeen(). Idempotent; another vet's booking → 404.",
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: { status: 200, description: 'Seen', data: Joi.object({ seen: Joi.boolean() }) },
  },
  doctorCatalog: {
    tag: dTag,
    summary: 'Lab catalog (doctor)',
    description: 'Same as the farmer catalog.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    success: { status: 200, description: 'Page', paginated: true },
  },
  doctorSlots: {
    tag: dTag,
    summary: 'Pickup slots of a patient farm',
    description: 'Open slots serving the farm (patient window).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: { status: 200, description: 'Slots' },
  },
  labs: {
    tag: aTag,
    summary: 'Labs',
    description: 'All labs (active and inactive).',
    ...STAFF,
    success: { status: 200, description: 'Labs' },
  },
  createLab: {
    tag: aTag,
    summary: 'Create a lab',
    description: 'Name, address, nodes served. Audited.',
    ...STAFF,
    success: { status: 201, description: 'Lab' },
  },
  updateLab: {
    tag: aTag,
    summary: 'Edit / deactivate a lab',
    description: 'If-Match version.',
    ...STAFF,
    headers: IF_MATCH_HEADER,
    errors: [404, 409],
    errorExamples: { 409: VERSION_CONFLICT },
    success: { status: 200, description: 'Lab' },
  },
  categoriesAdmin: {
    tag: aTag,
    summary: 'Lab categories',
    description: 'All categories.',
    ...STAFF,
    success: { status: 200, description: 'Categories' },
  },
  createCategory: {
    tag: aTag,
    summary: 'Create a lab category',
    description: 'Unique code (409 `CODE_TAKEN`).',
    ...STAFF,
    errors: [409],
    success: { status: 201, description: 'Category' },
  },
  updateCategory: {
    tag: aTag,
    summary: 'Edit / deactivate a lab category',
    description: 'If-Match version.',
    ...STAFF,
    headers: IF_MATCH_HEADER,
    errors: [409],
    errorExamples: { 409: VERSION_CONFLICT },
    success: { status: 200, description: 'Category' },
  },
  tests: {
    tag: aTag,
    summary: 'Lab tests (admin)',
    description: 'All tests with result template + config.',
    ...STAFF,
    success: { status: 200, description: 'Page', paginated: true },
  },
  createTest: {
    tag: aTag,
    summary: 'Create a lab test',
    description:
      'Every field of the catalog / details screens: price, TAT, sample guide, pickup instructions, timeline steps, result template + config (titre target / bands, or limit + unit).',
    ...STAFF,
    errors: [422],
    success: { status: 201, description: 'Test' },
  },
  updateTest: {
    tag: aTag,
    summary: 'Edit / deactivate a lab test',
    description: 'If-Match version. Bookings keep their snapshot.',
    ...STAFF,
    headers: IF_MATCH_HEADER,
    errors: [404, 409, 422],
    errorExamples: { 409: VERSION_CONFLICT },
    success: { status: 200, description: 'Test' },
  },
  slotsAdmin: {
    tag: aTag,
    summary: 'Pickup slots (admin)',
    description: 'With capacity and booked.',
    ...STAFF,
    success: { status: 200, description: 'Page', paginated: true },
  },
  createSlot: {
    tag: aTag,
    summary: 'Create a pickup slot',
    description: 'Lab, territory (null = all), window, capacity.',
    ...STAFF,
    errors: [422],
    success: { status: 201, description: 'Slot' },
  },
  updateSlot: {
    tag: aTag,
    summary: 'Edit a pickup slot',
    description: 'Capacity never below booked (409 `CAPACITY_BELOW_BOOKED`). If-Match.',
    ...STAFF,
    headers: IF_MATCH_HEADER,
    errors: [404, 409],
    errorExamples: { 409: VERSION_CONFLICT },
    success: { status: 200, description: 'Slot' },
  },
  bookings: {
    tag: aTag,
    summary: 'Lab bookings',
    description: 'By status and lab.',
    ...STAFF,
    success: { status: 200, description: 'Page', paginated: true },
  },
  bookingStats: {
    tag: aTag,
    summary: 'Lab booking counts for a date range',
    description:
      'Bookings created between two India days (both inclusive, at most 92 days apart), by status.',
    ...STAFF,
    errors: [422],
    success: {
      status: 200,
      description: 'Counts',
      data: Joi.object({
        from: Joi.string(),
        to: Joi.string(),
        total: Joi.number().integer(),
        byStatus: countsSchema('Bookings per status'),
      }),
    },
  },
  booking: {
    tag: aTag,
    summary: 'Lab booking (admin)',
    description: 'Detail + results (entered / released, maker, checker) + event history.',
    ...STAFF,
    errors: [404],
    success: { status: 200, description: 'Booking' },
  },
  move: {
    tag: aTag,
    summary: 'Update tracking',
    description:
      'SAMPLE_COLLECTED → AT_LAB (accessionNo required) → TESTING; SAMPLE_REJECTED (reason) from pickup / collected / at lab (place given back; then re-pickup or cancel with refund). Audited, pushed to the farmer.',
    ...STAFF,
    errors: [404, 409, 422],
    success: { status: 200, description: 'Booking' },
  },
  kit: {
    tag: aTag,
    summary: 'Kit dispatched',
    description: 'Once, while PICKUP_SCHEDULED.',
    ...STAFF,
    errors: [404, 409],
    success: { status: 200, description: 'Booking' },
  },
  result: {
    tag: aTag,
    summary: 'Enter a test result (maker)',
    description:
      'While TESTING. TITRE {titres[]} → bins / mean / SD / CV / interpretation; LIMIT {value} → pass / fail; AST {rows}; TEXT {text}. Replaceable until released.',
    ...STAFF,
    errors: [404, 409, 422],
    success: { status: 200, description: 'Booking' },
  },
  release: {
    tag: aTag,
    summary: 'Release results (checker)',
    description:
      'Every test entered (409 `RESULTS_MISSING`); the releaser must not have entered any of them (409 `SAME_PERSON`). → RESULT_READY, farmer notified.',
    ...STAFF,
    errors: [404, 409],
    success: { status: 200, description: 'Booking' },
  },
  adminCancel: {
    tag: aTag,
    summary: 'Cancel a lab booking (admin)',
    description: 'Before testing; paid → full refund. Audited.',
    ...STAFF,
    errors: [404, 409],
    success: { status: 200, description: 'Booking' },
  },
  repickup: {
    tag: aTag,
    summary: 'Re-pickup a rejected sample',
    description: 'SAMPLE_REJECTED → PICKUP_SCHEDULED on a new slot of the same lab (free).',
    ...STAFF,
    errors: [404, 409, 422],
    success: { status: 200, description: 'Booking' },
  },
} satisfies Record<string, RouteDocs>;
