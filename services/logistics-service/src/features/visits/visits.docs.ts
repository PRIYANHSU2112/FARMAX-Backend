import type { RouteDocs } from '@farmx/common/server';

import {
  AUTH_DRIVER,
  AUTH_GLOBAL,
  AUTH_STAFF,
  DRIVER_TAG,
  IDEMPOTENCY_HEADER,
  IDS,
  tagOf,
} from '../../docs/shared.js';
import type { Audience } from '../../middleware/guards.js';

export const VISITS_AREA = 'Delivery';

const visit = {
  visitId: IDS.document,
  shipmentId: IDS.shipment,
  tripId: IDS.trip,
  attemptNo: 1,
  status: 'VERIFIED',
  startedAt: '2026-12-03T04:40:00.000Z',
  arrivedAt: '2026-12-03T05:05:00.000Z',
  distanceFromDropM: 120,
  otpVerifiedAt: '2026-12-03T05:07:00.000Z',
  overrideReason: null,
  seals: null,
  photos: [],
  lines: null,
  rxConfirmedLineNos: [],
  receiverName: null,
  occurredAt: null,
  timeSource: null,
  warehouseSync: null,
  lastError: null,
  failureReason: null,
  deliveredAt: null,
  version: 2,
};
const drv = (summary: string, description: string, o: Partial<RouteDocs> = {}): RouteDocs => ({
  tag: DRIVER_TAG(VISITS_AREA),
  summary,
  description,
  auth: AUTH_DRIVER,
  rateLimit:
    o.requestExample === undefined
      ? '120 reads per user per minute'
      : '60 writes per user per minute',
  success: { status: 200, description: summary, example: { success: true, data: visit } },
  errors: [404, 409, 422, 503],
  ...o,
});

