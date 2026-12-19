import { AppError, type ErrorCode, ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';
import type {
  DispatchDriverChangedV1,
  DispatchTripChangedV1,
  DispatchVehicleChangedV1,
} from '@farmx/infra/events';

import type { LogisticsConfig } from '../config/index.js';

/** warehouse `GET /internal/wms/driver/drivers?ids=` row (names and phones stay in warehouse). */
export interface DriverContact {
  driverId: string;
  name: string;
  phone: string;
  licenceNo: string | null;
  warehouse: {
    id: string;
    code: string;
    name: string;
    city: string | null;
    district: string | null;
    stateCode: string | null;
  } | null;
}

export interface SyncPage<T> {
  items: T[];
  nextAfter: string | null;
}

export type SyncKind = 'drivers' | 'vehicles' | 'trips';
export interface SyncItem {
  drivers: DispatchDriverChangedV1;
  vehicles: DispatchVehicleChangedV1;
  trips: DispatchTripChangedV1;
}

/** warehouse `GET /internal/wms/driver/costing` row (D-80 P8). */
export interface CostingUnit {
  id: string;
  no: string;
  warehouseId: string;
  completedAt: string;
  vehicleId: string | null;
  vehicleTypeCode: string | null;
  driverType: string | null;
  /** Tolls + other expenses of the trip; courier: its planned cost. */
  expensePaise: number | null;
  /** 0 = no GPS points. */
  gpsKm: number;
  shipments: { shipmentId: string; orderId: string; pinCode: string | null }[];
}

/** One box of a shipment (warehouse `WmsPackage`). */
export interface Package {
  packageId: string;
  boxNo: number;
  packageType: string;
  shipperTag: string | null;
  loggerSerial: string | null;
  sealNo: string | null;
  coolantCount: number;
  tempRange: { minC: number | null; maxC: number | null };
}

/** One drop of a trip (warehouse `driverStops`). */
export interface Stop {
  seq: number;
  shipmentId: string;
  shipmentNo: string;
  orderNo: string | null;
  status: string;
  holdActive: boolean;
  cold: boolean;
  attemptNo: number;
  units: number;
  weightKg: number;
  boxes: number;
  packages: Package[];
  outForDeliveryAt: string | null;
  deliveredAt: string | null;
  customer: { name: string | null; farmName: string | null };
  address: {
    line1: string | null;
    village: string | null;
    mandal: string | null;
    district: string | null;
    pinCode: string | null;
    formatted: string | null;
    lat: number | null;
    lng: number | null;
  };
}

/** D-67 Phase 7: a node drop of a TRANSFER trip (one per destination warehouse). */
export interface Drop {
  seq: number;
  /** Destination warehouse id (the DROP custody's stopRef). */
  stopRef: string;
  warehouse: Manifest['warehouse'];
  dropCustodyStatus: string;
  transfers: {
    transferId: string;
    trNo: string;
    status: string;
    dropCustodyStatus: string;
    lines: number;
  }[];
  packages: {
    packageId: string;
    boxNo: number;
    packageType: string;
    shipperTag: string | null;
    loggerSerial: string | null;
    sealNo: string | null;
    coolantCount: number;
    tempRange: { minC: number | null; maxC: number | null };
    transferId: string;
    trNo: string;
  }[];
}

export interface Manifest {
  tripId: string;
  tripNo: string;
  type: string;
  status: string;
  assignmentVersion: number;
  driverResponse: string | null;
  plannedDepartAt: string | null;
  departedAt: string | null;
  etaAt: string | null;
  completedAt: string | null;
  warehouse: {
    id: string;
    code: string;
    name: string;
    city: string | null;
    district: string | null;
    lat: number | null;
    lng: number | null;
  } | null;
  vehicle: { id: string; regNo: string; vehicleClass: string; refrigerated: boolean } | null;
  lastPosition: { lat: number; lng: number; at: string } | null;
  stops: Stop[];
  /** TRANSFER trips only (empty otherwise). */
  drops?: Drop[];
}

export interface DeliveryRow {
  shipmentId: string;
  shipmentNo: string;
  status: string;
  tab: string;
  cold: boolean;
  units: number;
  boxes: number;
  customer: { name: string | null; farmName: string | null };
  village: string | null;
  district: string | null;
  trip: { id: string; tripNo: string };
  outForDeliveryAt: string | null;
  deliveredAt: string | null;
  updatedAt: string;
}

export interface OtpState {
  shipmentId: string;
  status: string;
  attemptNo: number;
  otp: {
    verified: boolean;
    verifiedAt: string | null;
    locked: boolean;
    expired: boolean;
    attemptsLeft: number;
    resendsLeft: number;
    resendAvailableAt: string;
  } | null;
}

/** Stop detail (warehouse `/internal/wms/driver/stops/:id`). */
export interface StopDetail extends Omit<Stop, 'seq'> {
  tripId: string;
  tripNo: string;
  receiver: { name: string | null; farmName: string | null; phone: string | null };
  lines: {
    lineNo: number;
    variantId: string;
    name: string | null;
    packLabel: string | null;
    imageUrl: string | null;
    qty: number;
    rxRequired: boolean;
    temperatureClass: string | null;
    lots: { batchNo: string | null; expiry: string | null; qty: number }[];
  }[];
  otp: OtpState['otp'];
}

/** Evidence of a driver-app handover sent to warehouse (confirm saga / LOG override). */
export interface Handover {
  sourceRef: string;
  receiverName: string;
  receivedLines: { lineNo: number; qty: number }[];
  mediaKeys: string[];
  signatureKey: string | null;
  lat: number | null;
  lng: number | null;
  occurredAt: string;
  tempStatus: string | null;
  arrivalTempC: number | null;
  handoverPoint: string | null;
}

export interface PingPoint {
  lat: number;
  lng: number;
  accuracyM?: number | null;
  speedKmh?: number | null;
  at: string;
}

const qs = (o: Record<string, string | number | undefined>) =>
  new URLSearchParams(
    Object.entries(o).flatMap(([k, v]): [string, string][] =>
      v === undefined ? [] : [[k, String(v)]],
    ),
  ).toString();

/**
 * warehouse-service `/internal/wms/driver/*` (fleet master + driver app, D-67). A 4xx from
 * warehouse (404 not your trip, 409 OPEN_STOPS …) is relayed as the same error; network errors
 * and 5xx → 503 (the app retries).
 */
export class WarehouseClient {
  constructor(private readonly deps: { config: LogisticsConfig; logger: Logger }) {}

  /** Names / phones / home warehouse of ≤ 100 drivers. Empty on failure (screens degrade). */
  async drivers(ids: readonly string[]): Promise<Map<string, DriverContact>> {
    if (ids.length === 0) return new Map();
    const query = ids.map((id) => `ids=${encodeURIComponent(id)}`).join('&');
    try {
      const rows = await this.call<DriverContact[]>('GET', `/internal/wms/driver/drivers?${query}`);
      return new Map(rows.map((r) => [r.driverId, r] as const));
    } catch (err) {
      this.deps.logger.warn({ err }, 'warehouse driver lookup failed');
      return new Map();
    }
  }

  /** One resync page (throws on failure: the job retries). */
  sync<K extends SyncKind>(kind: K, after: string | null): Promise<SyncPage<SyncItem[K]>> {
    return this.call(
      'GET',
      `/internal/wms/driver/sync/${kind}?${qs({ limit: 200, after: after ?? undefined })}`,
    );
  }

  manifest(driverId: string, tripId: string): Promise<Manifest> {
    return this.call('GET', `/internal/wms/driver/trips/${tripId}/manifest?${qs({ driverId })}`);
  }

  deliveries(
    driverId: string,
    q: { tab?: string; q?: string; cursor?: string; limit: number },
  ): Promise<{ items: DeliveryRow[]; nextCursor: string | null; limit: number }> {
    return this.call('GET', `/internal/wms/driver/deliveries?${qs({ driverId, ...q })}`);
  }

  delivery(
    driverId: string,
    shipmentId: string,
  ): Promise<
    Omit<Stop, 'seq'> & { tab: string; trip: { id: string; tripNo: string; status: string } }
  > {
    return this.call('GET', `/internal/wms/driver/deliveries/${shipmentId}?${qs({ driverId })}`);
  }

  summary(
    driverId: string,
    from: Date,
    to: Date,
  ): Promise<{ toPickUp: number; inTransit: number; delivered: number; failed: number }> {
    return this.call(
      'GET',
      `/internal/wms/driver/summary?${qs({ driverId, from: from.toISOString(), to: to.toISOString() })}`,
    );
  }

  scan(
    driverId: string,
    code: string,
  ): Promise<{
    type: 'SHIPMENT' | 'TRIP' | 'UNIT';
    refId: string;
    code: string;
    onMyTrip: boolean;
    tripId: string | null;
    nextAction: string;
  }> {
    return this.call('GET', `/internal/wms/driver/scan?${qs({ driverId, code })}`);
  }

  pings(
    driverId: string,
    points: readonly PingPoint[],
  ): Promise<{ stored: number; attributed: number; dropped: number; completedTripIds: string[] }> {
    return this.call('POST', '/internal/wms/driver/pings', { driverId, points });
  }

  completeTrip(
    driverId: string,
    tripId: string,
    reason: 'BACK_AT_DEPOT' | 'SHIFT_END',
  ): Promise<{ tripId: string; status: string; completedAt: string | null }> {
    return this.call('POST', `/internal/wms/driver/trips/${tripId}/complete`, { driverId, reason });
  }

  stop(driverId: string, shipmentId: string): Promise<StopDetail> {
    return this.call('GET', `/internal/wms/driver/stops/${shipmentId}?${qs({ driverId })}`);
  }

  startStop(driverId: string, shipmentId: string): Promise<OtpState> {
    return this.call('POST', `/internal/wms/driver/stops/${shipmentId}/start`, { driverId });
  }

  verifyOtp(driverId: string, shipmentId: string, otp: string): Promise<OtpState> {
    return this.call('POST', `/internal/wms/driver/stops/${shipmentId}/otp/verify`, {
      driverId,
      otp,
    });
  }

  resendOtp(driverId: string, shipmentId: string): Promise<OtpState> {
    return this.call('POST', `/internal/wms/driver/stops/${shipmentId}/otp/resend`, { driverId });
  }

  deliver(driverId: string, shipmentId: string, h: Handover): Promise<{ status: string }> {
    return this.call('POST', `/internal/wms/driver/stops/${shipmentId}/deliver`, {
      driverId,
      ...h,
    });
  }

  override(
    driverId: string,
    shipmentId: string,
    h: Handover & { actorUserId: string; reason: string },
  ): Promise<{ status: string }> {
    return this.call('POST', `/internal/wms/driver/stops/${shipmentId}/override`, {
      driverId,
      ...h,
    });
  }

  fail(
    driverId: string,
    shipmentId: string,
    b: { attemptNo: number; reason: string; note: string | null },
  ): Promise<{ status: string }> {
    return this.call('POST', `/internal/wms/driver/stops/${shipmentId}/fail`, { driverId, ...b });
  }

  returnScan(
    driverId: string,
    code: string,
  ): Promise<{ assetId: string; tag: string; kind: string; status: string }> {
    return this.call('POST', '/internal/wms/driver/returns/scan', { driverId, code });
  }

  /** Paid km of a trip from its stored GPS points (statements). */
  distance(
    driverId: string,
    tripId: string,
  ): Promise<{ gpsKm: number; largestGapMin: number; points: number }> {
    return this.call('GET', `/internal/wms/driver/trips/${tripId}/distance?${qs({ driverId })}`);
  }

  /** D-80 P8: completed trips / handed-over courier parcels since a moment, oldest first. */
  costing(q: {
    kind: 'TRIP' | 'COURIER';
    since: Date;
    after: { at: string; id: string } | null;
    limit: number;
  }): Promise<CostingUnit[]> {
    return this.call(
      'GET',
      `/internal/wms/driver/costing?${qs({
        kind: q.kind,
        since: q.since.toISOString(),
        limit: String(q.limit),
        ...(q.after === null ? {} : { afterAt: q.after.at, afterId: q.after.id }),
      })}`,
    );
  }

  tripAssets(
    driverId: string,
    tripId: string,
  ): Promise<{
    issued: number;
    returned: number;
    lost: number;
    assets: { assetId: string; tag: string; kind: string; status: string }[];
  }> {
    return this.call('GET', `/internal/wms/driver/trips/${tripId}/assets?${qs({ driverId })}`);
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const { config } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined)
      throw new ServiceUnavailableError('warehouse-service is not configured');
    let res: Response;
    try {
      res = await fetch(`${config.WAREHOUSE_SERVICE_URL}${path}`, {
        method,
        headers: {
          [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch (err) {
      throw new ServiceUnavailableError('Warehouse is not reachable; try again shortly', {
        cause: err,
      });
    }
    if (res.ok) return ((await res.json()) as { data: T }).data;
    if (res.status >= 400 && res.status < 500 && res.status !== 401) {
      const e = (
        (await res.json().catch(() => ({}))) as {
          error?: { code?: string; message?: string; details?: unknown };
        }
      ).error;
      throw new AppError(
        (e?.code ?? 'BAD_REQUEST') as ErrorCode,
        e?.message ?? 'The warehouse refused the request',
        res.status,
        e?.details === undefined ? {} : { details: e.details },
      );
    }
    throw new ServiceUnavailableError(
      `Warehouse answered ${String(res.status)}; try again shortly`,
    );
  }
}
