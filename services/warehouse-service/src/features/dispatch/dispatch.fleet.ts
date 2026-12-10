import {
  AppError,
  ConflictError,
  ErrorCode,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { DispatchTripChangeV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, encodeCursor } from '../../middleware/paging.js';
import type { AlertCandidate, AlertSource } from '../dashboard/index.js';
import { addDays, istAt, istDay, istStart } from '../fulfilment/index.js';
import { emitVehicleChanged, tripSnapshot } from './dispatch.events.js';
import type {
  JsonInput,
  TripCostRow,
  TripRow,
  VehicleRow,
  VehicleServiceRow,
} from './dispatch.repository.js';
import {
  assignmentHash,
  closureTotals,
  fitIssues,
  isColdPackage,
  legOutcome,
  loadPlanTotals,
  packageM3,
  reorderStops,
} from './dispatch.rules.js';

const OPEN: TripRow['status'][] = ['PLANNED', 'LOADING', 'DEPARTED'];
const EDITABLE: TripRow['status'][] = ['PLANNED', 'LOADING'];
const FLEET = 'logistics.fleet_manage';
const ASSIGN = 'logistics.dispatch_assign';
const COST_TYPES = ['FUEL', 'TOLL', 'MAINTENANCE', 'OTHER'] as const;
/** Maintenance alert / reminder window (days before the due date). */
const DUE_SOON_DAYS = 3;

export type FleetStatus =
  'AVAILABLE' | 'ASSIGNED' | 'LOADING' | 'EN_ROUTE' | 'DELAYED' | 'IN_SERVICE' | 'INACTIVE';
interface Stop {
  name: string;
  lat: number | null;
  lng: number | null;
  shipmentId?: string | null;
}

const num = (d: { toString(): string } | null | undefined) =>
  d === null || d === undefined ? null : Number(d.toString());
const conflict = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
const unprocessable = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...extra } });
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const late = (
  t: { status: string; etaAt: Date | null; plannedDepartAt: Date | null },
  now: Date,
) =>
  t.status === 'DEPARTED'
    ? t.etaAt !== null && t.etaAt < now
    : t.plannedDepartAt !== null && t.plannedDepartAt < now;

/**
 * D-75 P5 fleet operations (W18): fleet dashboard + board, load plan (W18.04), stop order + ETA
 * (W18.05), stop outcomes + trip closure (W18.08 / W18.09), running cost in paise, void only
 * (W18.10), vehicle maintenance SRV- with the due reminder and the MAINTENANCE_DUE alert (W18.11).
 */