export const driverVisitsDocs: Record<string, RouteDocs> = {
  stop: drv(
    'Stop detail',
    'Farm, address, boxes (seal, shipper, logger, range), every line with batch / expiry / Rx, the receiver (phone masked), the code state, my visit of the current attempt and the **hold** flag (FR-QMS-001: on hold → do not hand over). Payment is always prepaid (nothing to collect). Delivery window and client notes are Future (null).',
  ),
  contact: drv(
    'Call the receiver',
    'The full phone number, only while I am at this stop (started … verified / help requested); otherwise 403 `STOP_NOT_ACTIVE`.',
    {
      success: {
        status: 200,
        description: 'Phone',
        example: { success: true, data: { name: 'Sita Devi', phone: '+919999911111' } },
      },
    },
  ),
  start: drv(
    'Start the stop',
    'Out for delivery: the customer gets a fresh delivery code (a re-attempt after a failure too). Repeating it is harmless.',
    {
      headers: IDEMPOTENCY_HEADER,
      requestExample: {},
    },
  ),
  arrive: drv(
    'I have arrived',
    'Records the arrival and the distance to the drop (informational until drop coordinates are precise).',
    {
      headers: IDEMPOTENCY_HEADER,
      requestExample: { lat: 16.8001, lng: 81.2603, accuracyM: 9 },
    },
  ),
  verify: drv(
    'Verify the delivery code',
    'Verify only (the delivery is confirmed later). Wrong code → 422 `OTP_INVALID` with `attemptsLeft`; too many → 423 `OTP_LOCKED` (request help); expired → 410 `OTP_EXPIRED`. A repeat after success is harmless.',
    {
      requestExample: { otp: '482913' },
      success: {
        status: 200,
        description: 'Verified',
        example: { success: true, data: { verified: true, attemptsLeft: 4 } },
      },
      errors: [404, 409, 422, 503],
    },
  ),
  resend: drv(
    'Send the code again',
    'Cooldown and a maximum per attempt (409 `OTP_COOLDOWN` / `OTP_RESEND_LIMIT`); once verified → 409 `ALREADY_VERIFIED` (the verification is kept).',
    {
      requestExample: {},
      success: {
        status: 200,
        description: 'Sent',
        example: {
          success: true,
          data: {
            resendAvailableAt: '2026-12-03T05:09:00.000Z',
            resendsLeft: 4,
            sentToMasked: '+9199•••••111',
            channels: ['IN_APP'],
          },
        },
      },
    },
  ),
  requestOverride: drv(
    'Cannot verify · Request help',
    'No phone, code locked, no network …: the handover steps go on without the code; Confirm then waits for LOG (dispatcher calls the farmer, LOG overrides with a second approval in W3.10).',
    {
      headers: IDEMPOTENCY_HEADER,
      requestExample: { reason: 'NO_PHONE', note: 'Farmer says the phone is dead' },
    },
  ),
  seals: drv(
    'Goods & seals',
    'Every box: OK / BROKEN / MISSING / MISMATCH. A bad box opens SEAL_MISMATCH (refuse its lines).',
    {
      headers: IDEMPOTENCY_HEADER,
      requestExample: {
        packages: [{ packageId: IDS.document, result: 'OK' }],
        noDamageLeakShortage: true,
      },
    },
  ),
  photo: drv(
    'Proof photo at the farm gate',
    "One per slot (`gate`, `goods` …; the `delivery.minPhotos` setting). Upload with `purpose=logistics_evidence`; `sha256` = the app's hash of the exact bytes it sent — a mismatch with what media-service received → 422 `EVIDENCE_HASH_MISMATCH`.",
    {
      headers: IDEMPOTENCY_HEADER,
      requestExample: {
        receipt: 'eyJ…',
        sha256: 'a3f1…64 hex',
        lat: 16.8,
        lng: 81.26,
        capturedAt: '2026-12-03T05:10:00.000Z',
      },
    },
  ),
  lines: drv(
    'Confirm each line + Rx',
    'delivered + short + damaged + refused must equal the dispatched quantity (422 `LINES_MISMATCH`); prescription lines being delivered must be confirmed with the farmer (422 `RX_NOT_CONFIRMED`).',
    {
      headers: IDEMPOTENCY_HEADER,
      requestExample: {
        lines: [{ lineNo: 1, delivered: 12, short: 0, damaged: 0, refused: 0 }],
        rxConfirmedLineNos: [1],
      },
    },
  ),
  temperature: drv(
    'Final cold check',
    'One reading per logger box with min / max since the start (missing → DATA_INCOMPLETE). An excursion opens TEMP_EXCURSION; cold goods cannot be delivered then (refuse the lines or fail the stop).',
    {
      headers: IDEMPOTENCY_HEADER,
      requestExample: {
        readings: [
          {
            packageId: IDS.document,
            loggerSerial: 'LG-0042',
            currentC: 5.1,
            minC: 3.9,
            maxC: 6.8,
            readAt: '2026-12-03T05:11:00.000Z',
            source: 'MANUAL',
          },
        ],
      },
      success: { status: 200, description: 'Readings', example: { success: true, data: [] } },
    },
  ),
  handover: drv(
    'Ready to hand over',
    'Each step (code, seals, photos, lines, temperature) with `done`, per-box temperature, the hold flag and `canConfirm`.',
    {
      success: {
        status: 200,
        description: 'Summary',
        example: {
          success: true,
          data: {
            receiverName: null,
            holdActive: false,
            checks: [
              { key: 'code', done: true },
              { key: 'photos', done: false },
            ],
            perPackageTemp: [
              { packageId: IDS.document, loggerSerial: 'LG-0042', status: 'COMPLIANT' },
            ],
            canConfirm: false,
            status: 'VERIFIED',
            lastError: null,
          },
        },
      },
    },
  ),
  confirm: drv(
    'Confirm Delivery',
    'Saga: the evidence is frozen and warehouse delivers it (`sourceRef` = this visit). 200 DELIVERED; **202 CONFIRMING** when warehouse did not answer (shown as "Saved, confirming…", retried automatically); 200 SYNC_REJECTED when warehouse refused (goods may be with the farmer: "Recorded, under review"; LOG decides). After Request help: 200 OVERRIDE_PENDING. On hold → 423 before anything is stored. Send `X-Device-Time` (device clock when sending): the farm-side time is corrected for a wrong phone clock. A repeat returns the current state.',
    {
      headers: {
        'X-Device-Time': { description: 'Device clock when sending (ISO 8601).', required: false },
      },
      requestExample: {
        receiverName: 'Sita Devi',
        handoverPoint: 'Shed 2 gate',
        capturedAt: '2026-12-03T05:12:00.000Z',
      },
      success: {
        status: 200,
        description: 'Delivered (202 = confirming)',
        example: { success: true, data: { ...visit, status: 'DELIVERED', warehouseSync: 'DONE' } },
      },
      errors: [404, 409, 422, 503],
    },
  ),
  receipt: drv(
    'Delivery receipt',
    '"Delivered with care": my last attempt at this stop; `underReview` when LOG still has to decide.',
  ),
  reasons: drv(
    'Failure reasons',
    'Active reasons (setting `delivery.failureReasons`): photo required, contact attempts needed, proposed next step.',
    {
      success: {
        status: 200,
        description: 'Reasons',
        example: {
          success: true,
          data: [
            {
              code: 'CUS-01',
              label: 'Customer not available',
              requiresPhoto: true,
              minContactAttempts: 2,
              proposedAction: 'REATTEMPT',
              active: true,
            },
          ],
        },
      },
      errors: [],
    },
  ),
  contactAttempt: drv(
    'Log a contact attempt',
    'Calls / messages before failing a stop (some reasons need them).',
    {
      requestExample: { channel: 'CALL', outcome: 'NO_ANSWER' },
      success: {
        status: 200,
        description: 'Logged',
        example: {
          success: true,
          data: { contactId: IDS.document, at: '2026-12-03T05:20:00.000Z' },
        },
      },
    },
  ),
  fail: drv(
    'Cannot deliver',
    "The reason's rules apply (422 `PHOTO_REQUIRED`, `CONTACT_ATTEMPTS_REQUIRED`). Warehouse records the failed attempt (idempotent per attempt); a timeout stays FAILING and is retried. LOG decides re-attempt or return.",
    {
      headers: IDEMPOTENCY_HEADER,
      requestExample: {
        reasonCode: 'CUS-01',
        note: 'Gate locked, nobody answers',
        photoReceipts: ['eyJ…'],
        lat: 16.8,
        lng: 81.26,
      },
      success: {
        status: 200,
        description: 'Failed',
        example: {
          success: true,
          data: {
            ...visit,
            status: 'FAILED',
            proposedAction: 'REATTEMPT',
            message: 'LOG will confirm the next step',
          },
        },
      },
    },
  ),
};

