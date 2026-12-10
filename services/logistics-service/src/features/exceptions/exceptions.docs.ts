import type { RouteDocs } from '@farmx/common/server';

import { AUTH_STAFF, IDS, tagOf } from '../../docs/shared.js';
import type { Audience } from '../../middleware/guards.js';

export const EXCEPTIONS_AREA = 'Exceptions';

const exception = {
  exceptionId: IDS.document,
  type: 'TEMP_EXCURSION',
  refType: 'reading',
  refId: IDS.document,
  severity: 'HIGH',
  status: 'OPEN',
  title: 'Logger LG-0042 at 9.4 °C at pickup (allowed 2–8 °C)',
  warehouseId: IDS.warehouse,
  driverId: IDS.driver,
  tripId: IDS.trip,
  shipmentId: IDS.shipment,
  details: { loggerSerial: 'LG-0042', currentC: 9.4, range: { minC: 2, maxC: 8 } },
  raisedAt: '2026-12-03T03:40:00.000Z',
  ackBy: null,
  ackAt: null,
  resolvedBy: null,
  resolvedAt: null,
  resolution: null,
  version: 0,
};
const TYPES =
  'Types: `CUSTODY_ISSUE` (damage / missing at pickup), `TEMP_EXCURSION` (logger out of range), `READINESS_FAILED` (vehicle failed a blocking check at shift start), `LONG_SHIFT` (14 h with a running trip), `SEAL_MISMATCH` (broken seal at the farm), `OTP_OVERRIDE_REQUESTED` (driver asked for help), `DELIVERY_SYNC_REJECTED` / `DELIVERY_SYNC_STUCK` (warehouse refused / never confirmed a handover), `ASSET_UNRETURNED` (shippers / loggers not back at shift end), `BREAKDOWN` / `ACCIDENT` / `ROAD_BLOCK` (D-75: the driver reported it on the trip; `refType` trip). One open exception per subject; raising it again does not duplicate it.';

export const exceptionsDocs = (
  aud: Audience,
): { list: RouteDocs; detail: RouteDocs; ack: RouteDocs; resolve: RouteDocs } => ({
  list: {
    tag: tagOf(aud, EXCEPTIONS_AREA),
    summary: 'Exceptions queue',
    description: `Control-tower queue (LOG), newest first; without \`status\` only open ones (OPEN + ACKNOWLEDGED). Scope = the node of the exception (none: GLOBAL only). ${TYPES}`,
    auth: AUTH_STAFF(aud),
    permission: 'logistics.exceptions_manage',
    success: {
      status: 200,
      description: 'Exceptions',
      paginated: true,
      example: { success: true, data: [exception], meta: { nextCursor: null, limit: 20 } },
    },
    errors: [422],
  },
  detail: {
    tag: tagOf(aud, EXCEPTIONS_AREA),
    summary: 'Exception detail',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.exceptions_manage',
    success: { status: 200, description: 'Exception', example: { success: true, data: exception } },
    errors: [404],
  },
  ack: {
    tag: tagOf(aud, EXCEPTIONS_AREA),
    summary: 'Acknowledge an exception',
    description: 'OPEN → ACKNOWLEDGED (someone is on it). Optimistic lock, audited.',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.exceptions_manage',
    requestExample: { expectedVersion: 0 },
    success: {
      status: 200,
      description: 'Acknowledged',
      example: { success: true, data: { ...exception, status: 'ACKNOWLEDGED', version: 1 } },
    },
    errors: [404, 409],
  },
  resolve: {
    tag: tagOf(aud, EXCEPTIONS_AREA),
    summary: 'Resolve an exception',
    description:
      'With the resolution text (what was done). A custody issue resolved by the supervisor resolves its exception automatically.',
    auth: AUTH_STAFF(aud),
    permission: 'logistics.exceptions_manage',
    requestExample: {
      resolution: 'Box re-packed with fresh coolant; logger restarted',
      expectedVersion: 1,
    },
    success: {
      status: 200,
      description: 'Resolved',
      example: { success: true, data: { ...exception, status: 'RESOLVED', version: 2 } },
    },
    errors: [404, 409, 422],
  },
});