export class DispatchFleet {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'dispatchRepository'
      | 'fulfilmentQueries'
      | 'fulfilmentHandover'
      | 'stockService'
      | 'jobsRuntime'
      | 'runInTransaction'
      | 'auditService'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.dispatchRepository;
  }

  // ── W18.01 dashboard + board ──

  async summary(caller: Caller, warehouseId?: string) {
    const scope = this.scope(caller, warehouseId);
    const now = new Date();
    const vehicles = await this.repo.vehicles(
      scope,
      warehouseId === undefined ? {} : { warehouseId },
    );
    const ids = vehicles.map((v) => v.id);
    const [open, state, delayed, counts] = await Promise.all([
      this.repo.openTripsOfVehicles(ids),
      this.repo.serviceState(ids),
      this.repo.delayedTripCount(scope, warehouseId, now),
      this.repo.tripCounts(scope, warehouseId),
    ]);
    const busy = new Set(open.map((t) => t.vehicleId));
    const active = vehicles.filter((v) => v.status === 'ACTIVE');
    const inService = vehicles.filter(
      (v) => v.status === 'MAINTENANCE' || state.get(v.id)?.inService != null,
    );
    const soon = new Date(`${addDays(istDay(now), DUE_SOON_DAYS)}T00:00:00.000Z`);
    const onTrip = active.filter((v) => busy.has(v.id)).length;
    return {
      vehicles: vehicles.length,
      vehiclesAvailable: active.filter((v) => !busy.has(v.id) && state.get(v.id)?.inService == null)
        .length,
      vehiclesOnTrip: onTrip,
      vehiclesInService: inService.length,
      servicesDueSoon: [...state.values()].filter((s) => s.nextDue !== null && s.nextDue <= soon)
        .length,
      activeTrips: counts.filter((c) => OPEN.includes(c.status)).reduce((n, c) => n + c.n, 0),
      delayedTrips: delayed,
      /** Vehicles on an open trip ÷ ACTIVE vehicles (incl. shared-pool ones). */
      utilisationPct: active.length === 0 ? null : Math.round((onTrip / active.length) * 100),
    };
  }

  /** One row per vehicle: driver, open trip, derived status. Keyset by reg no (`cursor`). */
  async board(
    caller: Caller,
    f: { warehouseId?: string; vehicleClass?: string; status?: FleetStatus; q?: string },
    p: Paging,
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const now = new Date();
    // shortcut: whole fleet in memory (repo caps 500 vehicles), filtered + paged here; SQL paging past ~500 vehicles.
    const vehicles = (
      await this.repo.vehicles(scope, {
        ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
        ...(f.q === undefined ? {} : { q: f.q.replace(/\s+/g, '') }),
      })
    ).filter((v) => f.vehicleClass === undefined || v.vehicleClass === f.vehicleClass);
    const ids = vehicles.map((v) => v.id);
    const [open, state, defaults] = await Promise.all([
      this.repo.openTripsOfVehicles(ids),
      this.repo.serviceState(ids),
      this.repo.driversOfVehicles(ids),
    ]);
    const tripDrivers = await this.repo.driversByIds(
      open.flatMap((t) => (t.driverId === null ? [] : [t.driverId])),
    );
    const rows = vehicles.map((v) => {
      const t = open.find((x) => x.vehicleId === v.id) ?? null;
      const st = state.get(v.id) ?? { inService: null, nextDue: null };
      const status: FleetStatus =
        v.status === 'INACTIVE'
          ? 'INACTIVE'
          : st.inService !== null || v.status === 'MAINTENANCE'
            ? 'IN_SERVICE'
            : t === null
              ? 'AVAILABLE'
              : late(t, now)
                ? 'DELAYED'
                : t.status === 'DEPARTED'
                  ? 'EN_ROUTE'
                  : t.status === 'LOADING'
                    ? 'LOADING'
                    : 'ASSIGNED';
      const d =
        (t?.driverId == null ? undefined : tripDrivers.find((x) => x.id === t.driverId)) ??
        defaults.find((x) => x.defaultVehicleId === v.id);
      return {
        vehicleId: v.id,
        regNo: v.regNo,
        vehicleClass: v.vehicleClass,
        refrigerated: v.refrigerated,
        capacityKg: num(v.capacityKg),
        warehouseId: v.warehouseId,
        status,
        driver: d === undefined ? null : { id: d.id, name: d.name },
        trip:
          t === null
            ? null
            : {
                id: t.id,
                tripNo: t.tripNo,
                status: t.status,
                plannedDepartAt: t.plannedDepartAt,
                etaAt: t.etaAt,
              },
        inServiceNo: st.inService,
        nextServiceDue: st.nextDue === null ? null : dayOf(st.nextDue),
      };
    });
    const after = decodeCursor(p.cursor)?.[0];
    const page = rows.filter(
      (r) =>
        (f.status === undefined || r.status === f.status) &&
        (typeof after !== 'string' || r.regNo > after),
    );
    const items = page.slice(0, p.limit);
    return {
      items,
      nextCursor:
        page.length > p.limit && items.length > 0 ? encodeCursor([items.at(-1)?.regNo]) : null,
      limit: p.limit,
    };
  }

  // ── W18.04 load plan ──

  async loadPlan(caller: Caller, id: string) {
    return this.loadPlanOf(await this.visibleTrip(caller, id));
  }

  /**
   * Confirms the plan for the assignment the user saw (`assignmentVersion` from the read, the same
   * snapshot as the checklist): a shipment / vehicle / driver / carrier change → 409 ASSIGNMENT_CHANGED.
   */
  async confirmLoadPlan(caller: Caller, id: string, input: { assignmentVersion: number }) {
    const pre = await this.visibleTrip(caller, id);
    caller.access.require(ASSIGN, pre.warehouseId);
    const plan = await this.loadPlanOf(pre);
    if (plan.vehicle === null) throw conflict('VEHICLE_MISSING', 'Assign a vehicle first');
    if (plan.issues.length > 0)
      throw conflict('LOAD_PLAN_ISSUES', 'The load does not fit the vehicle', {
        issues: plan.issues,
      });
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id, ASSIGN);
      if (!EDITABLE.includes(t.status)) throw conflict('TRIP_LOCKED', `The trip is ${t.status}`);
      const hash = assignmentHash(t);
      if (hash !== plan.assignmentVersion || hash !== input.assignmentVersion)
        throw conflict('ASSIGNMENT_CHANGED', 'The trip changed; review the load plan again');
      await this.repo.updateTrip(tx, id, {
        loadPlanConfirmedAt: new Date(),
        loadPlanConfirmedBy: caller.userId,
        loadPlanAssignmentVersion: hash,
      });
      await this.audit(tx, caller, 'dispatch.load_plan_confirmed', 'trip', id, {
        assignmentVersion: hash,
        weight: plan.weight,
        volume: plan.volume,
        packages: plan.packages,
      });
    });
    return this.loadPlan(caller, id);
  }

  private async loadPlanOf(t: TripRow) {
    const ids = t.shipments.map((s) => s.shipmentId);
    const [facts, pkgs, v] = await Promise.all([
      this.deps.fulfilmentQueries.shipmentFacts(ids),
      this.deps.fulfilmentHandover.packagesOf(ids),
      t.vehicleId === null ? null : this.repo.vehicle(t.vehicleId),
    ]);
    const boxes = pkgs.map((p) => ({
      shipmentId: p.shipmentId,
      m3: packageM3(p),
      cold: isColdPackage(p),
    }));
    const cap =
      v === null
        ? null
        : {
            capacityKg: num(v.capacityKg) ?? 0,
            capacityM3: num(v.capacityM3),
            coldCapacityKg: num(v.coldCapacityKg),
          };
    const totals = loadPlanTotals({ shipments: facts, packages: boxes, vehicle: cap });
    const issues = fitIssues({
      shipments: facts,
      routeId: t.routeId,
      vehicle:
        v === null || cap === null
          ? null
          : {
              ...cap,
              refrigerated: v.refrigerated,
              status: v.status,
              eligible: v.eligible,
              coldEligible: v.coldEligible,
            },
      driver: null,
      carrier: null,
      loadM3: totals.volume.m3,
    });
    const hash = assignmentHash(t);
    return {
      tripId: t.id,
      tripNo: t.tripNo,
      status: t.status,
      vehicle: v === null ? null : this.vehicleBrief(v),
      ...totals,
      shipments: t.shipments.map((ts) => {
        const f = facts.find((x) => x.id === ts.shipmentId);
        const mine = boxes.filter((b) => b.shipmentId === ts.shipmentId);
        return {
          shipmentId: ts.shipmentId,
          shipmentNo: f?.shipmentNo ?? null,
          weightKg: f?.weightKg ?? null,
          coldRequired: f?.coldRequired ?? false,
          packages: mine.length,
          coldPackages: mine.filter((b) => b.cold).length,
        };
      }),
      issues,
      canConfirm: v !== null && issues.length === 0 && EDITABLE.includes(t.status),
      /** Send it back to confirm (same snapshot as the checklist). */
      assignmentVersion: hash,
      confirmation:
        t.loadPlanConfirmedAt === null
          ? null
          : {
              at: t.loadPlanConfirmedAt,
              by: t.loadPlanConfirmedBy,
              current: t.loadPlanAssignmentVersion === hash,
            },
    };
  }

  // ── W18.05 stop order + ETA ──

  /** `sequence` = the current stop indexes in the new order (before departure); `etaAt` until completed. */
  async updateRoute(
    caller: Caller,
    id: string,
    input: { sequence?: number[]; etaAt?: string | null; expectedVersion: number },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id, ASSIGN);
      if (t.version !== input.expectedVersion)
        throw conflict('VERSION_CONFLICT', 'The trip changed; read it again');
      const data: { routeStops?: JsonInput; etaAt?: Date | null } = {};
      const changes: DispatchTripChangeV1[] = [];
      if (input.sequence !== undefined) {
        if (!EDITABLE.includes(t.status))
          throw conflict(
            'TRIP_LOCKED',
            `The trip is ${t.status}; the stop order is fixed after departure`,
          );
        let base = t.routeStops as unknown as Stop[];
        if (base.length === 0 && t.routeId !== null)
          base = ((await this.repo.route(t.routeId, tx))?.stops ?? []) as unknown as Stop[];
        const r = reorderStops(base, input.sequence);
        if (r === null)
          throw new ValidationError([
            {
              path: 'body.sequence',
              message: `must list each of the ${String(base.length)} stops once (0-based)`,
            },
          ]);
        const onTrip = t.shipments.map((s) => s.shipmentId);
        const first = r.shipmentOrder.filter((s) => onTrip.includes(s));
        await this.repo.setStopOrder(tx, id, [
          ...first,
          ...onTrip.filter((s) => !first.includes(s)),
        ]);
        data.routeStops = r.stops as unknown as JsonInput;
        changes.push('SHIPMENTS');
      }
      if (input.etaAt !== undefined) {
        if (t.status === 'COMPLETED' || t.status === 'CANCELLED')
          throw conflict('TRIP_LOCKED', `The trip is ${t.status}`);
        data.etaAt = input.etaAt === null ? null : new Date(input.etaAt);
        changes.push('SCHEDULE');
      }
      await this.repo.updateTrip(tx, id, data);
      await this.audit(tx, caller, 'dispatch.route_updated', 'trip', id, {
        sequence: input.sequence ?? null,
        etaAt: input.etaAt ?? null,
      });
      const row = await this.repo.touchTrip(tx, id);
      await emitWarehouseEvent(
        tx,
        'dispatch.trip_changed.v1',
        tripSnapshot(row, changes),
        caller.requestId,
      );
    });
  }

  /** W18.08 outcome per shipment stop (DELIVERED · FAILED · PENDING) for the route read. */
  async stopOutcomes(t: TripRow) {
    const rows = await this.legRows(t);
    return new Map(
      rows.map((r) => [r.shipmentId, { outcome: r.outcome, status: r.status, leg: r.leg }]),
    );
  }

  // ── W18.09 closure ──

  async closure(caller: Caller, id: string) {
    return this.closureOf(await this.visibleTrip(caller, id));
  }

  /**
   * Loaded = boxes scanned onto this trip (all boxes for trips without staff scan-out); delivered /
   * failed per leg; returned = failed with a REATTEMPT / RETURN decision or a later leg;
   * difference = loaded − delivered − returned (boxes and shipments). Complete needs a note unless 0.
   */
  async closureOf(t: TripRow) {
    const rows = await this.legRows(t);
    const totals = closureTotals(rows);
    return {
      tripId: t.id,
      tripNo: t.tripNo,
      status: t.status,
      departedAt: t.departedAt,
      completedAt: t.completedAt,
      closureNote: t.closureNote,
      ...totals,
      needsNote: !totals.balanced,
      canClose: t.status === 'DEPARTED',
      lines: rows,
    };
  }

  private async legRows(t: TripRow) {
    const ids = t.shipments.map((s) => s.shipmentId);
    const [facts, pkgs, legs, decisions] = await Promise.all([
      this.deps.fulfilmentQueries.shipmentFacts(ids),
      this.deps.fulfilmentHandover.packagesOf(ids),
      this.repo.legsOf(ids),
      this.deps.fulfilmentHandover.failedDecisions(ids),
    ]);
    return t.shipments.map((ts) => {
      const f = facts.find((x) => x.id === ts.shipmentId);
      const mine = pkgs.filter((p) => p.shipmentId === ts.shipmentId);
      // shortcut: boxes never scanned here (app custody, older trips, an earlier leg) count whole; a
      // split shipment on an app-driver truck then counts twice — per-box custody counts if that matters.
      const here = mine.filter((p) => p.loadedTripId === t.id).length;
      const laterLeg = legs.some(
        (l) => l.shipmentId === ts.shipmentId && l.leg > ts.leg && l.trip.status !== 'CANCELLED',
      );
      const decision = decisions.get(ts.shipmentId) ?? null;
      return {
        shipmentId: ts.shipmentId,
        shipmentNo: f?.shipmentNo ?? null,
        leg: ts.leg,
        status: f?.status ?? null,
        packages: here > 0 ? here : mine.length,
        decision,
        ...legOutcome({ status: f?.status ?? '', laterLeg, decision }),
      };
    });
  }

  // ── W18.10 running cost ──

  async costs(caller: Caller, tripId: string) {
    const t = await this.visibleTrip(caller, tripId);
    return this.costView(t, await this.repo.tripCosts(tripId));
  }

  /** Several lines at once ("Save running costs"); paise; any trip status (fuel of a cancelled trip too). */
  async addCosts(
    caller: Caller,
    tripId: string,
    input: {
      items: { type: (typeof COST_TYPES)[number]; amountPaise: number; note?: string | null }[];
    },
  ) {
    const t = await this.visibleTrip(caller, tripId);
    caller.access.require(FLEET, t.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.addCosts(
        tx,
        input.items.map((i) => ({
          tripId,
          warehouseId: t.warehouseId,
          vehicleId: t.vehicleId,
          type: i.type,
          amountPaise: BigInt(i.amountPaise),
          note: i.note ?? null,
          createdBy: caller.userId,
        })),
      );
      await this.audit(tx, caller, 'dispatch.trip_costs_added', 'trip', tripId, {
        items: input.items,
        totalPaise: input.items.reduce((n, i) => n + i.amountPaise, 0),
      });
    });
    return this.costs(caller, tripId);
  }

  async voidCost(caller: Caller, tripId: string, costId: string, reason: string) {
    const t = await this.visibleTrip(caller, tripId);
    caller.access.require(FLEET, t.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.costOf(tx, tripId, costId);
      if (c === null) throw new NotFoundError('Cost');
      const n = await this.repo.voidCost(tx, tripId, costId, {
        voidedAt: new Date(),
        voidedBy: caller.userId,
        voidReason: reason,
      });
      if (n === 0) throw conflict('ALREADY_VOID', 'This cost is already void');
      await this.audit(
        tx,
        caller,
        'dispatch.trip_cost_voided',
        'trip_cost',
        costId,
        {
          tripId,
          type: c.type,
          amountPaise: Number(c.amountPaise),
        },
        reason,
      );
    });
    return this.costs(caller, tripId);
  }

  /** Per vehicle + type for an IST date range (default: this month to today; at most 366 days). */
  async runningCost(
    caller: Caller,
    f: { warehouseId?: string; vehicleId?: string; from?: string; to?: string },
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const today = istDay(new Date());
    const from = f.from ?? `${today.slice(0, 8)}01`;
    const to = f.to ?? today;
    if (from > to) throw unprocessable('BAD_RANGE', '`from` is after `to`');
    if (istStart(from) < istStart(addDays(to, -366)))
      throw unprocessable('RANGE_TOO_LONG', 'At most 366 days');
    const { sums, trips } = await this.repo.runningCost(scope, {
      ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
      ...(f.vehicleId === undefined ? {} : { vehicleId: f.vehicleId }),
      from: istStart(from),
      to: istStart(addDays(to, 1)),
    });
    const keys = [...new Set([...sums.map((s) => s.vehicleId), ...trips.map((s) => s.vehicleId)])];
    const vehicles = await this.repo.vehiclesByIds(keys.flatMap((k) => (k === null ? [] : [k])));
    const byType = (rows: typeof sums) =>
      Object.fromEntries(
        COST_TYPES.map((ty) => [
          ty,
          rows.filter((r) => r.type === ty).reduce((n, r) => n + Number(r.paise), 0),
        ]),
      ) as Record<(typeof COST_TYPES)[number], number>;
    const byVehicle = keys
      .map((k) => {
        const t = byType(sums.filter((s) => s.vehicleId === k));
        return {
          vehicleId: k,
          regNo: vehicles.find((v) => v.id === k)?.regNo ?? null,
          ...t,
          totalPaise: COST_TYPES.reduce((n, ty) => n + t[ty], 0),
          trips: trips.find((x) => x.vehicleId === k)?.trips ?? 0,
        };
      })
      .sort((a, b) => b.totalPaise - a.totalPaise);
    const all = byType(sums);
    return {
      from,
      to,
      totals: { ...all, totalPaise: COST_TYPES.reduce((n, ty) => n + all[ty], 0) },
      trips: byVehicle.reduce((n, v) => n + v.trips, 0),
      byVehicle,
    };
  }

  private costView(t: TripRow, rows: readonly TripCostRow[]) {
    const active = rows.filter((r) => r.status === 'ACTIVE');
    const sum = (ty: string) =>
      active.filter((r) => r.type === ty).reduce((n, r) => n + Number(r.amountPaise), 0);
    const totals = Object.fromEntries(COST_TYPES.map((ty) => [ty, sum(ty)])) as Record<
      (typeof COST_TYPES)[number],
      number
    >;
    return {
      tripId: t.id,
      tripNo: t.tripNo,
      status: t.status,
      vehicleId: t.vehicleId,
      totals: { ...totals, totalPaise: COST_TYPES.reduce((n, ty) => n + totals[ty], 0) },
      /** "Deliveries · 3 stops". */
      stops: t.shipments.length,
      items: rows.map((r) => ({
        id: r.id,
        tripId: r.tripId,
        type: r.type,
        amountPaise: Number(r.amountPaise),
        note: r.note,
        status: r.status,
        createdBy: r.createdBy,
        createdAt: r.createdAt,
        voidedAt: r.voidedAt,
        voidedBy: r.voidedBy,
        voidReason: r.voidReason,
      })),
    };
  }

  // ── W18.11 maintenance ──

  async services(
    caller: Caller,
    f: { warehouseId?: string; status?: string; vehicleId?: string; dueBefore?: string },
    p: Paging,
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const c = decodeCursor(p.cursor);
    const after: [Date, string] | null =
      c !== null && typeof c[0] === 'string' && typeof c[1] === 'string'
        ? [new Date(`${c[0]}T00:00:00.000Z`), c[1]]
        : null;
    const rows = await this.repo.services(scope, {
      ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
      ...(f.status === undefined ? {} : { status: f.status }),
      ...(f.vehicleId === undefined ? {} : { vehicleId: f.vehicleId }),
      ...(f.dueBefore === undefined ? {} : { dueBefore: new Date(`${f.dueBefore}T00:00:00.000Z`) }),
      after,
      limit: p.limit,
    });
    const items = rows.slice(0, p.limit);
    const last = items.at(-1);
    return {
      items: await this.serviceViews(items),
      nextCursor:
        rows.length > p.limit && last !== undefined
          ? encodeCursor([dayOf(last.dueDate), last.id])
          : null,
      limit: p.limit,
    };
  }

  /** W18.11 one vehicle: next service, in progress, open trip, history. Insurance / fitness = logistics documents. */
  async vehicleMaintenance(caller: Caller, vehicleId: string) {
    const v = await this.repo.vehicle(vehicleId);
    if (v === null) throw new NotFoundError('Vehicle');
    this.requireAt(caller, 'fulfilment.view', v.warehouseId);
    const [rows, state, open] = await Promise.all([
      this.repo.servicesOfVehicle(vehicleId, 50),
      this.repo.serviceState([vehicleId]),
      this.repo.openTripsOfVehicles([vehicleId]),
    ]);
    const st = state.get(vehicleId);
    return {
      vehicle: {
        ...this.vehicleBrief(v),
        status: v.status,
        warehouseId: v.warehouseId,
        version: v.version,
      },
      nextServiceDue: st?.nextDue == null ? null : dayOf(st.nextDue),
      inServiceNo: st?.inService ?? null,
      onTripNo: open[0]?.tripNo ?? null,
      services: await this.serviceViews(rows, [v]),
    };
  }

  async scheduleService(
    caller: Caller,
    vehicleId: string,
    input: { type: VehicleServiceRow['type']; dueDate: string; note?: string | null },
  ) {
    const v = await this.repo.vehicle(vehicleId);
    if (v === null) throw new NotFoundError('Vehicle');
    this.requireAt(caller, FLEET, v.warehouseId);
    if (input.dueDate < istDay(new Date()))
      throw new ValidationError([{ path: 'body.dueDate', message: 'is in the past' }]);
    const s = await this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.createService(tx, {
        serviceNo: await this.deps.stockService.nextDocNo(tx, 'SRV'),
        vehicleId,
        warehouseId: v.warehouseId,
        type: input.type,
        dueDate: new Date(`${input.dueDate}T00:00:00.000Z`),
        note: input.note ?? null,
        createdBy: caller.userId,
      });
      await this.audit(
        tx,
        caller,
        'dispatch.vehicle_service_scheduled',
        'vehicle_service',
        row.id,
        {
          serviceNo: row.serviceNo,
          regNo: v.regNo,
          type: row.type,
          dueDate: input.dueDate,
        },
      );
      return row;
    });
    await this.armReminder(s);
    const [view] = await this.serviceViews([s], [v]);
    return view;
  }

  /** SCHEDULED → IN_PROGRESS: the vehicle must be off every open trip; it is parked in MAINTENANCE. */
  async startService(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; note?: string | null },
  ) {
    return this.transition(caller, id, input.expectedVersion, ['SCHEDULED'], async (tx, s, v) => {
      const busy = await this.repo.activeTripOf(tx, 'vehicle', s.vehicleId);
      if (busy !== null)
        throw conflict('VEHICLE_ON_TRIP', `The vehicle is on trip ${busy.tripNo}`, {
          tripNo: busy.tripNo,
        });
      if (await this.repo.serviceInProgress(tx, s.vehicleId))
        throw conflict('ALREADY_IN_SERVICE', 'Another service of this vehicle is in progress');
      if (v.status === 'ACTIVE') await this.setVehicleStatus(tx, caller, v, 'MAINTENANCE');
      return {
        status: 'IN_PROGRESS' as const,
        startedAt: new Date(),
        startedBy: caller.userId,
        ...(input.note == null ? {} : { note: input.note }),
      };
    });
  }

  /** IN_PROGRESS → DONE (cost in paise, optional); the vehicle goes back to ACTIVE. */
  async completeService(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; costPaise?: number | null; note?: string | null },
  ) {
    return this.transition(
      caller,
      id,
      input.expectedVersion,
      ['IN_PROGRESS'],
      async (tx, _s, v) => {
        if (v.status === 'MAINTENANCE') await this.setVehicleStatus(tx, caller, v, 'ACTIVE');
        return {
          status: 'DONE' as const,
          completedAt: new Date(),
          completedBy: caller.userId,
          ...(input.costPaise == null ? {} : { costPaise: BigInt(input.costPaise) }),
          ...(input.note == null ? {} : { note: input.note }),
        };
      },
    );
  }

  async cancelService(
    caller: Caller,
    id: string,
    input: { reason: string; expectedVersion: number },
  ) {
    return this.transition(
      caller,
      id,
      input.expectedVersion,
      ['SCHEDULED', 'IN_PROGRESS'],
      async (tx, s, v) => {
        if (s.status === 'IN_PROGRESS' && v.status === 'MAINTENANCE')
          await this.setVehicleStatus(tx, caller, v, 'ACTIVE');
        return {
          status: 'CANCELLED' as const,
          cancelledAt: new Date(),
          cancelledBy: caller.userId,
          cancelReason: input.reason,
        };
      },
      input.reason,
    );
  }

  /** `maintenance-due` job: the scheduler hears about it the day before (skips a moved / started / cancelled one). */
  async remindDue(serviceId: string, dueDay: string): Promise<'SENT' | 'SKIPPED'> {
    const s = await this.repo.service(serviceId);
    if (s?.status !== 'SCHEDULED' || dayOf(s.dueDate) !== dueDay || s.warehouseId === null)
      return 'SKIPPED';
    const v = await this.repo.vehicle(s.vehicleId);
    const warehouseId = s.warehouseId;
    await this.deps.runInTransaction((tx) =>
      emitWarehouseEvent(
        tx,
        'warehouse.user_notice.v1',
        {
          userId: s.createdBy,
          warehouseId,
          kind: 'MAINTENANCE_DUE',
          refNo: s.serviceNo,
          title: 'Vehicle service due',
          body: `${v?.regNo ?? 'Vehicle'} · ${s.type.toLowerCase()} due on ${dueDay}`,
          deepLink: '/fleet/maintenance',
        },
        s.id,
      ),
    );
    return 'SENT';
  }

  /** MAINTENANCE_DUE: due within 3 days (MEDIUM) or overdue (HIGH → notified); shared-pool vehicles have no warehouse. */
  alertSources(): AlertSource[] {
    return [
      {
        types: ['MAINTENANCE_DUE'],
        candidates: async () => {
          const today = istDay(new Date());
          const rows = await this.repo.dueServices(
            new Date(`${addDays(today, DUE_SOON_DAYS)}T00:00:00.000Z`),
            2_000,
          );
          const vehicles = await this.repo.vehiclesByIds(rows.map((r) => r.vehicleId));
          return rows.flatMap((r): AlertCandidate[] => {
            if (r.warehouseId === null) return [];
            const due = dayOf(r.dueDate);
            const overdue = due < today;
            return [
              {
                warehouseId: r.warehouseId,
                type: 'MAINTENANCE_DUE',
                severity: overdue ? 'HIGH' : 'MEDIUM',
                // A new key once overdue: the MEDIUM alert resolves and a HIGH one is raised (notified).
                dedupeKey: `MAINTENANCE_DUE:${r.id}:${overdue ? 'OVERDUE' : 'SOON'}`,
                subject: {
                  kind: 'VEHICLE',
                  id: r.vehicleId,
                  label: vehicles.find((v) => v.id === r.vehicleId)?.regNo ?? r.serviceNo,
                },
                detail: `${r.serviceNo} · ${r.type} due ${due}${overdue ? ' (overdue)' : ''}`,
                action: { label: 'Open maintenance', kind: 'VEHICLE_SERVICE', refId: r.vehicleId },
              },
            ];
          });
        },
      },
    ];
  }

  // ── helpers ──

  /** Lock order: vehicle (UPDATE, the same row trip assignment takes FOR SHARE), then the service. */
  private async transition(
    caller: Caller,
    id: string,
    expectedVersion: number,
    from: readonly VehicleServiceRow['status'][],
    work: (
      tx: Tx,
      s: VehicleServiceRow,
      v: VehicleRow,
    ) => Promise<Parameters<Cradle['dispatchRepository']['updateService']>[2]>,
    reason: string | null = null,
  ) {
    const pre = await this.repo.service(id);
    if (pre === null) throw new NotFoundError('Vehicle service');
    this.requireAt(caller, FLEET, pre.warehouseId);
    const row = await this.deps.runInTransaction(async (tx) => {
      const v = await this.repo.lockVehicle(tx, pre.vehicleId, 'UPDATE');
      const s = await this.repo.lockService(tx, id);
      if (v === null || s === null) throw new NotFoundError('Vehicle service');
      if (s.version !== expectedVersion)
        throw conflict('VERSION_CONFLICT', 'The service changed; read it again');
      if (!from.includes(s.status)) throw conflict('INVALID_STATE', `The service is ${s.status}`);
      const data = await work(tx, s, v);
      const out = await this.repo.updateService(tx, id, data);
      await this.audit(
        tx,
        caller,
        `dispatch.vehicle_service_${out.status.toLowerCase()}`,
        'vehicle_service',
        id,
        {
          serviceNo: s.serviceNo,
          from: s.status,
          to: out.status,
          ...(out.costPaise === null ? {} : { costPaise: Number(out.costPaise) }),
        },
        reason,
      );
      return out;
    });
    const [view] = await this.serviceViews([row]);
    return view;
  }

  private async setVehicleStatus(
    tx: Tx,
    caller: Caller,
    v: VehicleRow,
    status: VehicleRow['status'],
  ) {
    const nv = await this.repo.updateVehicle(tx, v.id, { status });
    await emitVehicleChanged(tx, nv, caller.requestId);
  }

  private async armReminder(s: VehicleServiceRow) {
    const day = dayOf(s.dueDate);
    const delay = Math.max(0, istAt(addDays(day, -1), '09:00').getTime() - Date.now());
    // A lost reminder is covered by the MAINTENANCE_DUE alert of the 5-minute sweep.
    await this.deps.jobsRuntime
      .enqueue('maintenance-due', { serviceId: s.id, dueDay: day }, `mdue-${s.id}-${day}`, delay)
      .catch((e: unknown) => {
        this.deps.logger.warn({ err: e, serviceId: s.id }, 'maintenance reminder: enqueue failed');
      });
  }

  private async serviceViews(
    rows: readonly VehicleServiceRow[],
    known: readonly VehicleRow[] = [],
  ) {
    const missing = rows.map((r) => r.vehicleId).filter((id) => !known.some((v) => v.id === id));
    const vehicles = [...known, ...(await this.repo.vehiclesByIds(missing))];
    const today = istDay(new Date());
    return rows.map((r) => ({
      id: r.id,
      serviceNo: r.serviceNo,
      vehicleId: r.vehicleId,
      regNo: vehicles.find((v) => v.id === r.vehicleId)?.regNo ?? null,
      warehouseId: r.warehouseId,
      type: r.type,
      status: r.status,
      dueDate: dayOf(r.dueDate),
      overdue: r.status === 'SCHEDULED' && dayOf(r.dueDate) < today,
      note: r.note,
      costPaise: r.costPaise === null ? null : Number(r.costPaise),
      startedAt: r.startedAt,
      completedAt: r.completedAt,
      cancelledAt: r.cancelledAt,
      cancelReason: r.cancelReason,
      createdBy: r.createdBy,
      createdAt: r.createdAt,
      version: r.version,
    }));
  }

  private vehicleBrief(v: VehicleRow) {
    return {
      id: v.id,
      regNo: v.regNo,
      vehicleClass: v.vehicleClass,
      refrigerated: v.refrigerated,
      capacityKg: num(v.capacityKg),
      capacityM3: num(v.capacityM3),
      coldCapacityKg: num(v.coldCapacityKg),
      coldMinC: num(v.coldMinC),
      coldMaxC: num(v.coldMaxC),
    };
  }

  private async visibleTrip(caller: Caller, id: string) {
    const t = await this.repo.trip(id);
    if (t === null) throw new NotFoundError('Trip');
    caller.access.require('fulfilment.view', t.warehouseId);
    return t;
  }

  private async lockTrip(tx: Tx, caller: Caller, id: string, key: string) {
    const t = await this.repo.lockTrip(tx, id);
    if (t === null) throw new NotFoundError('Trip');
    caller.access.require(key, t.warehouseId);
    return t;
  }

  /** A shared-pool vehicle (no warehouse) needs the key at some warehouse. */
  private requireAt(caller: Caller, key: string, warehouseId: string | null) {
    if (warehouseId !== null) caller.access.require(key, warehouseId);
    else if (!caller.access.holdsAnywhere(key)) throw new ForbiddenError();
  }

  private scope(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require('fulfilment.view', warehouseId);
    return caller.access.scope('fulfilment.view');
  }

  private async audit(
    tx: Tx,
    caller: Caller,
    action: string,
    targetType: 'trip' | 'trip_cost' | 'vehicle_service',
    id: string,
    after: Record<string, unknown>,
    reason: string | null = null,
  ) {
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      { action, targetType, targetId: id, after, reason },
    );
  }
}
