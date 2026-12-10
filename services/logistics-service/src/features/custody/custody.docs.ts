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

export const CUSTODY_AREA = 'Pickup custody';

const box = {
  packageId: IDS.document,
  boxNo: 1,
  label: 'SHP-2612-0187-1',
  shipperTag: 'SHPR-00121',
  loggerSerial: 'LG-0042',
  sealNo: 'S-778812',
  shipmentId: IDS.shipment,
  shipmentNo: 'SHP-2612-0187',
  cold: true,
  holdActive: false,
  tempRange: { minC: 2, maxC: 8 },
  scanned: true,
  needsReading: true,
};
const view = {
  custodyId: IDS.document,
  kind: 'PICKUP',
  status: 'DRAFT',
  step: 'TEMPERATURE',
  node: {
    id: IDS.warehouse,
    code: 'TNK',
    name: 'Tanuku Depot',
    city: 'Tanuku',
    district: 'West Godavari',
    lat: 16.75,
    lng: 81.68,
  },
  tripId: IDS.trip,
  tripNo: 'TRP-2612-0042',
  tripStatus: 'LOADING',
  expectedCount: 22,
  scannedCount: 22,
  boxes: [box],
  conditionItems: [{ key: 'packaging_intact', label: 'Boxes and shippers undamaged' }],
  checks: [{ key: 'packaging_intact', ok: true }],
  issues: [],
  readings: [],
  rejectReason: null,
  mileageStartKm: null,
  submittedAt: null,
  decidedAt: null,
  version: 3,
};
const STEPS =
  'Steps: SCAN (every box: shipper tag or box label `<shipmentNo>-<n>`; held shipments must not be loaded), CONDITION (every check of the `custody` setting; damage / missing → report an issue), TEMPERATURE (one in-range reading per logger box), ACCEPT (submit). After submit the node supervisor confirms (ACCEPTED: the trip may depart) or sends it back with a reason (DRAFT again).';

export const driverCustodyDocs: Record<
  'view' | 'scan' | 'unscan' | 'condition' | 'issue' | 'reading' | 'submit',
  RouteDocs
> = {
  view: {
    tag: DRIVER_TAG(CUSTODY_AREA),
    summary: 'Pickup custody of my trip',
    description: `The pickup stepper with every box of my trip and the current \`step\`. \`status\` NOT_STARTED until the first scan. ${STEPS}`,
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: { status: 200, description: 'Custody', example: { success: true, data: view } },
    errors: [404, 503],
  },
  scan: {
    tag: DRIVER_TAG(CUSTODY_AREA),
    summary: 'Scan a box',
    description:
      'The first scan starts the pickup (DRAFT). 422 `UNKNOWN_SHIPPER` (not on my trip), 422 `SHIPMENT_ON_HOLD` (do not load), 409 `ALREADY_SCANNED`, 409 `TRIP_NOT_OPEN` (departed).',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { code: 'SHPR-00121' },
    success: {
      status: 200,
      description: 'Custody',
      example: { success: true, data: { ...view, step: 'SCAN' } },
    },
    errors: [404, 409, 422, 503],
  },
  unscan: {
    tag: DRIVER_TAG(CUSTODY_AREA),
    summary: 'Undo a scan',
    description: 'While the pickup is a DRAFT.',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    success: { status: 200, description: 'Custody', example: { success: true, data: view } },
    errors: [404, 409],
  },
  condition: {
    tag: DRIVER_TAG(CUSTODY_AREA),
    summary: 'Confirm the condition checks',
    description:
      'Replaces the answers (keys from the `custody` setting). A failed check must be reported as an issue before submitting.',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      checks: [
        { key: 'packaging_intact', ok: true },
        { key: 'seals_intact', ok: true },
      ],
    },
    success: { status: 200, description: 'Custody', example: { success: true, data: view } },
    errors: [404, 409, 422],
  },
  issue: {
    tag: DRIVER_TAG(CUSTODY_AREA),
    summary: 'Report damage or missing goods',
    description:
      'Opens a CUSTODY_ISSUE exception (LOG and the supervisor see it). Submit is blocked until the supervisor resolves it. Photos: `purpose=logistics_evidence`.',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      type: 'DAMAGE',
      packageIds: [IDS.document],
      note: 'Shipper lid cracked',
      photoReceipts: [],
    },
    success: { status: 200, description: 'Custody', example: { success: true, data: view } },
    errors: [404, 409, 422],
  },
  reading: {
    tag: DRIVER_TAG(CUSTODY_AREA),
    summary: 'Record a logger reading',
    description:
      'One per logger box, judged against the box range frozen at packing (min / max optional at pickup). An out-of-range value is stored as EXCURSION and opens a TEMP_EXCURSION exception: submit is blocked until LOG clears it. A repeat with the same logger + time is a no-op. 422 `LOGGER_MISMATCH`, 409 `NOT_SCANNED`.',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      packageId: IDS.document,
      loggerSerial: 'LG-0042',
      currentC: 4.6,
      minC: 3.9,
      maxC: 5.2,
      loggerStarted: true,
      batteryPct: 87,
      readAt: '2026-12-03T03:35:00.000Z',
      source: 'MANUAL',
    },
    success: {
      status: 200,
      description: 'Reading',
      example: {
        success: true,
        data: {
          readingId: IDS.document,
          packageId: IDS.document,
          loggerSerial: 'LG-0042',
          stage: 'PICKUP',
          currentC: 4.6,
          minC: 3.9,
          maxC: 5.2,
          range: { minC: 2, maxC: 8 },
          status: 'COMPLIANT',
          loggerStarted: true,
          batteryPct: 87,
          readAt: '2026-12-03T03:35:00.000Z',
          receivedAt: '2026-12-03T03:35:02.000Z',
          source: 'MANUAL',
        },
      },
    },
    errors: [404, 409, 422],
  },
  submit: {
    tag: DRIVER_TAG(CUSTODY_AREA),
    summary: 'Submit the pickup',
    description:
      'Needs my running shift on the trip vehicle (409 `SHIFT_REQUIRED` / `VEHICLE_MISMATCH`), every box scanned (422 `SCANS_INCOMPLETE`), every check OK (422 `CONDITION_INCOMPLETE`), no open issue (409 `OPEN_ISSUES`), an in-range reading per logger (422 `READINGS_INCOMPLETE`, 409 `TEMP_EXCURSION`) and cold loads allowed on this shift (422 `COLD_BLOCKED`). Then the supervisor confirms.',
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: { mileageStartKm: 48_215, lat: 16.7547, lng: 81.6826 },
    success: {
      status: 200,
      description: 'Submitted',
      example: { success: true, data: { ...view, status: 'SUBMITTED', step: 'DONE' } },
    },
    errors: [404, 409, 422],
  },
};

