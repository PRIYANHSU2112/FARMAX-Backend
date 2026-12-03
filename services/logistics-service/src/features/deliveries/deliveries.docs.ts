import type { RouteDocs } from '@farmx/common/server';

import { AUTH_DRIVER, DRIVER_TAG, IDS } from '../../docs/shared.js';

export const DELIVERIES_AREA = 'Deliveries & scan';

const row = {
  shipmentId: IDS.shipment,
  shipmentNo: 'SHP-2612-0187',
  status: 'DELIVERED',
  tab: 'COMPLETED',
  cold: true,
  units: 12,
  boxes: 4,
  customer: { name: 'Sita Devi', farmName: 'Devi Poultry Farms' },
  village: 'Bhimadole',
  district: 'Eluru',
  trip: { id: IDS.trip, tripNo: 'TRP-2612-0042' },
  outForDeliveryAt: '2026-12-03T04:40:00.000Z',
  deliveredAt: '2026-12-03T05:15:00.000Z',
  updatedAt: '2026-12-03T05:15:00.000Z',
};

export const deliveriesDocs: { list: RouteDocs; detail: RouteDocs; scan: RouteDocs } = {
  list: {
    tag: DRIVER_TAG(DELIVERIES_AREA),
    summary: 'My deliveries',
    description:
      'Shipments of my trips, newest trip first. Tabs: `IN_DELIVERY` (dispatched / out for delivery), `COMPLETED` (delivered), `PENDING` (waiting to depart, or failed and to be tried again), `CANCELLED` (cancelled / returned to warehouse), `ALL`. `q` searches shipment no., farm or customer name and trip no. Keyset paging (`meta.nextCursor`).',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Deliveries',
      paginated: true,
      example: { success: true, data: [row], meta: { nextCursor: null, limit: 20 } },
    },
    errors: [422, 503],
  },
  detail: {
    tag: DRIVER_TAG(DELIVERIES_AREA),
    summary: 'One of my deliveries',
    description: 'Farm, address, boxes, attempt and trip of a shipment on one of my trips.',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Delivery',
      example: {
        success: true,
        data: {
          shipmentId: IDS.shipment,
          shipmentNo: 'SHP-2612-0187',
          orderNo: 'ORD-26-1048832',
          status: 'DELIVERED',
          tab: 'COMPLETED',
          holdActive: false,
          cold: true,
          attemptNo: 2,
          units: 12,
          weightKg: 54.2,
          boxes: 4,
          outForDeliveryAt: '2026-12-03T04:40:00.000Z',
          deliveredAt: '2026-12-03T05:15:00.000Z',
          customer: { name: 'Sita Devi', farmName: 'Devi Poultry Farms' },
          address: {
            line1: 'Plot 4',
            village: 'Bhimadole',
            mandal: null,
            district: 'Eluru',
            pinCode: '534425',
            formatted: 'Plot 4, Bhimadole',
            lat: 16.8,
            lng: 81.26,
          },
          trip: { id: IDS.trip, tripNo: 'TRP-2612-0042', status: 'COMPLETED' },
        },
      },
    },
    errors: [404, 503],
  },
  scan: {
    tag: DRIVER_TAG(DELIVERIES_AREA),
    summary: 'Scan a code',
    description:
      'Shipment no. → `OPEN_STOP` when on my running trip, else `NOT_ON_MY_TRIP`; trip no. → `OPEN_TRIP` / `NOT_MINE`; unit QR → `VERIFY` with `verifyPath` (public verification). Shipper tags and loggers come with pickup custody (Phase 3). Unknown → 404 `UNKNOWN_CODE`.',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Code',
      example: {
        success: true,
        data: {
          type: 'SHIPMENT',
          refId: IDS.shipment,
          code: 'SHP-2612-0187',
          onMyTrip: true,
          tripId: IDS.trip,
          nextAction: 'OPEN_STOP',
          verifyPath: null,
        },
      },
    },
    errors: [404, 503],
    errorExamples: { 404: { message: 'Code not found', details: { reason: 'UNKNOWN_CODE' } } },
  },
};
