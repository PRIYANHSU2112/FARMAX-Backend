import type { RouteDocs } from '@farmx/common/server';

import { AUTH_DRIVER, DRIVER_TAG, IDEMPOTENCY_HEADER, IDS } from '../../docs/shared.js';

export const TRIPS_AREA = 'Trips & route';

const trip = {
  tripId: IDS.trip,
  tripNo: 'TRP-2612-0042',
  type: 'STANDARD',
  status: 'PLANNED',
  warehouseId: IDS.warehouse,
  vehicleId: IDS.vehicle,
  stops: 9,
  plannedDepartAt: '2026-12-03T03:30:00.000Z',
  departedAt: null,
  completedAt: null,
  driverResponse: 'ACCEPTED',
  driverResponseAt: '2026-12-03T02:10:00.000Z',
  canRespond: true,
};
const node = {
  id: IDS.warehouse,
  code: 'TNK',
  name: 'Tanuku Depot',
  city: 'Tanuku',
  district: 'West Godavari',
  lat: 16.7547,
  lng: 81.6826,
};
const stop = {
  seq: 1,
  stopType: 'FARM',
  shipmentId: IDS.shipment,
  shipmentNo: 'SHP-2612-0187',
  name: 'Devi Poultry Farms',
  village: 'Bhimadole',
  district: 'Eluru',
  window: null,
  boxes: 4,
  units: 12,
  cold: true,
  status: 'DISPATCHED',
  done: false,
  holdActive: false,
  attemptNo: 1,
  distanceKm: 18.4,
  etaAt: '2026-12-03T05:12:00.000Z',
};
const NOT_OPEN = {
  message: 'The trip is DEPARTED; it can no longer be answered',
  details: { reason: 'TRIP_NOT_OPEN', status: 'DEPARTED' },
};

export const tripsDocs: {
  mine: RouteDocs;
  accept: RouteDocs;
  decline: RouteDocs;
  depot: RouteDocs;
  issue: RouteDocs;
  route: RouteDocs;
  navigation: RouteDocs;
} = {
  mine: {
    tag: DRIVER_TAG(TRIPS_AREA),
    summary: 'My trips',
    description:
      'The running trip (at most one PLANNED / LOADING / DEPARTED) and the 20 most recent ones, with my answer to each assignment. `canRespond` = Accept / Decline is still possible (before departure).',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: { status: 200, description: 'Trips', example: { success: true, data: [trip] } },
  },
  accept: {
    tag: DRIVER_TAG(TRIPS_AREA),
    summary: 'Accept the trip',
    description:
      'Answer for the CURRENT assignment (a reassignment asks again). Repeating it is a no-op. Dispatch sees it on the trip board (`logistics.trip_response.v1`).',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    success: { status: 200, description: 'Accepted', example: { success: true, data: trip } },
    errors: [404, 409],
    errorExamples: { 409: NOT_OPEN },
  },
  decline: {
    tag: DRIVER_TAG(TRIPS_AREA),
    summary: 'Decline the trip',
    description:
      'With a reason, before departure (also after accepting, until the pickup custody is submitted — Phase 3). Dispatch then reassigns.',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { reason: 'Vehicle breakdown on the way to the depot' },
    success: {
      status: 200,
      description: 'Declined',
      example: { success: true, data: { ...trip, driverResponse: 'DECLINED' } },
    },
    errors: [404, 409, 422],
    errorExamples: { 409: NOT_OPEN },
  },
  depot: {
    tag: DRIVER_TAG(TRIPS_AREA),
    summary: 'Back at depot',
    description:
      'Completes my DEPARTED trip when every stop is done (delivered, failed or returned); then Dispatch can give the next trip. The trip also completes by itself when GPS shows me back at the node (300 m) or when I end the shift. Repeating it is harmless.',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { lat: 16.7549, lng: 81.6824 },
    success: {
      status: 200,
      description: 'Completed',
      example: {
        success: true,
        data: { tripId: IDS.trip, status: 'COMPLETED', completedAt: '2026-12-03T11:40:00.000Z' },
      },
    },
    errors: [404, 409, 503],
    errorExamples: {
      409: {
        message: 'Some stops are not finished yet',
        details: { reason: 'OPEN_STOPS', shipmentNos: ['SHP-2612-0190'] },
      },
    },
  },
  issue: {
    tag: DRIVER_TAG(TRIPS_AREA),
    summary: 'Report an issue (W18.07)',
    description:
      'Breakdown (HIGH), accident (CRITICAL) or road block (MEDIUM) on my running trip, or on one of my running trips by `tripId`: opens a control-tower exception (`logistics.exception_raised.v1`). One open exception per type and trip: a repeat returns it (`created: false`). 409 `NO_ACTIVE_TRIP` / `TRIP_NOT_RUNNING`; a trip of another driver → 404.',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      type: 'BREAKDOWN',
      note: 'Clutch failed near Eluru bypass',
      lat: 16.7107,
      lng: 81.0952,
    },
    success: {
      status: 200,
      description: 'Reported',
      example: {
        success: true,
        data: {
          exceptionId: IDS.document,
          created: true,
          type: 'BREAKDOWN',
          severity: 'HIGH',
          tripId: IDS.trip,
          tripNo: 'TRP-2612-0042',
        },
      },
    },
    errors: [404, 409, 422],
    errorExamples: {
      409: { message: 'You have no running trip', details: { reason: 'NO_ACTIVE_TRIP' } },
    },
  },
  route: {
    tag: DRIVER_TAG(TRIPS_AREA),
    summary: 'My route',
    description:
      'Stops of my running trip in order, with progress, cold / hold flags, boxes and estimates (road km = straight line × `geo.roadFactor`, time at `geo.avgSpeedKmh`) from `lat`/`lng` if sent, else the last GPS point, else the node. `plannedKm` = node → stops → node. No running trip → `trip: null` (empty state: contacts, End Shift, past deliveries). Slot windows are Future (`window: null`).',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Route',
      example: {
        success: true,
        data: {
          trip: {
            tripId: IDS.trip,
            tripNo: 'TRP-2612-0042',
            status: 'DEPARTED',
            driverResponse: 'ACCEPTED',
            node,
            vehicle: {
              id: IDS.vehicle,
              regNo: 'AP39TX4521',
              vehicleClass: 'LCV',
              refrigerated: true,
            },
            plannedDepartAt: '2026-12-03T03:30:00.000Z',
            departedAt: '2026-12-03T03:42:00.000Z',
          },
          progress: { done: 3, total: 9 },
          plannedKm: 142.6,
          stops: [stop],
        },
      },
    },
    errors: [503],
  },
  navigation: {
    tag: DRIVER_TAG(TRIPS_AREA),
    summary: 'Navigate to a stop',
    description:
      'Live route card for one stop of my running trip: distance, drive time, ETA and a Google Maps link. The hold flag tells the driver not to hand over.',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Navigation',
      example: {
        success: true,
        data: {
          shipmentId: IDS.shipment,
          shipmentNo: 'SHP-2612-0187',
          status: 'DISPATCHED',
          holdActive: false,
          farm: { name: 'Devi Poultry Farms', village: 'Bhimadole', district: 'Eluru' },
          dest: { lat: 16.8, lng: 81.26, formatted: 'Plot 4, Bhimadole' },
          distanceKm: 18.4,
          driveMin: 37,
          etaAt: '2026-12-03T05:12:00.000Z',
          navigationUrl:
            'https://www.google.com/maps/dir/?api=1&destination=16.8,81.26&travelmode=driving',
        },
      },
    },
    errors: [404, 503],
  },
};