/** D-67 Phase 7: the node-drop stepper (same steps at the destination; `stopRef` = destination). */
export const DROP_AREA = 'Node drop';
const DROP_NOTE =
  " **Node drop of a TRANSFER trip** (`/drops/{stopRef}/custody`, `stopRef` = destination warehouse id): written while the trip is DEPARTED; the boxes are the transfers' boxes (labels `<trNo>-<boxNo>`); readings are stage DROP (min / max required); the destination supervisor confirms, then the transfer can be received.";
const dropDoc = (doc: RouteDocs, summary: string): RouteDocs => ({
  ...doc,
  tag: DRIVER_TAG(DROP_AREA),
  summary,
  description: `${doc.description ?? ''}${DROP_NOTE}`,
});
export const dropDocs: Record<keyof typeof driverCustodyDocs, RouteDocs> = {
  view: dropDoc(driverCustodyDocs.view, 'Node drop stepper'),
  scan: dropDoc(driverCustodyDocs.scan, 'Scan a box at the node drop'),
  unscan: dropDoc(driverCustodyDocs.unscan, 'Undo a node-drop scan'),
  condition: dropDoc(driverCustodyDocs.condition, 'Node drop condition checks'),
  issue: dropDoc(driverCustodyDocs.issue, 'Report damage / missing at the node drop'),
  reading: dropDoc(driverCustodyDocs.reading, 'Logger reading at the node drop'),
  submit: {
    ...dropDoc(driverCustodyDocs.submit, 'Hand over at the node'),
    requestExample: { lat: 16.75, lng: 81.68 },
  },
};

