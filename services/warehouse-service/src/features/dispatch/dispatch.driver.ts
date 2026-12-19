import { AppError, ConflictError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { LogisticsCustodyChangedV1, LogisticsTripResponseV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import type { AppHandover } from '../fulfilment/index.js';
import { tripSnapshot } from './dispatch.events.js';
import type { TripRow } from './dispatch.repository.js';
import { tripDistance } from './dispatch.rules.js';

type Deps = Pick<
  Cradle,
  | 'dispatchRepository'
  | 'fulfilmentQueries'
  | 'fulfilmentSettings'
  | 'warehousesService'
  | 'stockQuality'
  | 'auditService'
  | 'assetsService'
  | 'restockService'
  | 'fulfilmentDelivery'
  | 'runInTransaction'
  | 'logger'
>;

/** Driver-app delivery tabs → shipment statuses (D-67 "My deliveries"). */
export const DELIVERY_TABS = {
  PENDING: ['READY_TO_DISPATCH', 'DELIVERY_FAILED'],
  IN_DELIVERY: ['DISPATCHED', 'OUT_FOR_DELIVERY'],
  COMPLETED: ['DELIVERED', 'FULFILLED'],
  CANCELLED: ['CANCELLED', 'RETURNED_TO_WAREHOUSE'],
} as const;
export type DeliveryTab = keyof typeof DELIVERY_TABS;
export const tabOf = (status: string): DeliveryTab =>
  (Object.keys(DELIVERY_TABS) as DeliveryTab[]).find((t) =>
    (DELIVERY_TABS[t] as readonly string[]).includes(status),
  ) ?? 'PENDING';

/** A stop the driver no longer has to visit (the trip may complete). */
const RESOLVED = new Set([
  'DELIVERED',
  'FULFILLED',
  'DELIVERY_FAILED',
  'RETURNED_TO_WAREHOUSE',
  'CANCELLED',
]);
const ACTIVE = ['PLANNED', 'LOADING', 'DEPARTED'];

/** Great-circle distance in metres. */
export const metresBetween = (
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number => {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
};

export interface PingIn {
  lat: number;
  lng: number;
  accuracyM?: number | null;
  speedKmh?: number | null;
  at: string;
}

export type CompleteReason = 'BACK_AT_DEPOT' | 'SHIFT_END' | 'BACK_AT_DEPOT_GPS';

const num = (v: string | null | undefined) => (v == null ? null : Number(v));
const iso = (d: Date | null) => d?.toISOString() ?? null;

const cursorOf = (t: Date, s: string) =>
  Buffer.from(JSON.stringify({ t: t.toISOString(), s })).toString('base64url');
const afterOf = (cursor: string | undefined): { t: Date; s: string } | undefined => {
  if (cursor === undefined) return undefined;
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      t: string;
      s: string;
    };
    const t = new Date(c.t);
    return Number.isNaN(t.getTime()) || typeof c.s !== 'string' ? undefined : { t, s: c.s };
  } catch {
    return undefined;
  }
};

/**
 * D-67 driver app, served to logistics-service through `/internal/wms/driver/*`: the trip
 * manifest, "My deliveries", home counters, scan, GPS pings (attributed to the driver's running
 * trip by warehouse, the source of truth) and trip completion by the driver. Every read and write
 * is limited to trips of the given driver (another driver's trip → 404).
 */
export class DriverDispatch {
  constructor(private readonly deps: Deps) {}

  private async mine(driverId: string, tripId: string): Promise<TripRow> {
    const t = await this.deps.dispatchRepository.trip(tripId);
    if (t?.driverId !== driverId) throw new NotFoundError('Trip');
    return t;
  }

  /** Trip + its origin node + vehicle + every drop in stop order. */
  async manifest(driverId: string, tripId: string) {
    const t = await this.mine(driverId, tripId);
    const ids = t.shipments.map((s) => s.shipmentId);
    const [stops, homes, vehicle] = await Promise.all([
      this.deps.fulfilmentQueries.driverStops(ids),
      this.deps.warehousesService.findMany([t.warehouseId]),
      t.vehicleId === null ? null : this.deps.dispatchRepository.vehicle(t.vehicleId),
    ]);
    const w = homes[0];
    return {
      tripId: t.id,
      tripNo: t.tripNo,
      type: t.type,
      status: t.status,
      assignmentVersion: t.assignmentVersion,
      driverResponse: t.driverResponse,
      plannedDepartAt: iso(t.plannedDepartAt),
      departedAt: iso(t.departedAt),
      etaAt: iso(t.etaAt),
      completedAt: iso(t.completedAt),
      warehouse:
        w === undefined
          ? null
          : {
              id: w.id,
              code: w.code,
              name: w.name,
              city: w.city,
              district: w.district,
              lat: num(w.latitude),
              lng: num(w.longitude),
            },
      vehicle:
        vehicle === null
          ? null
          : {
              id: vehicle.id,
              regNo: vehicle.regNo,
              vehicleClass: vehicle.vehicleClass,
              refrigerated: vehicle.refrigerated,
            },
      lastPosition:
        t.lastPingAt === null || t.lastLat === null || t.lastLng === null
          ? null
          : { lat: Number(t.lastLat), lng: Number(t.lastLng), at: t.lastPingAt.toISOString() },
      stops: ids.flatMap((id, i) => {
        const s = stops.get(id);
        return s === undefined ? [] : [{ seq: i + 1, ...s }];
      }),
      drops: t.transfers.length === 0 ? [] : await this.drops(t.id),
    };
  }

  /**
   * D-67 Phase 7: one node drop per destination warehouse of a TRANSFER trip, with its transfers
   * and boxes (the pickup and the drop custody scan them).
   */
  private async drops(tripId: string) {
    const transfers = await this.deps.restockService.forTrip(tripId);
    const dests = [...new Set(transfers.map((x) => x.destWarehouseId))];
    const homes = new Map(
      (await this.deps.warehousesService.findMany(dests)).map((w) => [w.id, w] as const),
    );
    return dests.map((destId, i) => {
      const w = homes.get(destId);
      const mine = transfers.filter((x) => x.destWarehouseId === destId);
      return {
        seq: i + 1,
        stopRef: destId,
        warehouse:
          w === undefined
            ? null
            : {
                id: w.id,
                code: w.code,
                name: w.name,
                city: w.city,
                district: w.district,
                lat: num(w.latitude),
                lng: num(w.longitude),
              },
        dropCustodyStatus: mine.every((x) => x.dropCustodyStatus === 'ACCEPTED')
          ? 'ACCEPTED'
          : mine.some((x) => x.dropCustodyStatus === 'SUBMITTED')
            ? 'SUBMITTED'
            : 'NONE',
        transfers: mine.map((x) => ({
          transferId: x.id,
          trNo: x.trNo,
          status: x.status,
          dropCustodyStatus: x.dropCustodyStatus,
          lines: x.lines.length,
        })),
        packages: mine.flatMap((x) =>
          x.packages.map((p) => ({
            packageId: p.id,
            boxNo: p.boxNo,
            packageType: p.packageType,
            shipperTag: p.shipperTag,
            loggerSerial: p.loggerSerial,
            sealNo: p.sealNo,
            coolantCount: p.coolantCount,
            tempRange: {
              minC: p.tempMinC === null ? null : Number(p.tempMinC),
              maxC: p.tempMaxC === null ? null : Number(p.tempMaxC),
            },
            transferId: x.id,
            trNo: x.trNo,
          })),
        ),
      };
    });
  }

  /** The shipment's DEPARTED trip of this driver (stop actions); 404 otherwise. */
  private async onRunningTrip(driverId: string, shipmentId: string): Promise<TripRow> {
    const trips = await this.deps.dispatchRepository.tripsOfShipments([shipmentId]);
    const t = trips.find((x) => x.driverId === driverId && x.status === 'DEPARTED');
    if (t === undefined) throw new NotFoundError('Stop');
    return t;
  }

  private app(driverId: string, tripId: string) {
    return { kind: 'app' as const, driverId, tripId };
  }

  /** Stop detail: drop, boxes, lines (batch, expiry, Rx), receiver, code state. */
  async stop(driverId: string, shipmentId: string) {
    const t = await this.onRunningTrip(driverId, shipmentId);
    const [stops, detail, otp] = await Promise.all([
      this.deps.fulfilmentQueries.driverStops([shipmentId]),
      this.deps.fulfilmentQueries.driverStopDetail(shipmentId),
      this.deps.fulfilmentDelivery.otpState(shipmentId),
    ]);
    const s = stops.get(shipmentId);
    if (s === undefined) throw new NotFoundError('Stop');
    return {
      ...s,
      tripId: t.id,
      tripNo: t.tripNo,
      ...detail,
      otp: otp.otp,
      attemptNo: otp.attemptNo,
    };
  }

  async startStop(driverId: string, shipmentId: string) {
    const t = await this.onRunningTrip(driverId, shipmentId);
    return this.deps.fulfilmentDelivery.startForApp(this.app(driverId, t.id), shipmentId);
  }

  async verifyOtp(driverId: string, shipmentId: string, otp: string) {
    await this.onRunningTrip(driverId, shipmentId);
    return this.deps.fulfilmentDelivery.verifyForApp(shipmentId, otp);
  }

  async resendOtp(driverId: string, shipmentId: string) {
    await this.onRunningTrip(driverId, shipmentId);
    return this.deps.fulfilmentDelivery.resendForApp(shipmentId);
  }

  async deliver(driverId: string, shipmentId: string, input: AppHandover) {
    const t = await this.onRunningTrip(driverId, shipmentId);
    return this.deps.fulfilmentDelivery.deliverForApp(this.app(driverId, t.id), shipmentId, input);
  }

  async override(
    driverId: string,
    shipmentId: string,
    input: AppHandover & { actorUserId: string; reason: string },
  ) {
    const t = await this.onRunningTrip(driverId, shipmentId);
    return this.deps.fulfilmentDelivery.overrideForApp(this.app(driverId, t.id), shipmentId, input);
  }

  async fail(
    driverId: string,
    shipmentId: string,
    input: { attemptNo: number; reason: string; note?: string | null },
  ) {
    const t = await this.onRunningTrip(driverId, shipmentId);
    return this.deps.fulfilmentDelivery.failForApp(this.app(driverId, t.id), shipmentId, input);
  }

  /** End of shift: a shipper / logger handed to one of my recent trips comes back. */
  async returnScan(driverId: string, code: string) {
    const trips = await this.deps.dispatchRepository.recentTripsOf(
      driverId,
      new Date(Date.now() - 2 * 86_400_000),
    );
    return this.deps.assetsService.returnByDriver(
      code,
      trips.map((t) => t.id),
    );
  }

  /** D-67 Phase 6: paid km of the trip from its stored GPS points (statement). */
  async distance(driverId: string, tripId: string) {
    await this.mine(driverId, tripId);
    const rows = await this.deps.dispatchRepository.pingsOf(tripId);
    return tripDistance(
      rows.map((r) => ({
        at: r.at,
        lat: Number(r.lat),
        lng: Number(r.lng),
        accuracyM: r.accuracyM,
      })),
    );
  }

  /**
   * D-80 P8 (logistics `delivery-costing` job): completed delivery trips or handed-over courier
   * consignments since a moment, oldest first, with what their cost depends on. `gpsKm` is 0 without
   * GPS points (logistics then estimates it from the lanes).
   */
  async costing(q: {
    kind: 'TRIP' | 'COURIER';
    since: Date;
    after?: { at: Date; id: string };
    limit: number;
  }) {
    const repo = this.deps.dispatchRepository;
    if (q.kind === 'COURIER') return repo.costingCourier(q.since, q.after ?? null, q.limit);
    const trips = await repo.costingTrips(q.since, q.after ?? null, q.limit);
    const out = [];
    // One trip at a time: a background read must not take the pool.
    for (const t of trips) {
      const pings = await repo.pingsOf(t.id);
      const { gpsKm } = tripDistance(
        pings.map((r) => ({
          at: r.at,
          lat: Number(r.lat),
          lng: Number(r.lng),
          accuracyM: r.accuracyM,
        })),
      );
      out.push({ ...t, gpsKm });
    }
    return out;
  }

  async tripAssets(driverId: string, tripId: string) {
    await this.mine(driverId, tripId);
    return this.deps.assetsService.ofTrip(tripId);
  }

  /** "My deliveries": the driver's shipments, newest trip first (tab + search). */
  async deliveries(
    driverId: string,
    q: { tab?: DeliveryTab; q?: string; cursor?: string; limit: number },
  ) {
    const after = afterOf(q.cursor);
    const rows = await this.deps.dispatchRepository.driverDeliveries(
      driverId,
      {
        ...(q.tab === undefined ? {} : { statuses: DELIVERY_TABS[q.tab] }),
        ...(q.q === undefined ? {} : { q: q.q }),
        ...(after === undefined ? {} : { after }),
      },
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => ({
        shipmentId: r.shipmentId,
        shipmentNo: r.shipmentNo,
        status: r.status,
        tab: tabOf(r.status),
        cold: r.cold,
        units: r.units,
        boxes: r.boxes,
        customer: { name: r.customerName, farmName: r.farmName },
        village: r.village,
        district: r.district,
        trip: { id: r.tripId, tripNo: r.tripNo },
        outForDeliveryAt: iso(r.outForDeliveryAt),
        deliveredAt: iso(r.deliveredAt),
        updatedAt: r.updatedAt.toISOString(),
      })),
      nextCursor:
        rows.length > q.limit && last !== undefined
          ? cursorOf(last.tripCreatedAt, last.shipmentId)
          : null,
      limit: q.limit,
    };
  }

  /** One of the driver's deliveries. */
  async delivery(driverId: string, shipmentId: string) {
    const trips = await this.deps.dispatchRepository.tripsOfShipments([shipmentId]);
    const t = trips.find((x) => x.driverId === driverId);
    const s =
      t === undefined
        ? undefined
        : (await this.deps.fulfilmentQueries.driverStops([shipmentId])).get(shipmentId);
    if (t === undefined || s === undefined) throw new NotFoundError('Delivery');
    return { ...s, tab: tabOf(s.status), trip: { id: t.id, tripNo: t.tripNo, status: t.status } };
  }

  summary(driverId: string, from: Date, to: Date) {
    return this.deps.dispatchRepository.driverSummary(driverId, from, to);
  }

  /** A scanned code: shipment number, trip number or unit QR (shippers / loggers: Phase 3). */
  async scan(driverId: string, raw: string) {
    const code = raw.trim().toUpperCase();
    const onTrip = async (shipmentId: string) =>
      (await this.deps.dispatchRepository.tripsOfShipments([shipmentId])).find(
        (t) => t.driverId === driverId && ACTIVE.includes(t.status),
      ) ?? null;
    const shipmentId = await this.deps.fulfilmentQueries.shipmentIdByNo(code);
    if (shipmentId !== null) {
      const t = await onTrip(shipmentId);
      return {
        type: 'SHIPMENT' as const,
        refId: shipmentId,
        code,
        onMyTrip: t !== null,
        tripId: t?.id ?? null,
        nextAction: t === null ? 'NOT_ON_MY_TRIP' : 'OPEN_STOP',
      };
    }
    const trip = await this.deps.dispatchRepository.tripByNo(code);
    if (trip !== null) {
      const mine = trip.driverId === driverId;
      return {
        type: 'TRIP' as const,
        refId: trip.id,
        code,
        onMyTrip: mine,
        tripId: mine ? trip.id : null,
        nextAction: mine ? 'OPEN_TRIP' : 'NOT_MINE',
      };
    }
    const unit = await this.deps.stockQuality.unitTrace(raw.trim());
    if (unit !== null) {
      const t = unit.shipment === null ? null : await onTrip(unit.shipment.shipmentId);
      return {
        type: 'UNIT' as const,
        refId: unit.qrCode,
        code: unit.qrCode,
        onMyTrip: t !== null,
        tripId: t?.id ?? null,
        nextAction: 'VERIFY',
      };
    }
    throw new NotFoundError('Code', { details: { reason: 'UNKNOWN_CODE' } });
  }

  /**
   * GPS points of a driver's shift. Each point goes to the trip that was running at its time
   * (departed → completed); points outside every trip are dropped (deadhead is not tracked or
   * paid). Late / out-of-order points are stored; exact repeats ignored; the trip's last position
   * only moves forward. A DEPARTED trip whose stops are all done completes when the newest point is
   * back at the origin node.
   */
  async pings(driverId: string, points: readonly PingIn[], correlationId: string) {
    const pts = points
      .map((p) => ({ ...p, at: new Date(p.at) }))
      .sort((a, b) => a.at.getTime() - b.at.getTime());
    const first = pts[0];
    const last = pts.at(-1);
    if (first === undefined || last === undefined)
      return { stored: 0, attributed: 0, dropped: 0, completedTripIds: [] as string[] };
    const repo = this.deps.dispatchRepository;
    const r = await this.deps.runInTransaction(async (tx) => {
      const trips = await repo.runningTripsOf(tx, driverId, first.at, last.at);
      const rows: Parameters<typeof repo.addPings>[1][number][] = [];
      const newest = new Map<string, (typeof pts)[number]>();
      for (const p of pts) {
        const t = trips.find(
          (x) =>
            x.departedAt !== null &&
            x.departedAt <= p.at &&
            (x.completedAt === null || p.at <= x.completedAt),
        );
        if (t === undefined) continue;
        rows.push({
          tripId: t.id,
          at: p.at,
          lat: p.lat,
          lng: p.lng,
          speedKmh: p.speedKmh ?? null,
          accuracyM: p.accuracyM ?? null,
        });
        newest.set(t.id, p);
      }
      const stored = await repo.addPings(tx, rows);
      for (const [tripId, p] of newest)
        await repo.advanceLastPosition(tx, tripId, {
          at: p.at,
          lat: p.lat,
          lng: p.lng,
          speedKmh: p.speedKmh ?? null,
        });
      return { stored, attributed: rows.length, newest, trips };
    });
    const completedTripIds: string[] = [];
    for (const [tripId, p] of r.newest) {
      const t = r.trips.find((x) => x.id === tripId);
      if (t?.status !== 'DEPARTED' || !(await this.atDepot(t.warehouseId, p))) continue;
      try {
        await this.complete(driverId, tripId, 'BACK_AT_DEPOT_GPS', correlationId);
        completedTripIds.push(tripId);
      } catch (error) {
        // Stops still open (or already completed meanwhile): the trip simply stays as it is.
        if (!(error instanceof AppError)) throw error;
      }
    }
    return {
      stored: r.stored,
      attributed: r.attributed,
      dropped: pts.length - r.attributed,
      completedTripIds,
    };
  }

  private async atDepot(warehouseId: string, p: { lat: number; lng: number }): Promise<boolean> {
    const [w] = await this.deps.warehousesService.findMany([warehouseId]);
    if (w?.latitude == null || w.longitude == null) return false;
    const radius = await this.deps.fulfilmentSettings.get('fulfilment.depotRadiusM', warehouseId);
    return metresBetween({ lat: Number(w.latitude), lng: Number(w.longitude) }, p) <= radius;
  }

  /**
   * The driver finishes a DEPARTED trip (Back at depot, GPS at the depot, end of shift): every
   * stop must be done (409 `OPEN_STOPS` with the open shipment numbers). Repeating it is harmless.
   */
  async complete(driverId: string, tripId: string, reason: CompleteReason, correlationId: string) {
    const repo = this.deps.dispatchRepository;
    return this.deps.runInTransaction(async (tx) => {
      const t = await repo.lockTrip(tx, tripId);
      if (t?.driverId !== driverId) throw new NotFoundError('Trip');
      if (t.status === 'COMPLETED')
        return { tripId, status: t.status, completedAt: iso(t.completedAt) };
      if (t.status !== 'DEPARTED')
        throw new ConflictError('Only a departed trip can be completed', {
          details: { reason: 'INVALID_STATE', status: t.status },
        });
      const stops = await this.deps.fulfilmentQueries.driverStops(
        t.shipments.map((s) => s.shipmentId),
      );
      const open = [...stops.values()].filter((s) => !RESOLVED.has(s.status));
      const openDrops =
        t.transfers.length === 0
          ? []
          : (await this.deps.restockService.forTrip(tripId, tx)).filter(
              (x) => x.status === 'IN_TRANSIT' && x.dropCustodyStatus !== 'ACCEPTED',
            );
      if (open.length > 0 || openDrops.length > 0)
        throw new ConflictError('Some stops are not finished yet', {
          details: {
            reason: 'OPEN_STOPS',
            shipmentNos: [...open.map((s) => s.shipmentNo), ...openDrops.map((x) => x.trNo)],
          },
        });
      const at = new Date();
      await repo.updateTrip(tx, tripId, { status: 'COMPLETED', completedAt: at });
      // 3PL links stay usable 12 h after completion (late POD), then expire.
      await repo.expireLinks(tx, tripId, new Date(at.getTime() + 12 * 3_600_000));
      await this.deps.auditService.record(
        tx,
        { userId: null, ip: null, requestId: correlationId },
        {
          action: 'dispatch.trip_completed',
          targetType: 'trip',
          targetId: tripId,
          after: { by: 'DRIVER', driverId, reason },
        },
      );
      const touched = await repo.touchTrip(tx, tripId);
      await emitWarehouseEvent(
        tx,
        'dispatch.trip_changed.v1',
        tripSnapshot(touched, ['STATUS']),
        correlationId,
      );
      return { tripId, status: 'COMPLETED' as const, completedAt: at.toISOString() };
    });
  }

  /**
   * `logistics.custody_changed.v1` (PICKUP): ACCEPTED marks the trip's custody and issues its
   * packed assets, only while the trip still has this driver, vehicle and assignment and has not
   * departed (a late event after a reassignment is ignored). Replays are no-ops.
   */
  async applyCustody(tx: Tx, e: LogisticsCustodyChangedV1): Promise<void> {
    if (e.kind === 'DROP') return this.applyDrop(tx, e);
    if (e.status !== 'ACCEPTED') return;
    const repo = this.deps.dispatchRepository;
    const t = await repo.lockTrip(tx, e.tripId);
    if (t === null) return;
    const current =
      t.driverId === e.driverId &&
      t.vehicleId === e.vehicleId &&
      t.assignmentVersion === e.assignmentVersion &&
      (t.status === 'PLANNED' || t.status === 'LOADING');
    if (!current) {
      this.deps.logger.info({ tripId: t.id, custodyId: e.custodyId }, 'stale custody ignored');
      return;
    }
    if (t.custodyStatus === 'ACCEPTED' && t.custodyId === e.custodyId) return;
    await repo.updateTrip(tx, t.id, { custodyStatus: 'ACCEPTED', custodyId: e.custodyId });
    const issued = await this.deps.assetsService.issueForTrip(tx, {
      tripId: t.id,
      custodyId: e.custodyId,
      shipmentIds: t.shipments.map((s) => s.shipmentId),
      transferIds: t.transfers.map((x) => x.transferId),
    });
    await this.deps.auditService.record(
      tx,
      { userId: null, ip: null, requestId: e.custodyId },
      {
        action: 'dispatch.custody_accepted',
        targetType: 'trip',
        targetId: t.id,
        after: { custodyId: e.custodyId, driverId: e.driverId, assetsIssued: issued },
      },
    );
  }

  /** D-67 Phase 7: the destination supervisor's decision on a node drop (current driver only). */
  private async applyDrop(tx: Tx, e: LogisticsCustodyChangedV1): Promise<void> {
    const t = await this.deps.dispatchRepository.lockTrip(tx, e.tripId);
    if (t?.driverId !== e.driverId || t.status !== 'DEPARTED') {
      this.deps.logger.info(
        { tripId: e.tripId, custodyId: e.custodyId },
        'stale drop custody ignored',
      );
      return;
    }
    await this.deps.restockService.applyDropCustody(tx, {
      tripId: t.id,
      destWarehouseId: e.stopRef,
      status: e.status,
      custodyId: e.custodyId,
    });
    await this.deps.auditService.record(
      tx,
      { userId: null, ip: null, requestId: e.custodyId },
      {
        action: 'dispatch.drop_custody',
        targetType: 'trip',
        targetId: t.id,
        after: { custodyId: e.custodyId, destWarehouseId: e.stopRef, status: e.status },
      },
    );
  }

  /** `logistics.trip_response.v1`: stored only for the trip's current driver + assignment. */
  async applyResponse(tx: Tx, e: LogisticsTripResponseV1): Promise<void> {
    const applied = await this.deps.dispatchRepository.applyDriverResponse(tx, e);
    if (!applied)
      this.deps.logger.info({ tripId: e.tripId }, 'stale driver response ignored (reassigned)');
  }
}
