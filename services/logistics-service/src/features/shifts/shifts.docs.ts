import type { RouteDocs } from '@farmx/common/server';

import {
  AUTH_DRIVER,
  AUTH_STAFF,
  DRIVER_TAG,
  IDEMPOTENCY_HEADER,
  IDS,
  tagOf,
} from '../../docs/shared.js';
import type { Audience } from '../../middleware/guards.js';

export const SHIFTS_AREA = 'Shifts';

const shift = {
  shiftId: IDS.shift,
  driverId: IDS.driver,
  vehicleId: IDS.vehicle,
  warehouseId: IDS.warehouse,
  status: 'OPEN',
  startedAt: '2026-12-03T03:05:00.000Z',
  endedAt: null,
  startOdometerKm: 48_211,
  endOdometerKm: null,
  coldBlocked: false,
  coldBlockedReasons: [],
  lastPosition: { lat: 16.7547, lng: 81.6826, at: '2026-12-03T03:20:00.000Z' },
  longShiftFlaggedAt: null,
  closeReason: null,
  version: 0,
};
const vehicle = {
  vehicleId: IDS.vehicle,
  regNo: 'AP39TX4521',
  vehicleClass: 'LCV',
  refrigerated: true,
  fleetStatus: 'ACTIVE',
  eligible: true,
  coldEligible: true,
  reasons: [],
};

export const driverShiftsDocs: {
  sheet: RouteDocs;
  start: RouteDocs;
  current: RouteDocs;
  pings: RouteDocs;
} = {
  sheet: {
    tag: DRIVER_TAG(SHIFTS_AREA),
    summary: 'Start Shift sheet',
    description:
      "Everything the Start Shift screen shows: node, vehicle (the running trip's, else the default one) and choices, last odometer + whether a photo is required, the checklist (ALL + REFRIGERATED items for a reefer), consent state and eligibility. `openShift` is set when a shift is already running.",
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Sheet',
      example: {
        success: true,
        data: {
          driver: { driverId: IDS.driver, name: 'Ravi Kumar' },
          node: {
            id: IDS.warehouse,
            code: 'TNK',
            name: 'Tanuku Depot',
            city: 'Tanuku',
            district: 'West Godavari',
            stateCode: 'AP',
          },
          openShift: null,
          tripId: IDS.trip,
          vehicle,
          vehicleChoices: [vehicle],
          odometer: { lastKm: 48_190, photoRequired: true },
          checklist: {
            templates: [
              { code: 'DEFAULT_ALL', version: 0 },
              { code: 'DEFAULT_REFRIGERATED', version: 0 },
            ],
            items: [
              {
                key: 'brakes',
                label: 'Brakes working',
                kind: 'CHECK',
                required: true,
                blocking: true,
                coldOnly: false,
              },
            ],
          },
          consent: { required: false, requiredVersion: 1, acceptedVersion: 1 },
          eligibility: { driverOk: true, vehicleOk: true, coldOk: true, reasons: [] },
        },
      },
    },
  },
  start: {
    tag: DRIVER_TAG(SHIFTS_AREA),
    summary: 'Start my shift',
    description:
      'Needs location (422 `LOCATION_REQUIRED` → the app shows the "Allow location" popup), the current consent (`CONSENT_REQUIRED`), an allowed ACTIVE vehicle (`VEHICLE_NOT_ALLOWED` / `VEHICLE_NOT_ACTIVE`), eligible driver and vehicle (`DRIVER_INELIGIBLE` / `VEHICLE_INELIGIBLE` with reasons), the odometer photo (`ODOMETER_PHOTO_REQUIRED`, upload with `purpose=logistics_evidence`) and a reading not below the last one (`ODOMETER_BELOW_LAST`), and every required check (`CHECKLIST_INCOMPLETE`); a failed blocking check stops it (`VEHICLE_NOT_READY`). Cold-only problems (reefer checks, cold eligibility) open the shift with `coldBlocked` — no cold loads. One running shift per driver (409 `SHIFT_ALREADY_OPEN`) and per vehicle (409 `VEHICLE_IN_USE`).',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      vehicleId: IDS.vehicle,
      odometerKm: 48_211,
      odometerPhotoReceipt: 'eyJwdXJwb3NlIjoibG9naXN0aWNzX2V2aWRlbmNlIi4uLn0.c2ln',
      answers: [
        { key: 'brakes', ok: true },
        { key: 'fuel_pct', ok: true, value: 70 },
        { key: 'precool_c', ok: true, value: 5 },
      ],
      lat: 16.7547,
      lng: 81.6826,
      accuracyM: 12,
    },
    success: { status: 201, description: 'Shift started', example: { success: true, data: shift } },
    errors: [409, 422],
    errorExamples: {
      409: [
        {
          summary: 'Already running',
          message: 'Your shift is already running',
          details: { reason: 'SHIFT_ALREADY_OPEN' },
        },
        {
          summary: 'Vehicle taken',
          message: 'Another driver is on a shift with this vehicle',
          details: { reason: 'VEHICLE_IN_USE' },
        },
      ],
      422: [
        {
          summary: 'No location',
          message: 'Turn on location to start the shift',
          details: { reason: 'LOCATION_REQUIRED' },
        },
        {
          summary: 'Checklist',
          message: 'Answer every check',
          details: { reason: 'CHECKLIST_INCOMPLETE', missing: ['tyres'] },
        },
        {
          summary: 'Documents',
          message: 'Your documents are not complete or have expired',
          details: { reason: 'DRIVER_INELIGIBLE', reasons: ['DRIVING_LICENCE_EXPIRED'] },
        },
      ],
    },
  },
  current: {
    tag: DRIVER_TAG(SHIFTS_AREA),
    summary: 'My running shift',
    description: '`null` when no shift is running.',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: { status: 200, description: 'Shift or null', example: { success: true, data: shift } },
  },
  pings: {
    tag: DRIVER_TAG(SHIFTS_AREA),
    summary: 'Send GPS points',
    description:
      'Up to 200 points per call (the app batches and retries). Only points inside my running shift are kept (others are dropped, DPDP); warehouse stores each on the trip that was running at its time (out-of-order points are fine, repeats ignored, the last position only moves forward). Warehouse unreachable → 503 and nothing is acknowledged: send the same batch again. A departed trip with every stop done completes when I am back at the node (`completedTripIds`).',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    requestExample: {
      points: [
        { lat: 16.79, lng: 81.31, accuracyM: 9, speedKmh: 42, at: '2026-12-03T04:10:00.000Z' },
      ],
    },
    success: {
      status: 200,
      description: 'Accepted',
      example: {
        success: true,
        data: { accepted: 1, dropped: 0, stored: 1, completedTripIds: [] },
      },
    },
    errors: [422, 503],
  },
};

