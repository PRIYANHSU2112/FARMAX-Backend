import type { RouteDocs } from '@farmx/common/server';

import { AUTH_DRIVER, DRIVER_TAG, IDEMPOTENCY_HEADER, IDS } from '../../docs/shared.js';

export const CLOSING_AREA = 'End shift';

const trip = {
  tripId: IDS.trip,
  tripNo: 'TRP-2612-0042',
  status: 'DEPARTED',
  stops: 9,
  delivered: 7,
  rescheduled: 1,
  pendingSync: 1,
  openStops: [],
  assets: { issued: 3, returned: 1 },
};

export const closingDocs: { sheet: RouteDocs; returnScan: RouteDocs; end: RouteDocs } = {
  sheet: {
    tag: DRIVER_TAG(CLOSING_AREA),
    summary: 'End Shift sheet',
    description:
      'Trips of my running shift with delivered / rescheduled / still-syncing stops, stops without an outcome (`openStops`: they block the end), shippers and loggers issued vs returned, goods to bring back, the start odometer and whether a photo is required. Paid trip km come in the statement (Phase 6; `tripKm` null).',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Sheet',
      example: {
        success: true,
        data: {
          shift: { shiftId: IDS.shift, status: 'OPEN', startOdometerKm: 48_211 },
          odometer: { startKm: 48_211, photoRequired: true },
          tripKm: null,
          trips: [trip],
          goodsBack: 1,
          assets: { issued: 3, returned: 1 },
          canEnd: true,
        },
      },
    },
    errors: [409],
  },
  returnScan: {
    tag: DRIVER_TAG(CLOSING_AREA),
    summary: 'Return a shipper or logger',
    description:
      'Scan its tag at the node: warehouse marks it RETURNED (422 `UNKNOWN_ASSET` / `NOT_ON_YOUR_TRIP`, 409 `ALREADY_RETURNED`).',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { code: 'SHPR-00121' },
    success: {
      status: 200,
      description: 'Returned',
      example: {
        success: true,
        data: { assetId: IDS.document, tag: 'SHPR-00121', kind: 'SHIPPER', status: 'RETURNED' },
      },
    },
    errors: [409, 422, 503],
  },
  end: {
    tag: DRIVER_TAG(CLOSING_AREA),
    summary: 'End my shift',
    description:
      'Every stop needs an outcome (409 `OPEN_STOPS` with the shipment numbers); stops still confirming / failing in warehouse or waiting for LOG count as done. Odometer not below the start (422 `ODOMETER_BELOW_START`) with its photo (`ODOMETER_PHOTO_REQUIRED`). The running trip is completed in warehouse (`tripCompletion` COMPLETED) or completed automatically once the last stop is synced (PENDING). Unreturned shippers / loggers raise ASSET_UNRETURNED (they never block).',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      odometerKm: 48_336,
      odometerPhotoReceipt: 'eyJ…',
      coolantReturned: 6,
      lat: 16.7547,
      lng: 81.6826,
    },
    success: {
      status: 200,
      description: 'Shift closed',
      example: {
        success: true,
        data: {
          shift: { shiftId: IDS.shift, status: 'CLOSED', endOdometerKm: 48_336 },
          tripCompletion: 'PENDING',
          unreturnedAssets: 2,
        },
      },
    },
    errors: [409, 422, 503],
  },
};