export const custodyDocs = (
  aud: Audience,
): {
  list: RouteDocs;
  detail: RouteDocs;
  confirm: RouteDocs;
  reject: RouteDocs;
  resolveIssue: RouteDocs;
  coldChain: RouteDocs;
} => ({
  coldChain: {
    tag: tagOf(aud, CUSTODY_AREA),
    summary: 'Cold chain of a trip (W18.12)',
    description:
      'Logger readings of one trip (pickup, node drops, farm handovers; oldest first, at most 500) with its TEMP_EXCURSION exceptions and a summary (min / max °C seen, excursions, open exceptions). A trip outside your scope → 404.',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.consignment_view',
    success: {
      status: 200,
      description: 'Cold-chain record',
      example: {
        success: true,
        data: {
          tripId: IDS.trip,
          tripNo: 'TRP-2612-0042',
          status: 'DEPARTED',
          warehouseId: IDS.warehouse,
          vehicleId: IDS.vehicle,
          summary: {
            readings: 2,
            excursions: 1,
            openExceptions: 1,
            minC: 4.5,
            maxC: 11,
            lastReadAt: '2026-12-10T05:40:00.000Z',
          },
          readings: [
            {
              readingId: IDS.document,
              packageId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9c0b',
              loggerSerial: 'LG-7781',
              stage: 'PICKUP',
              currentC: 4.5,
              minC: null,
              maxC: null,
              range: { minC: 2, maxC: 8 },
              status: 'COMPLIANT',
              loggerStarted: true,
              batteryPct: 81,
              readAt: '2026-12-10T03:40:00.000Z',
              receivedAt: '2026-12-10T03:40:05.000Z',
              source: 'MANUAL',
            },
          ],
          excursions: [
            {
              exceptionId: IDS.document,
              type: 'TEMP_EXCURSION',
              severity: 'HIGH',
              status: 'OPEN',
              title: 'Logger LG-7781 at 11 °C at pickup (SHP-2612-0091-1)',
              tripId: IDS.trip,
              raisedAt: '2026-12-10T05:40:02.000Z',
            },
          ],
        },
      },
    },
    errors: [404],
  },
  list: {
    tag: tagOf(aud, CUSTODY_AREA),
    summary: 'Pickups to confirm',
    description:
      'Custodies at the nodes in scope; default `status=SUBMITTED` (waiting for the supervisor).',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.custody_ack',
    success: {
      status: 200,
      description: 'Custodies',
      paginated: true,
      example: {
        success: true,
        data: [
          {
            custodyId: IDS.document,
            kind: 'PICKUP',
            status: 'SUBMITTED',
            tripId: IDS.trip,
            warehouseId: IDS.warehouse,
            driverId: IDS.driver,
            driverName: 'Ravi Kumar',
            expectedCount: 22,
            submittedAt: '2026-12-03T03:50:00.000Z',
            rejectCount: 0,
            version: 4,
          },
        ],
        meta: { nextCursor: null, limit: 20 },
      },
    },
    errors: [422],
  },
  detail: {
    tag: tagOf(aud, CUSTODY_AREA),
    summary: 'Pickup detail',
    description:
      'Boxes with scans, condition answers, issues, logger readings, driver and vehicle.',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.custody_ack',
    success: {
      status: 200,
      description: 'Custody',
      example: { success: true, data: { ...view, status: 'SUBMITTED', step: 'DONE' } },
    },
    errors: [404, 503],
  },
  confirm: {
    tag: tagOf(aud, CUSTODY_AREA),
    summary: 'Confirm the pickup',
    description:
      'Dual acknowledgement (BR-09): SUBMITTED → ACCEPTED; warehouse marks the trip custody and issues its shippers / loggers; the trip may depart. 409 `CUSTODY_STALE` when the trip was reassigned or left meanwhile.',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.custody_ack',
    requestExample: { expectedVersion: 4 },
    success: {
      status: 200,
      description: 'Accepted',
      example: {
        success: true,
        data: {
          custodyId: IDS.document,
          status: 'ACCEPTED',
          decidedAt: '2026-12-03T03:55:00.000Z',
          version: 5,
        },
      },
    },
    errors: [404, 409],
  },
  reject: {
    tag: tagOf(aud, CUSTODY_AREA),
    summary: 'Send the pickup back',
    description:
      'Back to DRAFT with the reason (scans kept); the driver fixes it and submits again. Never a final refusal.',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.custody_ack',
    requestExample: {
      reason: 'Box 7 seal number does not match the packing slip',
      expectedVersion: 4,
    },
    success: {
      status: 200,
      description: 'Sent back',
      example: {
        success: true,
        data: {
          custodyId: IDS.document,
          status: 'DRAFT',
          rejectReason: 'Box 7 seal number does not match the packing slip',
          version: 5,
        },
      },
    },
    errors: [404, 409, 422],
  },
  resolveIssue: {
    tag: tagOf(aud, CUSTODY_AREA),
    summary: 'Resolve a reported issue',
    description:
      '`ACCEPT_AS_IS`, `REMOVE_PACKAGES` (take them off the trip in Dispatch) or `REPACKED`; resolves its exception.',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.custody_ack',
    requestExample: { action: 'REPACKED', note: 'Shipper replaced with SHPR-00133' },
    success: {
      status: 200,
      description: 'Resolved',
      example: {
        success: true,
        data: { issueId: IDS.document, status: 'RESOLVED', resolution: 'REPACKED' },
      },
    },
    errors: [404, 409, 422],
  },
});