export const visitsDocs = (
  aud: Audience,
): Record<'list' | 'evidence' | 'override' | 'live', RouteDocs> => ({
  list: {
    tag: tagOf(aud, VISITS_AREA),
    summary: 'Stops needing LOG',
    description:
      'Default: OVERRIDE_PENDING, SYNC_REJECTED and CONFIRMING visits of the nodes in scope; `tripId` = every visit of one trip.',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.exceptions_manage',
    success: {
      status: 200,
      description: 'Visits',
      paginated: true,
      example: { success: true, data: [visit], meta: { nextCursor: null, limit: 20 } },
    },
    errors: [422],
  },
  evidence: {
    tag: tagOf(aud, VISITS_AREA),
    summary: 'Delivery evidence',
    description:
      'Photos (5-minute links, both hashes), signature, readings, contact attempts, seals, lines and the time trail (device capture, skew, receipt).',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.exceptions_manage',
    success: { status: 200, description: 'Evidence', example: { success: true, data: visit } },
    errors: [404, 503],
  },
  override: {
    tag: tagOf(aud, VISITS_AREA),
    summary: 'Override-deliver a stop',
    description:
      "For OVERRIDE_PENDING (driver asked for help) and SYNC_REJECTED visits, after the dispatcher spoke to the farmer: warehouse delivers by override with the driver's evidence (second approval in W3.10); the exceptions are resolved. GLOBAL only.",
    auth: AUTH_GLOBAL,
    permission: 'logistics.delivery_override',
    requestExample: { reason: 'Farmer confirmed receipt on a call; phone was dead' },
    success: {
      status: 200,
      description: 'Delivered',
      example: { success: true, data: { visitId: IDS.document, status: 'DELIVERED' } },
    },
    errors: [404, 409, 422, 503],
  },
  live: {
    tag: tagOf(aud, VISITS_AREA),
    summary: 'Live board',
    description:
      'Running trips of the nodes in scope: driver, last GPS position, stops delivered / failed / waiting for sync.',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.exceptions_manage',
    success: {
      status: 200,
      description: 'Trips',
      example: {
        success: true,
        data: [
          {
            tripId: IDS.trip,
            tripNo: 'TRP-2612-0042',
            warehouseId: IDS.warehouse,
            driver: { driverId: IDS.driver, name: 'Ravi Kumar' },
            departedAt: '2026-12-03T03:42:00.000Z',
            stops: 9,
            delivered: 3,
            failed: 0,
            pendingSync: 1,
            lastPosition: { lat: 16.8, lng: 81.26, at: '2026-12-03T05:20:00.000Z' },
          },
        ],
      },
    },
    errors: [422],
  },
});