export const shiftsDocs = (aud: Audience): { list: RouteDocs; detail: RouteDocs } => ({
  list: {
    tag: tagOf(aud, SHIFTS_AREA),
    summary: 'Driver shifts',
    description:
      "Newest first; scope = the driver's home warehouse at shift start (pool drivers: GLOBAL only).",
    auth: AUTH_STAFF(aud),
    permission: 'drivers.view',
    success: {
      status: 200,
      description: 'Shifts',
      paginated: true,
      example: {
        success: true,
        data: [{ ...shift, driverName: 'Ravi Kumar' }],
        meta: { nextCursor: null, limit: 20 },
      },
    },
    errors: [422],
  },
  detail: {
    tag: tagOf(aud, SHIFTS_AREA),
    summary: 'Shift detail',
    description: 'Checklist answers, start location and 5-minute links to the odometer photos.',
    auth: AUTH_STAFF(aud),
    permission: 'drivers.view',
    success: {
      status: 200,
      description: 'Shift',
      example: {
        success: true,
        data: {
          ...shift,
          driverName: 'Ravi Kumar',
          checklist: { templates: [{ code: 'DEFAULT_ALL', version: 0 }] },
          answers: [{ key: 'brakes', ok: true }],
          start: { lat: 16.7547, lng: 81.6826, accuracyM: 12 },
          startOdometerPhotoUrl: 'https://cdn.example/private/logistics/…?X-Amz-Signature=…',
          endOdometerPhotoUrl: null,
        },
      },
    },
    errors: [404],
  },
});
