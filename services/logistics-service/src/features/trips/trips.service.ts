import { NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import type { DispatchTripChangedV1 } from '@farmx/infra/events';
import { type Redis, logisticsKeys } from '@farmx/infra/redis';

import { emitLogisticsEvent } from '../../adapters/events.js';
import type { Manifest, WarehouseClient } from '../../adapters/warehouse-client.js';
import { type Driver, driverActorOf } from '../../middleware/guards.js';
import { conflict } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { ExceptionsService } from '../exceptions/index.js';
import type { SettingsService } from '../settings/index.js';
import type { TripViewRow, TripsRepository } from './trips.repository.js';
import { DONE, estimate, kmBetween, plannedKm } from './trips.rules.js';

interface Deps {
  tripsRepository: TripsRepository;
  warehouseClient: WarehouseClient;
  settingsService: SettingsService;
  auditService: AuditService;
  exceptionsService: ExceptionsService;
  runInTransaction: RunInTransaction;
  redis: Redis;
  logger: Logger;
}

/** D-75 W18.07 driver issues: control-tower exception severity per type. */
export type IssueType = 'BREAKDOWN' | 'ACCIDENT' | 'ROAD_BLOCK';
const ISSUES: Record<IssueType, { label: string; severity: 'MEDIUM' | 'HIGH' | 'CRITICAL' }> = {
  ACCIDENT: { label: 'Accident', severity: 'CRITICAL' },
  BREAKDOWN: { label: 'Breakdown', severity: 'HIGH' },
  ROAD_BLOCK: { label: 'Road block', severity: 'MEDIUM' },
};
const RUNNING = ['PLANNED', 'LOADING', 'DEPARTED'];

/** A manifest may be this old (driver actions and trip events drop it at once). */
const MANIFEST_TTL_SECONDS = 20;

interface Point {
  lat: number;
  lng: number;
}

const tripView = (t: TripViewRow) => ({
  tripId: t.tripId,
  tripNo: t.tripNo,
  type: t.type,
  status: t.status,
  warehouseId: t.warehouseId,
  vehicleId: t.vehicleId,
  stops: t.shipmentIds.length,
  plannedDepartAt: t.plannedDepartAt?.toISOString() ?? null,
  departedAt: t.departedAt?.toISOString() ?? null,
  completedAt: t.completedAt?.toISOString() ?? null,
  driverResponse: t.driverResponse,
  driverResponseAt: t.driverResponseAt?.toISOString() ?? null,
  custodyStatus: t.custodyStatus,
  canRespond: t.status === 'PLANNED' || t.status === 'LOADING',
});

/**
 * Driver-side trips (D-67): the read copy of warehouse trips, the driver's answer (accept /
 * decline, `logistics.trip_response.v1`), Back at depot, and the route from the warehouse manifest
 * (cached 20 s).
 */
export class TripsService {
  constructor(private readonly deps: Deps) {}

  apply(tx: Tx, s: DispatchTripChangedV1): Promise<boolean> {
    return this.deps.tripsRepository.apply(tx, s);
  }

  /** The driver's running trip (PLANNED / LOADING / DEPARTED), null when none. */
  activeOf(driverId: string): Promise<TripViewRow | null> {
    return this.deps.tripsRepository.activeOf(driverId);
  }

  /** One of my trips (another driver's → 404). */
  async mine(driverId: string, tripId: string): Promise<TripViewRow> {
    const t = await this.deps.tripsRepository.find(tripId);
    if (t?.driverId !== driverId) throw new NotFoundError('Trip');
    return t;
  }

  /** Running trips in a warehouse scope (live board). */
  running(scope: { warehouseId?: string | { in: string[] } }): Promise<TripViewRow[]> {
    return this.deps.tripsRepository.running(scope);
  }

  /** The trip copy, any driver (supervisor screens). */
  find(tripId: string): Promise<TripViewRow | null> {
    return this.deps.tripsRepository.find(tripId);
  }

  departedBetween(driverId: string, from: Date, to: Date): Promise<TripViewRow[]> {
    return this.deps.tripsRepository.departedBetween(driverId, from, to);
  }

  assetsReconciled(tx: Tx, tripId: string, at: Date, lost: number): Promise<void> {
    return this.deps.tripsRepository.assetsReconciled(tx, tripId, at, lost);
  }

  ofDriverSince(driverId: string, since: Date): Promise<TripViewRow[]> {
    return this.deps.tripsRepository.ofDriverSince(driverId, since);
  }

  /** End of shift could not complete the trip yet (stops still syncing): the job retries. */
  requestCompletion(tripId: string, tx?: Tx): Promise<void> {
    return this.deps.tripsRepository.requestCompletion(tripId, tx);
  }

  pendingCompletions(): Promise<TripViewRow[]> {
    return this.deps.tripsRepository.pendingCompletions();
  }

  /** Custody keeps the trip copy's pickup state (decline guard, home card). */
  setCustodyStatus(tx: Tx, tripId: string, status: string | null): Promise<void> {
    return this.deps.tripsRepository.setCustodyStatus(tx, tripId, status);
  }

  async myTrips(d: Driver) {
    return (await this.deps.tripsRepository.recentOf(d.driverId, 20)).map(tripView);
  }

  /** Warehouse manifest of one of my trips (cached; 404 for any other trip). */
  async manifest(driverId: string, tripId: string): Promise<Manifest> {
    const key = logisticsKeys.manifest(tripId);
    try {
      const raw = await this.deps.redis.get(key);
      if (raw !== null) {
        const m = JSON.parse(raw) as Manifest & { driverId: string };
        if (m.driverId === driverId) return m;
      }
    } catch (err) {
      this.deps.logger.warn({ err }, 'manifest cache unavailable');
    }
    const m = await this.deps.warehouseClient.manifest(driverId, tripId);
    await this.deps.redis
      .set(key, JSON.stringify({ ...m, driverId }), 'EX', MANIFEST_TTL_SECONDS)
      .catch(() => undefined);
    return m;
  }

  /** Drop the cached manifest (trip event, driver action). */
  async forget(tripId: string): Promise<void> {
    await this.deps.redis.del(logisticsKeys.manifest(tripId)).catch(() => undefined);
  }

  /** Accept / decline the CURRENT assignment (before departure; repeating the same answer is a no-op). */
  async respond(
    d: Driver,
    tripId: string,
    response: 'ACCEPTED' | 'DECLINED',
    reason: string | null,
  ) {
    const out = await this.deps.runInTransaction(async (tx) => {
      const t = await this.deps.tripsRepository.lock(tx, tripId);
      if (t?.driverId !== d.driverId) throw new NotFoundError('Trip');
      if (t.status !== 'PLANNED' && t.status !== 'LOADING')
        throw conflict('TRIP_NOT_OPEN', `The trip is ${t.status}; it can no longer be answered`, {
          status: t.status,
        });
      // The goods are being handed over / are on board: Dispatch must reassign instead.
      if (
        response === 'DECLINED' &&
        (t.custodyStatus === 'SUBMITTED' || t.custodyStatus === 'ACCEPTED')
      )
        throw conflict('CUSTODY_IN_PROGRESS', 'The pickup is already submitted; call Dispatch', {
          custodyStatus: t.custodyStatus,
        });
      if (t.driverResponse === response && (response === 'ACCEPTED' || t.declineReason === reason))
        return tripView(t);
      const at = new Date();
      await this.deps.tripsRepository.respond(tx, tripId, {
        driverResponse: response,
        driverResponseAt: at,
        declineReason: response === 'DECLINED' ? reason : null,
      });
      await emitLogisticsEvent(
        tx,
        'logistics.trip_response.v1',
        {
          tripId,
          driverId: d.driverId,
          assignmentVersion: t.assignmentVersion,
          response,
          reason: response === 'DECLINED' ? reason : null,
          at: at.toISOString(),
        },
        d.requestId,
      );
      await this.deps.auditService.record(tx, driverActorOf(d), {
        action: response === 'ACCEPTED' ? 'trip.accepted' : 'trip.declined',
        targetType: 'trip',
        targetId: tripId,
        warehouseId: t.warehouseId,
        reason,
      });
      return tripView({
        ...t,
        driverResponse: response,
        driverResponseAt: at,
        declineReason: response === 'DECLINED' ? reason : null,
      });
    });
    await this.forget(tripId);
    return out;
  }

  /**
   * D-75 W18.07 "Report issue": breakdown / accident / road block on my running trip (or one of my
   * running trips by id) → a control-tower exception (one open per type and trip; a repeat returns it).
   */
  async reportIssue(
    d: Driver,
    input: { type: IssueType; tripId?: string; note?: string | null; lat?: number; lng?: number },
  ) {
    const t =
      input.tripId === undefined
        ? await this.activeOf(d.driverId)
        : await this.mine(d.driverId, input.tripId);
    if (t === null) throw conflict('NO_ACTIVE_TRIP', 'You have no running trip');
    if (!RUNNING.includes(t.status))
      throw conflict('TRIP_NOT_RUNNING', `The trip is ${t.status}`, { status: t.status });
    const { label, severity } = ISSUES[input.type];
    const out = await this.deps.runInTransaction(async (tx) => {
      const r = await this.deps.exceptionsService.raise(
        tx,
        {
          type: input.type,
          refType: 'trip',
          refId: t.tripId,
          severity,
          title: `${label} reported on ${t.tripNo}`,
          warehouseId: t.warehouseId,
          driverId: d.driverId,
          tripId: t.tripId,
          details: {
            note: input.note ?? null,
            lat: input.lat ?? null,
            lng: input.lng ?? null,
            vehicleId: t.vehicleId,
          },
        },
        d.requestId,
      );
      if (r.created)
        await this.deps.auditService.record(tx, driverActorOf(d), {
          action: 'trip.issue_reported',
          targetType: 'trip',
          targetId: t.tripId,
          warehouseId: t.warehouseId,
          after: { type: input.type, exceptionId: r.exceptionId },
        });
      return r;
    });
    return { ...out, type: input.type, severity, tripId: t.tripId, tripNo: t.tripNo };
  }

  /** "Back at depot": warehouse completes the DEPARTED trip when every stop is done. */
  async backAtDepot(d: Driver, tripId: string, at: Point) {
    const t = await this.deps.tripsRepository.find(tripId);
    if (t?.driverId !== d.driverId) throw new NotFoundError('Trip');
    const res = await this.deps.warehouseClient.completeTrip(d.driverId, tripId, 'BACK_AT_DEPOT');
    await this.forget(tripId);
    await this.deps.runInTransaction((tx) =>
      this.deps.auditService.record(tx, driverActorOf(d), {
        action: 'trip.back_at_depot',
        targetType: 'trip',
        targetId: tripId,
        warehouseId: t.warehouseId,
        after: { lat: at.lat, lng: at.lng, status: res.status },
      }),
    );
    return res;
  }

  /**
   * Route screen: the running trip's stops with progress and estimates (from `at`, else the
   * trip's last GPS point, else the node). No running trip → `trip: null` (empty state).
   */
  async route(d: Driver, at: Point | null) {
    const t = await this.activeOf(d.driverId);
    if (t === null)
      return { trip: null, progress: { done: 0, total: 0 }, plannedKm: null, stops: [], drops: [] };
    const [m, geo] = await Promise.all([
      this.manifest(d.driverId, t.tripId),
      this.deps.settingsService.get('geo'),
    ]);
    const node =
      m.warehouse?.lat == null || m.warehouse.lng == null
        ? null
        : { lat: m.warehouse.lat, lng: m.warehouse.lng };
    const from = at ?? (m.status === 'DEPARTED' ? (m.lastPosition ?? node) : node);
    const eta = estimate(from, m.stops, geo, new Date());
    const drops = m.drops ?? [];
    return {
      trip: {
        tripId: m.tripId,
        type: m.type,
        tripNo: m.tripNo,
        status: m.status,
        driverResponse: m.driverResponse,
        node: m.warehouse,
        vehicle: m.vehicle,
        plannedDepartAt: m.plannedDepartAt,
        departedAt: m.departedAt,
      },
      progress: {
        done:
          m.stops.filter((s) => DONE.has(s.status)).length +
          drops.filter((x) => x.dropCustodyStatus === 'ACCEPTED').length,
        total: m.stops.length + drops.length,
      },
      plannedKm: plannedKm(node, m.stops, geo.roadFactor),
      stops: m.stops.map((s) => ({
        seq: s.seq,
        stopType: 'FARM' as const,
        shipmentId: s.shipmentId,
        shipmentNo: s.shipmentNo,
        name: s.customer.farmName ?? s.customer.name,
        village: s.address.village,
        district: s.address.district,
        // Slot windows are not captured at checkout yet (Future).
        window: null,
        boxes: s.boxes,
        units: s.units,
        cold: s.cold,
        status: s.status,
        done: DONE.has(s.status),
        holdActive: s.holdActive,
        attemptNo: s.attemptNo,
        distanceKm: eta.get(s.shipmentId)?.distanceKm ?? null,
        etaAt: eta.get(s.shipmentId)?.etaAt ?? null,
      })),
      // D-67 Phase 7: node drops of a transfer truck (hand over with the drop custody stepper).
      drops: drops.map((x) => ({
        seq: x.seq,
        stopType: 'NODE' as const,
        stopRef: x.stopRef,
        name: x.warehouse?.name ?? null,
        city: x.warehouse?.city ?? null,
        lat: x.warehouse?.lat ?? null,
        lng: x.warehouse?.lng ?? null,
        transfers: x.transfers.map((tr) => tr.trNo),
        boxes: x.packages.length,
        cold: x.packages.some((p) => p.loggerSerial !== null),
        dropCustodyStatus: x.dropCustodyStatus,
        done: x.dropCustodyStatus === 'ACCEPTED',
      })),
    };
  }

  /** Live route card: distance, drive time and a navigation link to one stop of my running trip. */
  async navigation(d: Driver, shipmentId: string, at: Point | null) {
    const t = await this.activeOf(d.driverId);
    const m = t === null ? null : await this.manifest(d.driverId, t.tripId);
    const s = m?.stops.find((x) => x.shipmentId === shipmentId);
    if (m === null || s === undefined) throw new NotFoundError('Stop');
    const geo = await this.deps.settingsService.get('geo');
    const dest =
      s.address.lat === null || s.address.lng === null
        ? null
        : { lat: s.address.lat, lng: s.address.lng };
    const node =
      m.warehouse?.lat == null || m.warehouse.lng == null
        ? null
        : { lat: m.warehouse.lat, lng: m.warehouse.lng };
    const from = at ?? m.lastPosition ?? node;
    const km =
      dest === null || from === null
        ? null
        : Math.round(kmBetween(from, dest) * geo.roadFactor * 10) / 10;
    const driveMin = km === null ? null : Math.round((km / geo.avgSpeedKmh) * 60);
    return {
      shipmentId,
      shipmentNo: s.shipmentNo,
      status: s.status,
      holdActive: s.holdActive,
      farm: {
        name: s.customer.farmName ?? s.customer.name,
        village: s.address.village,
        district: s.address.district,
      },
      dest: dest === null ? null : { ...dest, formatted: s.address.formatted },
      distanceKm: km,
      driveMin,
      etaAt: driveMin === null ? null : new Date(Date.now() + driveMin * 60_000).toISOString(),
      navigationUrl:
        dest === null
          ? null
          : `https://www.google.com/maps/dir/?api=1&destination=${String(dest.lat)},${String(dest.lng)}&travelmode=driving`,
    };
  }
}
