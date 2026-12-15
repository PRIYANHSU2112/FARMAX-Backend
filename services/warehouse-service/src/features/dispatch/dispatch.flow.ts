import { AppError, ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import type { Paging } from '../../middleware/paging.js';
import { addDays, istDay } from '../fulfilment/index.js';
import type { CarrierRow, DriverRow, TripRow, VehicleRow } from './dispatch.repository.js';
import {
  type FitIssue,
  assignmentHash,
  checklistItems,
  fitIssues,
  scanOutState,
} from './dispatch.rules.js';

export type BoardTab = 'ready' | 'assigned' | 'in_transit' | 'completed';

const OPEN: TripRow['status'][] = ['PLANNED', 'LOADING', 'DEPARTED'];
const EDITABLE: TripRow['status'][] = ['PLANNED', 'LOADING'];
/** Shipments that can sit on a PLANNED / LOADING trip (DISPATCHED = the other half of a split). */
const ON_TRIP = [
  'ALLOCATED',
  'ASSIGNED',
  'PICKING',
  'PACKING',
  'QC',
  'READY_TO_DISPATCH',
  'DISPATCHED',
  'DELIVERY_FAILED',
];
const num = (d: { toString(): string } | null | undefined) =>
  d === null || d === undefined ? null : Number(d.toString());
const conflict = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
const reg = (r: string) => r.replace(/\s+/g, '').toUpperCase();
const boxCode = (shipmentNo: string, boxNo: number) =>
  `${shipmentNo}-${String(boxNo).padStart(2, '0')}`;
/** D-75 cut-over: only trips made after the deploy (flowVersion 1) and not transfers are gated. */
const gated = (t: Pick<TripRow, 'flowVersion' | 'type'>) =>
  t.flowVersion >= 1 && t.type !== 'TRANSFER';
/** A shipment-facts read already started by the caller (shared, not repeated). */
type Facts = ReturnType<Cradle['fulfilmentQueries']['shipmentFacts']>;

/**
 * D-75 P4 dispatch wizard (07 + W11): board, KPIs, activity, readiness, fit check, checklist,
 * staff scan-out + driver acknowledgement (drivers without the app), trip ↔ gate entry, and the
 * depart gates of flowVersion 1 trips (DispatchService.depart calls preDepart / departGatesInTx).
 */
export class DispatchFlow {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'dispatchRepository'
      | 'dispatchService'
      | 'fulfilmentQueries'
      | 'fulfilmentHandover'
      | 'gateEntries'
      | 'config'
      | 'runInTransaction'
      | 'auditService'
    >,
  ) {}

  private get repo() {
    return this.deps.dispatchRepository;
  }

  // ── board (W11.01 / 07) ──

  async board(caller: Caller, f: { tab: BoardTab; warehouseId?: string; q?: string; channel?: string; priority?: string; zone?: string }, p: Paging) {
    const scope = this.scope(caller, f.warehouseId);
    const base = {
      ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
      ...(f.q === undefined ? {} : { q: f.q }),
      ...(f.channel === undefined ? {} : { channel: f.channel }),
      ...(f.priority === undefined ? {} : { priority: f.priority }),
      ...(f.zone === undefined ? {} : { zone: f.zone }),
    };
    const fq = this.deps.fulfilmentQueries;
    const page =
      f.tab === 'ready'
        ? await fq.shipmentPage(
            caller,
            {
              ...base,
              statuses: ['READY_TO_DISPATCH'],
              redelivery: true,
              excludeIds: await this.repo.tripShipmentIds(scope, f.warehouseId, OPEN),
            },
            p,
          )
        : f.tab === 'assigned'
          ? await fq.shipmentPage(
              caller,
              {
                ...base,
                statuses: ON_TRIP,
                ids: await this.repo.tripShipmentIds(scope, f.warehouseId, EDITABLE),
              },
              p,
            )
          : await fq.shipmentPage(
              caller,
              {
                ...base,
                statuses:
                  f.tab === 'in_transit'
                    ? ['DISPATCHED', 'OUT_FOR_DELIVERY']
                    : ['DELIVERED', 'FULFILLED', 'RETURNED_TO_WAREHOUSE'],
              },
              p,
            );
    const ids = page.items.map((s) => s.id);
    const [trips, docs] = await Promise.all([
      this.repo.tripsOfShipments(ids),
      this.deps.fulfilmentHandover.activeDocs(ids),
    ]);
    const [vehicles, drivers] = await Promise.all([
      this.repo.vehiclesByIds(trips.flatMap((t) => (t.vehicleId === null ? [] : [t.vehicleId]))),
      this.repo.driversByIds(trips.flatMap((t) => (t.driverId === null ? [] : [t.driverId]))),
    ]);
    const threshold = this.deps.config.EWAY_BILL_THRESHOLD_PAISE;
    return {
      ...page,
      items: page.items.map((s) => {
        // newest trip first (tripsOfShipments orders by createdAt desc)
        const t = trips.find((x) => x.shipments.some((y) => y.shipmentId === s.id)) ?? null;
        const ewayRequired = Math.round(Number(s.value) * 100) > threshold;
        return {
          shipmentId: s.id,
          shipmentNo: s.shipmentNo,
          orderId: s.orderId,
          orderNo: s.orderNo,
          warehouseId: s.warehouseId,
          status: s.status,
          holdActive: s.holdActive,
          isBulk: s.isBulk,
          channel: s.channel,
          priority: s.priority,
          packages: s.packages,
          pallets: s.palletCount,
          zone: s.district,
          coldRequired: s.coldRequired,
          customer: s.farmName ?? s.customerName,
          destination: { district: s.district, pinCode: s.pinCode },
          weightKg: Number(s.weightKg.toFixed(3)),
          value: s.value.toFixed(2),
          slaDueAt: s.slaDueAt,
          stagedAt: s.stagedAt,
          dispatchedAt: s.dispatchedAt,
          deliveredAt: s.deliveredAt,
          invoiceNo: s.invoiceDocNo,
          qcPassed: s.qcPassedAt !== null,
          ewayBill: {
            required: ewayRequired,
            entered: (docs.get(s.id) ?? []).some((d) => d.docType === 'EWAY_BILL'),
          },
          redelivery:
            s.status === 'DELIVERY_FAILED' && s.rescheduledFor !== null
              ? { slotStart: s.rescheduledFor, slotEnd: s.rescheduledUntil }
              : null,
          trip:
            t === null
              ? null
              : {
                  id: t.id,
                  tripNo: t.tripNo,
                  status: t.status,
                  leg: t.shipments.find((y) => y.shipmentId === s.id)?.leg ?? 1,
                  vehicleRegNo: vehicles.find((v) => v.id === t.vehicleId)?.regNo ?? null,
                  driverName: drivers.find((d) => d.id === t.driverId)?.name ?? null,
                  plannedDepartAt: t.plannedDepartAt,
                  windowStart: t.windowStart,
                  windowEnd: t.windowEnd,
                },
        };
      }),
    };
  }

  /** 07 dispatch overview + W11.01 KPIs (on-time % over the last 7 IST days). */
  async kpis(caller: Caller, warehouseId?: string, filter: { channel?: string; priority?: string; zone?: string } = {}) {
    const scope = this.scope(caller, warehouseId);
    const today = istDay(new Date());
    const [c, trips, daily] = await Promise.all([
      this.deps.fulfilmentHandover.boardCounts(scope, warehouseId, filter),
      this.repo.openTripCounts(scope, warehouseId),
      this.deps.fulfilmentQueries.dailyRows(scope, warehouseId, addDays(today, -6), today),
    ]);
    // D-78 C43. Trip counts and on-time % are per trip / warehouse, so the board filters do not apply to them.
    const [moves, unplanned] = await Promise.all([
      this.deps.fulfilmentHandover.dayMoves(scope, warehouseId, filter, new Date(`${today}T00:00:00+05:30`)),
      this.deps.fulfilmentQueries.shipmentPage(
        caller,
        {
          ...filter,
          ...(warehouseId === undefined ? {} : { warehouseId }),
          statuses: ['READY_TO_DISPATCH'],
          excludeIds: await this.repo.tripShipmentIds(scope, warehouseId, OPEN),
        },
        { page: 1, limit: 1 },
      ),
    ]);
    const planned = Math.max(0, c.ready - (unplanned.total ?? 0));
    const change = (now: number, was: number) => (was === 0 ? null : Math.round(((now - was) / was) * 1000) / 10);
    const delivered = daily.reduce((n, d) => n + d.delivered, 0);
    const onTime = daily.reduce((n, d) => n + d.onTimeDelivery, 0);
    const pipe = (key: string, label: string, done: number, total: number) => ({
      key,
      label,
      done,
      total,
    });
    return {
      readyToDispatch: c.ready,
      dispatchedToday: moves.dispatched.today,
      delivered: moves.delivered.today,
      delta: {
        previous: { dispatchedToday: moves.dispatched.yesterday, delivered: moves.delivered.yesterday },
        changePct: {
          dispatchedToday: change(moves.dispatched.today, moves.dispatched.yesterday),
          delivered: change(moves.delivered.today, moves.delivered.yesterday),
        },
        basis: 'YESTERDAY',
      },
      statusMix: [
        { status: 'READY', count: c.ready },
        { status: 'IN_TRANSIT', count: c.inTransit },
        { status: 'DELIVERED_TODAY', count: moves.delivered.today },
        { status: 'FAILED', count: c.failed },
      ],
      /** Shipments delivered in the last 7 IST days, by proof. */
      podMix: [
        { type: 'OTP', count: moves.pod.otp },
        { type: 'OVERRIDE', count: moves.pod.override },
        { type: 'NO_POD', count: moves.pod.none },
      ],
      planCoveragePct: c.ready === 0 ? null : Math.round((planned / c.ready) * 1000) / 10,
      redelivery: c.redelivery,
      vehiclesScheduled: (trips.get('PLANNED') ?? 0) + (trips.get('LOADING') ?? 0),
      tripsInTransit: trips.get('DEPARTED') ?? 0,
      shipmentsInTransit: c.inTransit,
      failedDeliveries: c.failed,
      ewayBills: { required: c.ewayRequired, entered: c.ewayEntered },
      onTimePct: delivered === 0 ? null : Math.round((onTime / delivered) * 1000) / 10,
      onTimeDays: 7,
      documents: [
        pipe('INVOICE', 'GST invoice', c.readyInvoiced, c.ready),
        pipe('PACKING_QC', 'Packing & QC', c.readyQcPassed, c.ready),
        pipe('EWAY_BILL', 'E-way bill', c.ewayEntered, c.ewayRequired),
        pipe('DELIVERY_NOTE', 'Delivery note', c.ready, c.ready),
      ],
    };
  }

  async activity(caller: Caller, warehouseId: string | undefined, limit: number) {
    return await this.deps.fulfilmentHandover.activity(
      this.scope(caller, warehouseId),
      warehouseId,
      limit,
    );
  }

  /** W11.02 order details: the shipment readiness + its trip legs. */
  async readiness(caller: Caller, shipmentId: string) {
    const r = await this.deps.fulfilmentHandover.readiness(caller, shipmentId);
    const legs = (await this.repo.legsOf([shipmentId])).filter(
      (l) => l.trip.status !== 'CANCELLED',
    );
    const cur = legs[0] === undefined ? null : await this.repo.trip(legs[0].trip.id);
    const [v, d] = await Promise.all([
      cur?.vehicleId == null ? null : this.repo.vehicle(cur.vehicleId),
      cur?.driverId == null ? null : this.repo.driver(cur.driverId),
    ]);
    return {
      ...r,
      trip:
        cur === null
          ? null
          : {
              id: cur.id,
              tripNo: cur.tripNo,
              status: cur.status,
              leg: legs[0]?.leg ?? 1,
              vehicleRegNo: v?.regNo ?? null,
              driverName: d?.name ?? null,
              plannedDepartAt: cur.plannedDepartAt,
              windowStart: cur.windowStart,
              windowEnd: cur.windowEnd,
              departedAt: cur.departedAt,
              etaAt: cur.etaAt,
            },
      legs: legs.map((l) => ({
        leg: l.leg,
        tripId: l.trip.id,
        tripNo: l.trip.tripNo,
        status: l.trip.status,
        departedAt: l.trip.departedAt,
      })),
    };
  }

  // ── W11.03 fit check (read only) ──

  async fitCheck(
    caller: Caller,
    i: {
      warehouseId: string;
      shipmentIds: string[];
      vehicleId?: string | null;
      driverId?: string | null;
      carrierId?: string | null;
      routeId?: string | null;
    },
  ) {
    caller.access.require('fulfilment.view', i.warehouseId);
    const [facts, v, d, c] = await Promise.all([
      this.deps.fulfilmentQueries.shipmentFacts(i.shipmentIds),
      i.vehicleId == null ? null : this.repo.vehicle(i.vehicleId),
      i.driverId == null ? null : this.repo.driver(i.driverId),
      i.carrierId == null ? null : this.repo.carrier(i.carrierId),
    ]);
    if (i.vehicleId != null && v === null) throw new NotFoundError('Vehicle');
    if (i.driverId != null && d === null) throw new NotFoundError('Driver');
    if (i.carrierId != null && c === null) throw new NotFoundError('Carrier');
    const unknown = i.shipmentIds.filter(
      (id) => !facts.some((f) => f.id === id && f.warehouseId === i.warehouseId),
    );
    if (unknown.length > 0)
      throw new ValidationError([
        { path: 'body.shipmentIds', message: `${unknown.join(', ')} not found at this warehouse` },
      ]);
    const [busyV, busyD] = await Promise.all([
      this.repo.openTripNos('vehicle', v === null ? [] : [v.id]),
      this.repo.openTripNos('driver', d === null ? [] : [d.id]),
    ]);
    const issues = this.fitOf(i.warehouseId, facts, i.routeId ?? null, v, d, c);
    for (const [kind, busy] of [
      ['VEHICLE', busyV],
      ['DRIVER', busyD],
    ] as const)
      for (const tripNo of busy.values())
        issues.push({ code: `${kind}_BUSY`, message: `On trip ${tripNo}` });
    const kg = facts.reduce((n, f) => n + f.weightKg, 0);
    const cap = num(v?.capacityKg);
    return {
      ok: issues.length === 0,
      issues,
      totals: {
        shipments: facts.length,
        weightKg: Math.round(kg * 10) / 10,
        capacityKg: cap,
        utilisationPct: cap === null || cap === 0 ? null : Math.round((kg / cap) * 100),
        coldRequired: facts.some((f) => f.coldRequired),
      },
    };
  }

  // ── W11.05 checklist ──

  async checklist(caller: Caller, id: string) {
    const t = await this.visibleTrip(caller, id);
    return this.checklistView(t, await this.evaluate(t));
  }

  /**
   * Confirms the checklist for the assignment the user saw (`assignmentVersion` from the read):
   * a vehicle / driver / carrier / shipment change in between → 409 ASSIGNMENT_CHANGED.
   */
  async confirmChecklist(caller: Caller, id: string, input: { assignmentVersion: number }) {
    const pre = await this.visibleTrip(caller, id);
    caller.access.require('logistics.dispatch_assign', pre.warehouseId);
    const ev = await this.evaluate(pre);
    if (!ev.ok)
      throw conflict('CHECKLIST_FAILED', 'Some checklist items are not met', {
        items: ev.failing,
      });
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id);
      if (!EDITABLE.includes(t.status)) throw conflict('TRIP_LOCKED', `The trip is ${t.status}`);
      const hash = assignmentHash(t);
      if (hash !== ev.hash || hash !== input.assignmentVersion)
        throw conflict('ASSIGNMENT_CHANGED', 'The trip changed; review the checklist again');
      await this.repo.updateTrip(tx, id, {
        checklist: ev.items as never,
        checklistConfirmedAt: new Date(),
        checklistConfirmedBy: caller.userId,
        checklistAssignmentVersion: hash,
      });
      await this.audit(tx, caller, 'dispatch.checklist_confirmed', id, { assignmentVersion: hash });
    });
    return this.checklist(caller, id);
  }

  // ── W11.06 scan-out (drivers without the app) ──

  async scanOut(caller: Caller, id: string) {
    const t = await this.visibleTrip(caller, id);
    const ids = t.shipments.map((s) => s.shipmentId);
    const [facts, pkgs, state, driver] = await Promise.all([
      this.deps.fulfilmentQueries.shipmentFacts(ids),
      this.deps.fulfilmentHandover.packagesOf(ids),
      this.scanState(undefined, t),
      t.driverId === null ? null : this.repo.driver(t.driverId),
    ]);
    const noOf = new Map(facts.map((f) => [f.id, f.shipmentNo]));
    const app = driver?.appUserId != null;
    return {
      tripId: t.id,
      tripNo: t.tripNo,
      status: t.status,
      /** APP_CUSTODY: the app driver confirms pickup in the app (D-67); STAFF_SCAN: scan here. */
      mode: app ? 'APP_CUSTODY' : 'STAFF_SCAN',
      complete: state.complete,
      loaded: state.loaded,
      total: state.total,
      shipments: state.shipments.map((s) => ({ ...s, shipmentNo: noOf.get(s.shipmentId) ?? '' })),
      packages: pkgs.map((pk) => ({
        id: pk.id,
        shipmentId: pk.shipmentId,
        boxNo: pk.boxNo,
        code: boxCode(noOf.get(pk.shipmentId) ?? '', pk.boxNo),
        status: pk.status,
        sealNo: pk.sealNo,
        loaded: pk.loadedTripId === t.id,
        loadedElsewhere: pk.loadedTripId !== null && pk.loadedTripId !== t.id,
        loadedAt: pk.loadedTripId === t.id ? pk.loadedAt : null,
      })),
      custodyStatus: t.custodyStatus,
      driverAck:
        t.driverAckAt === null
          ? null
          : { at: t.driverAckAt, by: t.driverAckBy, name: t.driverAckName },
      ready: app ? t.custodyStatus === 'ACCEPTED' : state.complete && t.driverAckAt !== null,
    };
  }

  /** One package label scanned onto the truck. A refusal is logged outside the rolled-back work. */
  async scan(caller: Caller, id: string, code: string) {
    const pre = await this.visibleTrip(caller, id);
    caller.access.require('logistics.dispatch_assign', pre.warehouseId);
    const facts = await this.deps.fulfilmentQueries.shipmentFacts(
      pre.shipments.map((s) => s.shipmentId),
    );
    const handover = this.deps.fulfilmentHandover;
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const t = await this.lockTrip(tx, caller, id);
        if (!EDITABLE.includes(t.status)) throw conflict('TRIP_LOCKED', `The trip is ${t.status}`);
        if (t.type === 'TRANSFER')
          throw conflict('TRANSFER_TRIP', 'Transfer boxes are checked in the restock flow');
        const driver = t.driverId === null ? null : await this.repo.driver(t.driverId, tx);
        if (driver?.appUserId != null)
          throw conflict('APP_DRIVER_CUSTODY', 'The app driver confirms the pickup in the app');
        const shipments = t.shipments.flatMap((ts) => {
          const f = facts.find((x) => x.id === ts.shipmentId);
          return f === undefined ? [] : [{ id: f.id, shipmentNo: f.shipmentNo }];
        });
        const pk = await handover.loadInTx(tx, {
          code,
          tripId: id,
          shipments,
          userId: caller.userId,
        });
        await handover.logLoad(tx, {
          warehouseId: t.warehouseId,
          result: 'OK',
          code,
          tripId: id,
          shipmentId: pk.shipmentId,
          packageId: pk.id,
          userId: caller.userId,
        });
        const state = await this.scanState(tx, t);
        // A box added after the driver signed: the driver signs again.
        await this.repo.updateTrip(tx, id, {
          driverAckAt: null,
          driverAckBy: null,
          driverAckName: null,
          scanOutDoneAt: state.complete ? new Date() : null,
        });
        return {
          result: 'LOADED',
          packageId: pk.id,
          shipmentId: pk.shipmentId,
          shipmentNo: pk.shipmentNo,
          boxNo: pk.boxNo,
          loaded: state.loaded,
          total: state.total,
          complete: state.complete,
        };
      });
    } catch (error) {
      const reason = (error as AppError).details as { reason?: string } | undefined;
      if (error instanceof AppError && typeof reason?.reason === 'string')
        await handover
          .logLoad(null, {
            warehouseId: pre.warehouseId,
            result: reason.reason,
            code,
            tripId: id,
            userId: caller.userId,
          })
          .catch(() => undefined);
      throw error;
    }
  }

  /** The driver (no app) signs for every package scanned out (name as signed; default = driver). */
  async acknowledge(caller: Caller, id: string, input: { name?: string | null }) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id);
      if (!EDITABLE.includes(t.status)) throw conflict('TRIP_LOCKED', `The trip is ${t.status}`);
      const driver = t.driverId === null ? null : await this.repo.driver(t.driverId, tx);
      if (driver === null) throw conflict('DRIVER_MISSING', 'Assign a driver first');
      if (driver.appUserId !== null)
        throw conflict('APP_DRIVER_CUSTODY', 'The app driver confirms the pickup in the app');
      const state = await this.scanState(tx, t);
      if (!state.complete)
        throw conflict('SCAN_OUT_INCOMPLETE', 'Scan every package out first', {
          loaded: state.loaded,
          total: state.total,
        });
      const name = input.name ?? driver.name;
      await this.repo.updateTrip(tx, id, {
        driverAckAt: new Date(),
        driverAckBy: caller.userId,
        driverAckName: name,
        scanOutDoneAt: t.scanOutDoneAt ?? new Date(),
      });
      await this.audit(tx, caller, 'dispatch.driver_acknowledged', id, {
        name,
        packages: state.total,
      });
    });
    return this.scanOut(caller, id);
  }

  // ── W11.12 trip ↔ gate entry ──

  /** Links the truck's gate entry (purpose DISPATCH_TRIP); its pass-out / exit wait for depart. */
  async linkGateEntry(caller: Caller, id: string, gateEntryId: string) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id);
      if (t.status === 'CANCELLED' || t.status === 'COMPLETED')
        throw conflict('TRIP_LOCKED', `The trip is ${t.status}`);
      const e = await this.deps.gateEntries.forTrip(gateEntryId, tx);
      if (e?.warehouseId !== t.warehouseId) throw new NotFoundError('Gate entry');
      if (e.purpose !== 'DISPATCH_TRIP')
        throw conflict('NOT_DISPATCH_ENTRY', 'The gate entry is not for a dispatch trip');
      if (e.exitedAt !== null) throw conflict('ENTRY_CLOSED', 'The truck has already left');
      const v = t.vehicleId === null ? null : await this.repo.vehicle(t.vehicleId, tx);
      if (v !== null && reg(v.regNo) !== reg(e.vehicleRegNo))
        throw conflict(
          'VEHICLE_MISMATCH',
          `The gate entry truck ${e.vehicleRegNo} is not the trip vehicle ${v.regNo}`,
        );
      const mine = await this.repo.gateLinkOfTrip(id, tx);
      if (mine?.gateEntryId === gateEntryId) return;
      if (mine !== null) throw conflict('TRIP_LINKED', 'The trip already has a gate entry');
      if ((await this.repo.gateLinkOfEntry(tx, gateEntryId)) !== null)
        throw conflict('ENTRY_LINKED', 'The gate entry belongs to another trip');
      await this.repo.linkGate(tx, { tripId: id, gateEntryId, linkedBy: caller.userId });
      await this.audit(tx, caller, 'dispatch.gate_linked', id, { gateEntryId, entryNo: e.entryNo });
    });
    return this.deps.dispatchService.weighbridgeView(caller, id);
  }

  /** The linked gate entry with its weighments (trip weighbridge read). */
  async gateOf(tripId: string) {
    const link = await this.repo.gateLinkOfTrip(tripId);
    return link === null ? null : this.deps.gateEntries.forTrip(link.gateEntryId);
  }

  // ── W11.07 steps + depart gates ──

  /** Wizard steps + what still blocks depart (flowVersion 1 trips; null steps for older ones). */
  async steps(t: TripRow, facts?: Facts) {
    if (!gated(t)) return { steps: null, blockers: [] as string[], assignmentVersion: null };
    const [ev, scan] = await Promise.all([this.evaluate(t, facts), this.scanState(undefined, t)]);
    const app = ev.driver?.appUserId != null;
    const assigned = t.vehicleId !== null && t.driverId !== null;
    const confirmed = t.checklistConfirmedAt !== null && t.checklistAssignmentVersion === ev.hash;
    const loaded = app ? t.custodyStatus === 'ACCEPTED' : scan.complete && t.driverAckAt !== null;
    const left = t.status === 'DEPARTED' || t.status === 'COMPLETED';
    const blockers = [
      ...(assigned ? [] : ['VEHICLE_OR_DRIVER_MISSING']),
      ...(ev.ok ? [] : ['CHECKLIST_FAILED']),
      ...(confirmed ? [] : ['CHECKLIST_NOT_CONFIRMED']),
      ...(loaded
        ? []
        : [
            app
              ? 'CUSTODY_NOT_ACCEPTED'
              : scan.complete
                ? 'DRIVER_ACK_MISSING'
                : 'SCAN_OUT_INCOMPLETE',
          ]),
    ];
    return {
      steps: [
        { key: 'ASSIGN', label: 'Assign partner', done: assigned },
        { key: 'SCHEDULE', label: 'Schedule', done: t.plannedDepartAt !== null },
        { key: 'CHECKLIST', label: 'Dispatch checklist', done: confirmed },
        { key: 'SCAN_OUT', label: 'Scan-out', done: loaded },
        { key: 'CONFIRM', label: 'Confirm dispatch', done: left },
      ],
      blockers: left || t.status === 'CANCELLED' ? [] : blockers,
      /** For "Confirm checklist" (the current assignment snapshot). */
      assignmentVersion: ev.hash,
    };
  }

  /** Before the depart transaction: every blocking checklist item still holds. */
  async preDepart(t: TripRow) {
    if (!gated(t)) return;
    const ev = await this.evaluate(t);
    if (!ev.ok)
      throw conflict('CHECKLIST_FAILED', 'Some checklist items are not met', { items: ev.failing });
  }

  /** Inside the depart transaction (trip locked): confirmation for THIS assignment + scan-out. */
  async departGatesInTx(tx: Tx, t: TripRow, appDriver: boolean) {
    if (!gated(t)) return;
    if (t.checklistConfirmedAt === null || t.checklistAssignmentVersion !== assignmentHash(t))
      throw conflict(
        'CHECKLIST_NOT_CONFIRMED',
        'Confirm the dispatch checklist for this assignment',
      );
    if (appDriver) return; // custody ACCEPTED is checked by depart for every trip
    const s = await this.scanState(tx, t);
    if (!s.complete)
      throw conflict('SCAN_OUT_INCOMPLETE', 'Scan every package out first', {
        loaded: s.loaded,
        total: s.total,
      });
    if (t.driverAckAt === null)
      throw conflict('DRIVER_ACK_MISSING', 'The driver has not signed for the load');
  }

  // ── helpers ──

  private async evaluate(t: TripRow, preloaded?: Facts) {
    const ids = t.shipments.map((s) => s.shipmentId);
    const [facts, cf, route, v, d, c] = await Promise.all([
      preloaded ?? this.deps.fulfilmentQueries.shipmentFacts(ids),
      this.deps.fulfilmentHandover.checklistFacts(ids),
      t.routeId === null ? null : this.repo.route(t.routeId),
      t.vehicleId === null ? null : this.repo.vehicle(t.vehicleId),
      t.driverId === null ? null : this.repo.driver(t.driverId),
      t.carrierId === null ? null : this.repo.carrier(t.carrierId),
    ]);
    const items = checklistItems(
      t.shipments.flatMap((ts) => {
        const f = cf.get(ts.shipmentId);
        return f === undefined ? [] : [{ ...f, leg: ts.leg }];
      }),
      {
        departAt: new Date(Math.max(Date.now(), t.plannedDepartAt?.getTime() ?? 0)),
        transitMinutes: route?.transitMinutes ?? null,
        fit: this.fitOf(t.warehouseId, facts, t.routeId, v, d, c),
      },
    );
    const ok = t.shipments.length > 0 && items.every((x) => x.ok || !x.blocking);
    return {
      items,
      ok,
      driver: d,
      hash: assignmentHash(t),
      failing: items
        .filter((x) => !x.ok && x.blocking)
        .map((x) => ({ key: x.key, failing: x.failing })),
    };
  }

  private checklistView(t: TripRow, ev: Awaited<ReturnType<DispatchFlow['evaluate']>>) {
    return {
      tripId: t.id,
      tripNo: t.tripNo,
      status: t.status,
      flowVersion: t.flowVersion,
      items: ev.items,
      canConfirm: ev.ok && EDITABLE.includes(t.status),
      assignmentVersion: ev.hash,
      confirmation:
        t.checklistConfirmedAt === null
          ? null
          : {
              at: t.checklistConfirmedAt,
              by: t.checklistConfirmedBy,
              current: t.checklistAssignmentVersion === ev.hash,
            },
    };
  }

  private fitOf(
    warehouseId: string,
    facts: readonly {
      shipmentNo: string;
      weightKg: number;
      coldRequired: boolean;
      routeId: string | null;
    }[],
    routeId: string | null,
    v: VehicleRow | null,
    d: DriverRow | null,
    c: CarrierRow | null,
  ): FitIssue[] {
    const issues = fitIssues({
      shipments: facts,
      routeId,
      vehicle:
        v === null
          ? null
          : {
              capacityKg: num(v.capacityKg) ?? 0,
              refrigerated: v.refrigerated,
              status: v.status,
              eligible: v.eligible,
              coldEligible: v.coldEligible,
            },
      driver:
        d === null
          ? null
          : {
              status: d.status,
              appUser: d.appUserId !== null,
              eligible: d.eligible,
              coldEligible: d.coldEligible,
            },
      carrier:
        c === null ? null : { status: c.status, coldCapable: c.coldCapable, routeIds: c.routeIds },
    });
    if (v?.warehouseId != null && v.warehouseId !== warehouseId)
      issues.push({
        code: 'VEHICLE_OTHER_WAREHOUSE',
        message: 'The vehicle belongs to another warehouse',
      });
    if (d?.warehouseId != null && d.warehouseId !== warehouseId)
      issues.push({
        code: 'DRIVER_OTHER_WAREHOUSE',
        message: 'The driver belongs to another warehouse',
      });
    return issues;
  }

  /** Scan-out state now (inside a transaction when given). */
  private async scanState(tx: Tx | undefined, t: TripRow) {
    const ids = t.shipments.map((s) => s.shipmentId);
    // Sequential inside a transaction (one connection); parallel on the pool otherwise.
    const [pkgs, legs] =
      tx === undefined
        ? await Promise.all([this.deps.fulfilmentHandover.packagesOf(ids), this.repo.legsOf(ids)])
        : [await this.deps.fulfilmentHandover.packagesOf(ids, tx), await this.repo.legsOf(ids, tx)];
    return scanOutState(
      t.id,
      t.shipments.map((ts) => ({
        id: ts.shipmentId,
        shipmentNo: '',
        lastOpen: !legs.some(
          (l) =>
            l.shipmentId === ts.shipmentId &&
            l.trip.id !== t.id &&
            EDITABLE.includes(l.trip.status),
        ),
      })),
      pkgs,
    );
  }

  private async visibleTrip(caller: Caller, id: string) {
    const t = await this.repo.trip(id);
    if (t === null) throw new NotFoundError('Trip');
    caller.access.require('fulfilment.view', t.warehouseId);
    return t;
  }

  private async lockTrip(tx: Tx, caller: Caller, id: string) {
    const t = await this.repo.lockTrip(tx, id);
    if (t === null) throw new NotFoundError('Trip');
    caller.access.require('logistics.dispatch_assign', t.warehouseId);
    return t;
  }

  private scope(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require('fulfilment.view', warehouseId);
    return caller.access.scope('fulfilment.view');
  }

  private async audit(tx: Tx, caller: Caller, action: string, id: string, after: unknown) {
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      {
        action,
        targetType: 'trip',
        targetId: id,
        after: after as Record<string, unknown>,
        reason: null,
      },
    );
  }
}
