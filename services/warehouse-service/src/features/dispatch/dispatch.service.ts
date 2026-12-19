import {
  AppError,
  ErrorCode,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import { createHash, randomBytes } from 'node:crypto';

import { type Tx, isUniqueViolation } from '@farmx/database';
import type { DispatchTripChangeV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, csvCell, offsetOf, toPageResult } from '../../middleware/paging.js';
import { emitDriverChanged, emitVehicleChanged, tripSnapshot } from './dispatch.events.js';
import { routeLoad } from './dispatch.rules.js';
import type {
  CarrierRow,
  DriverRow,
  JsonInput,
  RouteRow,
  TripRow,
  VehicleRow,
} from './dispatch.repository.js';

interface Stop {
  name: string;
  lat: number | null;
  lng: number | null;
  shipmentId?: string | null;
}
const num = (d: { toString(): string } | null | undefined) =>
  d === null || d === undefined ? null : Number(d.toString());
const km = (
  a: { lat: number | null; lng: number | null },
  b: { lat: number | null; lng: number | null },
) => {
  if (a.lat === null || a.lng === null || b.lat === null || b.lng === null) return null;
  const r = (x: number) => (x * Math.PI) / 180;
  const h =
    Math.sin(r(b.lat - a.lat) / 2) ** 2 +
    Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return Math.round(6371 * 2 * Math.asin(Math.sqrt(h)) * 10) / 10;
};
/** The update fields without the optimistic-lock version. */
const omitVersion = <T extends { expectedVersion: number }>(i: T): Omit<T, 'expectedVersion'> => {
  const out: Partial<T> = { ...i };
  delete out.expectedVersion;
  return out as Omit<T, 'expectedVersion'>;
};
/** D-75 W18.02 vehicle master fields (decimals as numbers in, Decimal strings out; null clears). */
interface VehicleFleetFields {
  capacityM3?: number | null;
  coldCapacityKg?: number | null;
  coldMinC?: number | null;
  coldMaxC?: number | null;
  make?: string | null;
  model?: string | null;
  fuelType?: VehicleRow['fuelType'];
  vehicleTypeCode?: string | null;
}
const fixed = (n: number | null, digits: number) => (n === null ? null : n.toFixed(digits));
const fleetData = (i: VehicleFleetFields) => ({
  ...(i.capacityM3 === undefined ? {} : { capacityM3: fixed(i.capacityM3, 2) }),
  ...(i.coldCapacityKg === undefined ? {} : { coldCapacityKg: fixed(i.coldCapacityKg, 2) }),
  ...(i.coldMinC === undefined ? {} : { coldMinC: fixed(i.coldMinC, 1) }),
  ...(i.coldMaxC === undefined ? {} : { coldMaxC: fixed(i.coldMaxC, 1) }),
  ...(i.make === undefined ? {} : { make: i.make }),
  ...(i.model === undefined ? {} : { model: i.model }),
  ...(i.fuelType === undefined ? {} : { fuelType: i.fuelType }),
  ...(i.vehicleTypeCode === undefined ? {} : { vehicleTypeCode: i.vehicleTypeCode }),
});
const ACTIVE_TRIP: readonly TripRow['status'][] = ['PLANNED', 'LOADING', 'DEPARTED'];
/** Shipments a trip takes (D-75: + DELIVERY_FAILED with a re-delivery slot = a new leg). */
const TRIP_READY = [
  'ALLOCATED',
  'ASSIGNED',
  'PICKING',
  'PACKING',
  'QC',
  'READY_TO_DISPATCH',
  'DELIVERY_FAILED',
];
/** Shipment already on the road (split over two trucks, the other one left first). */
const LEFT = ['DISPATCHED', 'OUT_FOR_DELIVERY', 'DELIVERY_FAILED', 'DELIVERED', 'FULFILLED'];

/** D-67: the driver-app login phone in E.164 (10-digit Indian numbers get +91). */
const toE164 = (phone: string): string => {
  const p = phone.replace(/[\s-]/g, '');
  return p.startsWith('+') ? p : p.length === 10 ? `+91${p}` : `+${p}`;
};

/** 422 business-rule refusal (clients branch on `details.reason`). */
const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...extra } });

/** P2002 raw, or already mapped to a 409 by withPrismaErrors (the Prisma error is its cause). */
const isUniqueRace = (error: unknown): boolean =>
  isUniqueViolation(error) || (error instanceof Error && isUniqueViolation(error.cause));

/**
 * Dispatch (D-57b Phase 4a, own module §2a.9): route master, carriers, vehicles, drivers and
 * trips (many shipments ↔ many trips). Depart = gate-out: every shipment READY_TO_DISPATCH →
 * DISPATCHED through fulfilment (stock issued once via shipment.dispatched.v1). Pings by API
 * (≤ 1 stored per 30 s per trip), manual weighbridge with a tolerance check.
 */
export class DispatchService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'dispatchRepository'
      | 'fulfilmentFloor'
      | 'fulfilmentQueries'
      | 'fulfilmentSettings'
      | 'warehousesService'
      | 'docksService'
      | 'stockService'
      | 'mediaClient'
      | 'authClient'
      | 'config'
      | 'runInTransaction'
      | 'auditService'
      | 'assetsService'
      | 'restockService'
      | 'dispatchFlow'
      | 'fulfilmentHandover'
      | 'gateEntries'
      | 'dispatchFleet'
      | 'deliveryCostRepository'
    >,
  ) {}

  private get repo() {
    return this.deps.dispatchRepository;
  }

  /** For other features (dashboards): route id → name; trucks on the road. */
  routeNames(ids: readonly string[]): Promise<Map<string, string>> {
    return this.repo.routeNames(ids);
  }
  tripsDeparted(ids: 'ALL' | readonly string[]): Promise<number> {
    return this.repo.tripsDeparted(ids);
  }

  // ── route master ──

  async routes(caller: Caller, q: { warehouseId?: string; active?: boolean; q?: string }) {
    const rows = await this.repo.routes(this.scope(caller, q.warehouseId), q);
    return rows.map((r) => this.routeView(r));
  }

  async createRoute(
    caller: Caller,
    input: {
      warehouseId: string;
      code: string;
      name: string;
      corridorName?: string | null;
      pinCodes: string[];
      districts?: string[];
      stops?: Stop[];
      transitMinutes?: number | null;
      distanceKm?: number | null;
    },
  ) {
    await this.deps.warehousesService.requireVisible(
      caller,
      input.warehouseId,
      'logistics.fleet_manage',
    );
    return this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.createRoute(tx, {
        warehouseId: input.warehouseId,
        code: input.code.toUpperCase(),
        name: input.name,
        corridorName: input.corridorName ?? null,
        pinCodes: [...new Set(input.pinCodes)],
        districts: input.districts ?? [],
        stops: (input.stops ?? []) as unknown as JsonInput,
        transitMinutes: input.transitMinutes ?? null,
        distanceKm: input.distanceKm ?? null,
        createdBy: caller.userId,
      });
      await this.audit(tx, caller, 'dispatch.route_created', r.id, { code: r.code });
      return this.routeView(r);
    });
  }

  async updateRoute(
    caller: Caller,
    id: string,
    input: Partial<{
      name: string;
      corridorName: string | null;
      pinCodes: string[];
      districts: string[];
      stops: Stop[];
      isActive: boolean;
      transitMinutes: number | null;
      distanceKm: number | null;
    }> & { expectedVersion: number },
  ) {
    const cur = await this.repo.route(id);
    if (cur === null) throw new NotFoundError('Route');
    caller.access.require('logistics.fleet_manage', cur.warehouseId);
    if (cur.version !== input.expectedVersion)
      throw new ConflictError('The route changed', { details: { reason: 'VERSION_CONFLICT' } });
    const { stops, ...rest } = omitVersion(input);
    return this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.updateRoute(tx, id, {
        ...rest,
        ...(rest.pinCodes === undefined ? {} : { pinCodes: [...new Set(rest.pinCodes)] }),
        ...(stops === undefined ? {} : { stops: stops as unknown as JsonInput }),
        updatedBy: caller.userId,
      });
      await this.audit(tx, caller, 'dispatch.route_updated', id, input);
      return this.routeView(r);
    });
  }

  /** Route of a delivery PIN at a warehouse (fulfilment sets it on release). */
  async routeForPin(warehouseId: string, pinCode: string | null, tx?: Tx): Promise<string | null> {
    if (pinCode === null) return null;
    return (await this.repo.routeForPin(warehouseId, pinCode, tx))?.id ?? null;
  }

  // ── carriers / vehicles / drivers ──

  async carriers(q: {
    type?: string;
    status?: string;
    q?: string;
    minOnTimePct?: number;
    vehicleClass?: string;
  }) {
    const rows = await this.repo.carriers(q);
    const stats = await this.repo.carrierStats(
      rows.map((r) => r.id),
      q.vehicleClass,
    );
    return rows.flatMap((r) => {
      const s = stats.get(r.id);
      const onTimePct = s?.onTimePct ?? null;
      if (
        s?.hasClass !== true ||
        (q.minOnTimePct !== undefined && (onTimePct ?? -1) < q.minOnTimePct)
      )
        return [];
      // Future: no rate card or carrier rating is recorded yet.
      return [{ ...r, onTimePct, capacityKg: s.capacityKg, ratePerTonnePaise: null, rating: null }];
    });
  }

  async createCarrier(
    caller: Caller,
    input: {
      name: string;
      type: CarrierRow['type'];
      phone?: string | null;
      gstin?: string | null;
      coldCapable?: boolean;
      routeIds?: string[];
      slaHours?: number | null;
    },
  ) {
    this.requireAnywhere(caller, 'logistics.fleet_manage');
    return this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.createCarrier(tx, {
        ...input,
        phone: input.phone ?? null,
        gstin: input.gstin ?? null,
        createdBy: caller.userId,
      });
      await this.audit(tx, caller, 'dispatch.carrier_created', c.id, { name: c.name });
      return c;
    });
  }

  async updateCarrier(
    caller: Caller,
    id: string,
    input: Partial<{
      name: string;
      phone: string | null;
      gstin: string | null;
      status: CarrierRow['status'];
      coldCapable: boolean;
      routeIds: string[];
      slaHours: number | null;
    }> & { expectedVersion: number },
  ) {
    this.requireAnywhere(caller, 'logistics.fleet_manage');
    const cur = await this.repo.carrier(id);
    if (cur === null) throw new NotFoundError('Carrier');
    if (cur.version !== input.expectedVersion)
      throw new ConflictError('The carrier changed', { details: { reason: 'VERSION_CONFLICT' } });
    const data = omitVersion(input);
    return this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.updateCarrier(tx, id, data);
      await this.audit(tx, caller, 'dispatch.carrier_updated', id, data);
      return c;
    });
  }

  async vehicles(
    caller: Caller,
    q: {
      warehouseId?: string;
      status?: string;
      carrierId?: string;
      q?: string;
      available?: boolean;
      vehicleClass?: string;
    },
  ) {
    const rows = await this.repo.vehicles(this.scope(caller, q.warehouseId), q);
    const ids = rows.map((v) => v.id);
    const [busy, state] = await Promise.all([
      this.repo.openTripNos('vehicle', ids),
      this.repo.serviceState(ids),
    ]);
    return rows
      .filter((v) => q.available !== true || (!busy.has(v.id) && v.status === 'ACTIVE'))
      .map((v) => {
        const st = state.get(v.id);
        return {
          ...this.vehicleView(v),
          busy: busy.has(v.id),
          currentTripNo: busy.get(v.id) ?? null,
          /** D-75 W18.02: ON_TRIP · IN_SERVICE · AVAILABLE · INACTIVE. */
          availability:
            v.status === 'INACTIVE'
              ? 'INACTIVE'
              : st?.inService != null || v.status === 'MAINTENANCE'
                ? 'IN_SERVICE'
                : busy.has(v.id)
                  ? 'ON_TRIP'
                  : 'AVAILABLE',
          nextServiceDue: st?.nextDue == null ? null : st.nextDue.toISOString().slice(0, 10),
          /** Future: vehicle papers are held by logistics-service, not mirrored here. */
          documents: { rc: null, insurance: null, fitness: null },
        };
      });
  }

  async createVehicle(
    caller: Caller,
    input: {
      regNo: string;
      carrierId?: string | null;
      warehouseId?: string | null;
      vehicleClass: VehicleRow['vehicleClass'];
      capacityKg: number;
      refrigerated?: boolean;
      sensorsEnabled?: boolean;
    } & VehicleFleetFields,
  ) {
    if (input.warehouseId != null)
      caller.access.require('logistics.fleet_manage', input.warehouseId);
    else this.requireAnywhere(caller, 'logistics.fleet_manage');
    await this.assertVehicleType(input.vehicleTypeCode);
    const regNo = input.regNo.replace(/\s+/g, '').toUpperCase();
    if (input.coldMinC != null && input.coldMaxC != null && input.coldMinC > input.coldMaxC)
      throw new ValidationError([{ path: 'body.coldMinC', message: 'is above coldMaxC' }]);
    return this.deps.runInTransaction(async (tx) => {
      if ((await this.repo.vehicleByReg(regNo, tx)) !== null)
        throw new ConflictError(`Vehicle ${regNo} already exists`, {
          details: { reason: 'DUPLICATE_REG_NO' },
        });
      const v = await this.repo.createVehicle(tx, {
        regNo,
        carrierId: input.carrierId ?? null,
        warehouseId: input.warehouseId ?? null,
        vehicleClass: input.vehicleClass,
        capacityKg: input.capacityKg.toFixed(2),
        refrigerated: input.refrigerated ?? false,
        sensorsEnabled: input.sensorsEnabled ?? false,
        ...fleetData(input),
        createdBy: caller.userId,
      });
      await this.audit(tx, caller, 'dispatch.vehicle_created', v.id, { regNo });
      await emitVehicleChanged(tx, v, caller.requestId);
      return this.vehicleView(v);
    });
  }

  async updateVehicle(
    caller: Caller,
    id: string,
    input: Partial<{
      carrierId: string | null;
      warehouseId: string | null;
      vehicleClass: VehicleRow['vehicleClass'];
      capacityKg: number;
      refrigerated: boolean;
      sensorsEnabled: boolean;
      status: VehicleRow['status'];
    }> &
      VehicleFleetFields & { expectedVersion: number },
  ) {
    const cur = await this.repo.vehicle(id);
    if (cur === null) throw new NotFoundError('Vehicle');
    if (cur.warehouseId !== null) caller.access.require('logistics.fleet_manage', cur.warehouseId);
    else this.requireAnywhere(caller, 'logistics.fleet_manage');
    if (cur.version !== input.expectedVersion)
      throw new ConflictError('The vehicle changed', { details: { reason: 'VERSION_CONFLICT' } });
    await this.assertVehicleType(input.vehicleTypeCode);
    const { capacityKg, capacityM3, coldCapacityKg, coldMinC, coldMaxC, ...rest } =
      omitVersion(input);
    const minC = coldMinC === undefined ? num(cur.coldMinC) : coldMinC;
    const maxC = coldMaxC === undefined ? num(cur.coldMaxC) : coldMaxC;
    if (minC !== null && maxC !== null && minC > maxC)
      throw new ValidationError([{ path: 'body.coldMinC', message: 'is above coldMaxC' }]);
    if (rest.warehouseId !== undefined && rest.warehouseId !== cur.warehouseId) {
      if (rest.warehouseId !== null)
        caller.access.require('logistics.fleet_manage', rest.warehouseId);
      else this.requireAnywhere(caller, 'logistics.fleet_manage');
      // D-67: a vehicle on an active trip does not change its home warehouse.
      const busy = await this.deps.runInTransaction((tx) =>
        this.repo.activeTripOf(tx, 'vehicle', id),
      );
      if (busy !== null)
        throw new ConflictError(`The vehicle is on trip ${busy.tripNo}`, {
          details: { reason: 'VEHICLE_BUSY', tripNo: busy.tripNo },
        });
    }
    return this.deps.runInTransaction(async (tx) => {
      const v = await this.repo.updateVehicle(tx, id, {
        ...rest,
        ...(capacityKg === undefined ? {} : { capacityKg: capacityKg.toFixed(2) }),
        ...fleetData({ capacityM3, coldCapacityKg, coldMinC, coldMaxC }),
      });
      await this.audit(tx, caller, 'dispatch.vehicle_updated', id, input);
      await emitVehicleChanged(tx, v, caller.requestId);
      return this.vehicleView(v);
    });
  }

  /** D-80 P8: a vehicle type must exist in the published delivery rates. */
  private async assertVehicleType(code: string | null | undefined): Promise<void> {
    if (code == null) return;
    const rates = await this.deps.deliveryCostRepository.latestRates();
    if (rates?.vehicleTypes.some((t) => t.code === code) !== true)
      throw new ValidationError([
        { path: 'body.vehicleTypeCode', message: 'is not a vehicle type of the published rates' },
      ]);
  }

  async drivers(
    caller: Caller,
    q: {
      warehouseId?: string;
      status?: string;
      carrierId?: string;
      q?: string;
      vehicleClass?: string;
    },
  ) {
    const rows = await this.repo.drivers(this.scope(caller, q.warehouseId), q);
    const [busy, vehicles] = await Promise.all([
      this.repo.openTripNos(
        'driver',
        rows.map((d) => d.id),
      ),
      this.repo.vehiclesByIds(
        rows.flatMap((d) => (d.defaultVehicleId === null ? [] : [d.defaultVehicleId])),
      ),
    ]);
    const ofClass = (id: string | null) =>
      q.vehicleClass === undefined ||
      vehicles.find((v) => v.id === id)?.vehicleClass === q.vehicleClass;
    return rows
      .filter((d) => ofClass(d.defaultVehicleId))
      .map((d) => ({
        ...this.driverView(d),
        /** Future: licence validity and ID proof live in logistics-service KYC. */
        licenceValidUntil: null,
        idProofMasked: null,
        busy: busy.has(d.id),
        currentTripNo: busy.get(d.id) ?? null,
        /** D-75 W18.03: ON_TRIP · AVAILABLE · OFF (not ACTIVE). */
        availability: d.status !== 'ACTIVE' ? 'OFF' : busy.has(d.id) ? 'ON_TRIP' : 'AVAILABLE',
        defaultVehicleRegNo: vehicles.find((v) => v.id === d.defaultVehicleId)?.regNo ?? null,
        /** Future: no driver score source yet (W18.03 performance). */
        performanceScore: null,
      }));
  }

  async createDriver(
    caller: Caller,
    input: {
      name: string;
      phone: string;
      userId?: string | null;
      licenceNo?: string | null;
      kycStatus?: DriverRow['kycStatus'];
      carrierId?: string | null;
      warehouseId?: string | null;
      driverType?: DriverRow['driverType'];
      defaultVehicleId?: string | null;
      /** D-67: also create the driver-app login (phone OTP) for this phone. */
      appAccess?: boolean;
    },
  ) {
    if (input.warehouseId != null)
      caller.access.require('logistics.fleet_manage', input.warehouseId);
    else this.requireAnywhere(caller, 'logistics.fleet_manage');
    if (input.defaultVehicleId != null)
      await this.requireHomeVehicle(input.defaultVehicleId, input.warehouseId ?? null);
    // The app account is created first (HTTP outside the transaction); a retry links the same one.
    const appUserId =
      input.appAccess === true
        ? await this.appAccount(caller, input.name, input.phone, input.warehouseId ?? null)
        : null;
    return this.appLoginOnce(() =>
      this.deps.runInTransaction(async (tx) => {
        const d = await this.repo.createDriver(tx, {
          name: input.name,
          phone: input.phone,
          userId: input.userId ?? null,
          appUserId,
          licenceNo: input.licenceNo ?? null,
          kycStatus: input.kycStatus ?? 'PENDING',
          carrierId: input.carrierId ?? null,
          warehouseId: input.warehouseId ?? null,
          driverType: input.driverType ?? 'EMPLOYEE',
          defaultVehicleId: input.defaultVehicleId ?? null,
          createdBy: caller.userId,
        });
        await this.audit(tx, caller, 'dispatch.driver_created', d.id, {
          name: d.name,
          driverType: d.driverType,
          appAccess: appUserId !== null,
        });
        await emitDriverChanged(tx, d, caller.requestId);
        return this.driverView(d);
      }),
    );
  }

  /**
   * D-67 "Give app access": creates (or links) the driver's LOGISTICS_PARTNER login for an
   * existing driver. A phone that belongs to another FarmX account → 409 PHONE_IN_USE.
   */
  async grantAppAccess(caller: Caller, id: string) {
    const cur = await this.repo.driver(id);
    if (cur === null) throw new NotFoundError('Driver');
    if (cur.warehouseId !== null) caller.access.require('logistics.fleet_manage', cur.warehouseId);
    else this.requireAnywhere(caller, 'logistics.fleet_manage');
    if (cur.appUserId !== null) return this.driverView(cur);
    const appUserId = await this.appAccount(caller, cur.name, cur.phone, cur.warehouseId);
    return this.appLoginOnce(() =>
      this.deps.runInTransaction(async (tx) => {
        const d = await this.repo.updateDriver(tx, id, { appUserId });
        await this.audit(tx, caller, 'dispatch.driver_app_access_granted', id, { appUserId });
        await emitDriverChanged(tx, d, caller.requestId);
        return this.driverView(d);
      }),
    );
  }

  /** One driver per app login: a phone already linked to another driver → 409. */
  private async appLoginOnce<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (isUniqueRace(error))
        throw new ConflictError(
          'This phone already signs in to the driver app for another driver',
          {
            details: { reason: 'APP_ACCOUNT_IN_USE' },
          },
        );
      throw error;
    }
  }

  private async appAccount(
    caller: Caller,
    name: string,
    phone: string,
    warehouseId: string | null,
  ): Promise<string> {
    const res = await this.deps.authClient.upsertLogisticsPartner({
      phone: toE164(phone),
      fullName: name,
      warehouseId,
      actorUserId: caller.userId,
      requestId: caller.requestId,
    });
    return res.userId;
  }

  /** A default vehicle must be at the driver's home warehouse or in the pool. */
  private async requireHomeVehicle(vehicleId: string, warehouseId: string | null) {
    const v = await this.repo.vehicle(vehicleId);
    if (v === null) throw new NotFoundError('Vehicle');
    if (v.warehouseId !== null && v.warehouseId !== warehouseId)
      throw refuse('VEHICLE_OTHER_WAREHOUSE', 'The vehicle belongs to another warehouse');
  }

  async updateDriver(
    caller: Caller,
    id: string,
    input: Partial<{
      name: string;
      phone: string;
      userId: string | null;
      licenceNo: string | null;
      kycStatus: DriverRow['kycStatus'];
      carrierId: string | null;
      warehouseId: string | null;
      status: DriverRow['status'];
      driverType: DriverRow['driverType'];
      defaultVehicleId: string | null;
    }> & { expectedVersion: number; reason?: string },
  ) {
    const cur = await this.repo.driver(id);
    if (cur === null) throw new NotFoundError('Driver');
    if (cur.warehouseId !== null) caller.access.require('logistics.fleet_manage', cur.warehouseId);
    else this.requireAnywhere(caller, 'logistics.fleet_manage');
    if (cur.version !== input.expectedVersion)
      throw new ConflictError('The driver changed', { details: { reason: 'VERSION_CONFLICT' } });
    const { reason, ...rest } = input;
    const data = omitVersion(rest);
    const moving = data.warehouseId !== undefined && data.warehouseId !== cur.warehouseId;
    const stopping =
      data.status !== undefined && data.status !== 'ACTIVE' && cur.status === 'ACTIVE';
    // D-67: a driver with the app logs in with this phone; changing it here would lock them out.
    if (cur.appUserId !== null && data.phone !== undefined && data.phone !== cur.phone)
      throw new ConflictError('The driver app logs in with this phone; it cannot be changed here', {
        details: { reason: 'PHONE_LOCKED' },
      });
    if (moving) {
      if (data.warehouseId != null)
        caller.access.require('logistics.fleet_manage', data.warehouseId);
      else this.requireAnywhere(caller, 'logistics.fleet_manage');
    }
    const target = data.warehouseId === undefined ? cur.warehouseId : data.warehouseId;
    if (data.defaultVehicleId != null) await this.requireHomeVehicle(data.defaultVehicleId, target);
    if (moving || stopping) {
      // A driver on an active trip neither moves nor stops (reassign or finish the trip first).
      const busy = await this.deps.runInTransaction((tx) =>
        this.repo.activeTripOf(tx, 'driver', id),
      );
      if (busy !== null)
        throw new ConflictError(`The driver is on trip ${busy.tripNo}`, {
          details: { reason: 'DRIVER_BUSY', tripNo: busy.tripNo },
        });
    }
    // D-67: stopping or re-activating a driver suspends / re-activates the app login first
    // (idempotent, so a failed DB write below is fixed by retrying the same request).
    const starting = data.status === 'ACTIVE' && cur.status !== 'ACTIVE';
    if (cur.appUserId !== null && (stopping || starting))
      await this.deps.authClient.setLogisticsPartnerStatus(cur.appUserId, {
        status: stopping ? 'SUSPENDED' : 'ACTIVE',
        reason: reason ?? (stopping ? `driver set ${String(data.status)}` : 'driver re-activated'),
        warehouseId: target,
        actorUserId: caller.userId,
        requestId: caller.requestId,
      });
    return this.deps.runInTransaction(async (tx) => {
      const d = await this.repo.updateDriver(tx, id, data);
      await this.audit(tx, caller, 'dispatch.driver_updated', id, data, reason ?? null);
      await emitDriverChanged(tx, d, caller.requestId);
      return this.driverView(d);
    });
  }

  // ── trips ──

  async createTrip(
    caller: Caller,
    input: {
      warehouseId: string;
      shipmentIds: string[];
      type?: TripRow['type'];
      vehicleId?: string | null;
      driverId?: string | null;
      carrierId?: string | null;
      routeId?: string | null;
      dockDoorId?: string | null;
      dockBookingId?: string | null;
      routeStops?: Stop[];
      plannedDepartAt?: string | null;
      etaAt?: string | null;
      windowStart?: string | null;
      windowEnd?: string | null;
      note?: string | null;
    },
  ) {
    await this.deps.warehousesService.requireVisible(
      caller,
      input.warehouseId,
      'logistics.dispatch_assign',
    );
    if (
      input.windowStart != null &&
      input.windowEnd != null &&
      new Date(input.windowEnd) <= new Date(input.windowStart)
    )
      throw new ValidationError([{ path: 'body.windowEnd', message: 'must be after windowStart' }]);
    const facts = await this.deps.fulfilmentQueries.shipmentFacts(input.shipmentIds);
    this.checkShipments(input.warehouseId, input.shipmentIds, facts, TRIP_READY);
    const cold = facts.some((f) => f.coldRequired);
    const id = await this.busyOnRace(input.driverId ?? null, input.vehicleId ?? null, () =>
      this.deps.runInTransaction(async (tx) => {
        await this.assertFree(tx, input.vehicleId ?? null, input.driverId ?? null);
        await this.assertAssignable(tx, input.warehouseId, {
          driverId: input.driverId ?? null,
          vehicleId: input.vehicleId ?? null,
          newDriver: true,
          newVehicle: true,
          cold,
        });
        const vehicle =
          input.vehicleId == null ? null : await this.repo.vehicle(input.vehicleId, tx);
        if (input.vehicleId != null && vehicle === null) throw new NotFoundError('Vehicle');
        const totalKg = facts.reduce((n, f) => n + f.weightKg, 0);
        if (vehicle !== null && totalKg > Number(vehicle.capacityKg.toString()))
          throw new ValidationError([
            {
              path: 'body.shipmentIds',
              message: `${String(totalKg)} kg is over the vehicle capacity ${vehicle.capacityKg.toString()} kg`,
            },
          ]);
        const routeId = input.routeId ?? facts.find((f) => f.routeId !== null)?.routeId ?? null;
        const named = routeId === null ? null : await this.repo.route(routeId, tx);
        const namedStops = (named?.stops ?? []) as unknown as Stop[];
        // Named route path first (W3.08); else one stop per drop.
        const stops: Stop[] =
          input.routeStops ??
          (namedStops.length > 0 ? namedStops : null) ??
          facts.map((f) => ({
            name: f.destination.formatted ?? f.destination.district ?? f.shipmentNo,
            lat: f.destination.lat,
            lng: f.destination.lng,
            shipmentId: f.id,
          }));
        const legs = await this.legsFor(tx, facts);
        const t = await this.repo.createTrip(
          tx,
          {
            tripNo: await this.deps.stockService.nextDocNo(tx, 'TRP'),
            warehouseId: input.warehouseId,
            type: input.type ?? (facts.some((f) => f.isBulk) ? 'BULK' : 'STANDARD'),
            // D-75 cut-over: checklist + scan-out gates at depart.
            flowVersion: 1,
            windowStart: input.windowStart == null ? null : new Date(input.windowStart),
            windowEnd: input.windowEnd == null ? null : new Date(input.windowEnd),
            vehicleId: input.vehicleId ?? null,
            driverId: input.driverId ?? null,
            carrierId: input.carrierId ?? vehicle?.carrierId ?? null,
            routeId,
            dockDoorId: input.dockDoorId ?? null,
            dockBookingId: input.dockBookingId ?? null,
            routeStops: stops as unknown as JsonInput,
            plannedDepartAt: input.plannedDepartAt == null ? null : new Date(input.plannedDepartAt),
            etaAt: input.etaAt == null ? null : new Date(input.etaAt),
            note: input.note ?? null,
            createdBy: caller.userId,
          },
          facts.map((f, i) => ({
            shipmentId: f.id,
            seq: i + 1,
            plannedKg: f.weightKg.toFixed(2),
            leg: legs.get(f.id) ?? 1,
          })),
        );
        await this.audit(tx, caller, 'dispatch.trip_created', t.id, {
          tripNo: t.tripNo,
          shipments: input.shipmentIds,
        });
        await this.emitTrip(tx, t.id, ['CREATED'], caller);
        return t.id;
      }),
    );
    return this.trip(caller, id);
  }

  /**
   * D-67 Phase 7: a TRANSFER trip (mother warehouse → depots) carrying dispatched restock
   * transfers of this warehouse. One node drop per destination; the destination supervisor
   * confirms each drop before the transfer can be received (app drivers). Cold = a box has a logger.
   */
  async createTransferTrip(
    caller: Caller,
    input: {
      warehouseId: string;
      transferIds: string[];
      vehicleId?: string | null;
      driverId?: string | null;
      carrierId?: string | null;
      dockDoorId?: string | null;
      plannedDepartAt?: string | null;
      etaAt?: string | null;
      note?: string | null;
    },
  ) {
    await this.deps.warehousesService.requireVisible(
      caller,
      input.warehouseId,
      'logistics.dispatch_assign',
    );
    const id = await this.busyOnRace(input.driverId ?? null, input.vehicleId ?? null, () =>
      this.deps.runInTransaction(async (tx) => {
        await this.assertFree(tx, input.vehicleId ?? null, input.driverId ?? null);
        const vehicle =
          input.vehicleId == null ? null : await this.repo.vehicle(input.vehicleId, tx);
        if (input.vehicleId != null && vehicle === null) throw new NotFoundError('Vehicle');
        const driver = input.driverId == null ? null : await this.repo.driver(input.driverId, tx);
        const t = await this.repo.createTrip(
          tx,
          {
            tripNo: await this.deps.stockService.nextDocNo(tx, 'TRP'),
            warehouseId: input.warehouseId,
            type: 'TRANSFER',
            vehicleId: input.vehicleId ?? null,
            driverId: input.driverId ?? null,
            carrierId: input.carrierId ?? vehicle?.carrierId ?? null,
            dockDoorId: input.dockDoorId ?? null,
            plannedDepartAt: input.plannedDepartAt == null ? null : new Date(input.plannedDepartAt),
            etaAt: input.etaAt == null ? null : new Date(input.etaAt),
            note: input.note ?? null,
            createdBy: caller.userId,
          },
          [],
        );
        const transfers = await this.deps.restockService.attachToTrip(
          tx,
          input.transferIds,
          { id: t.id, warehouseId: input.warehouseId },
          driver?.appUserId != null,
        );
        await this.repo.addTripTransfers(tx, t.id, input.transferIds);
        await this.assertAssignable(tx, input.warehouseId, {
          driverId: input.driverId ?? null,
          vehicleId: input.vehicleId ?? null,
          newDriver: true,
          newVehicle: true,
          cold: transfers.some((x) => x.packages.some((p) => p.loggerSerial !== null)),
        });
        const dests = await this.deps.warehousesService.findMany([
          ...new Set(transfers.map((x) => x.destWarehouseId)),
        ]);
        await this.repo.updateTrip(tx, t.id, {
          routeStops: dests.map((w) => ({
            name: w.name,
            lat: w.latitude === null ? null : Number(w.latitude),
            lng: w.longitude === null ? null : Number(w.longitude),
            warehouseId: w.id,
          })),
        });
        await this.audit(tx, caller, 'dispatch.trip_created', t.id, {
          tripNo: t.tripNo,
          type: 'TRANSFER',
          transfers: transfers.map((x) => x.trNo),
        });
        await this.emitTrip(tx, t.id, ['CREATED'], caller);
        return t.id;
      }),
    );
    return this.trip(caller, id);
  }

  async trips(
    caller: Caller,
    q: { warehouseId?: string; status?: string; type?: string; vehicleId?: string; q?: string },
    p: Paging,
  ) {
    const scope = this.scope(caller, q.warehouseId);
    const offset = offsetOf(p);
    const [rows, total] = await Promise.all([
      this.repo.trips(scope, {
        ...q,
        ...(p.cursor === undefined ? {} : { cursor: p.cursor }),
        limit: p.limit,
        offset,
      }),
      offset === null ? Promise.resolve(undefined) : this.repo.countTrips(scope, q),
    ]);
    const page = toPageResult(
      rows,
      { limit: p.limit, ...(p.page === undefined ? {} : { page: p.page }) },
      (t) => [t.id],
      total,
    );
    const views = await this.tripViews(page.items);
    return {
      ...page,
      nextCursor: offset === null && rows.length > p.limit ? (page.items.at(-1)?.id ?? null) : null,
      items: views,
    };
  }

  async trip(caller: Caller, id: string) {
    const t = await this.visibleTrip(caller, id);
    // One facts read shared with the step evaluation.
    const facts = this.deps.fulfilmentQueries.shipmentFacts(t.shipments.map((s) => s.shipmentId));
    const [[view], shipments, flow, vehicle, rates] = await Promise.all([
      this.tripViews([t]),
      facts,
      this.deps.dispatchFlow.steps(t, facts),
      t.vehicleId === null ? null : this.repo.vehicle(t.vehicleId),
      this.deps.deliveryCostRepository.latestRates(),
    ]);
    return {
      ...view,
      ...flow,
      /** D-80 P8: too few drops to cover the vehicle's day cost → hold, merge routes or use a courier. */
      routeLoad: routeLoad(
        rates,
        vehicle?.vehicleTypeCode ?? null,
        new Set(shipments.map((s) => s.orderId)).size,
      ),
      routeStops: t.routeStops,
      note: t.note,
      shipments: t.shipments.map((ts) => ({
        ...ts,
        plannedKg: num(ts.plannedKg),
        loadedKg: num(ts.loadedKg),
        shipment: shipments.find((s) => s.id === ts.shipmentId) ?? null,
      })),
    };
  }

  async addShipments(caller: Caller, id: string, shipmentIds: string[]) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id);
      if (t.status !== 'PLANNED' && t.status !== 'LOADING')
        throw new ConflictError('The trip has left', { details: { reason: 'TRIP_LOCKED' } });
      const facts = await this.deps.fulfilmentQueries.shipmentFacts(shipmentIds);
      this.checkShipments(t.warehouseId, shipmentIds, facts, TRIP_READY);
      const legs = await this.legsFor(tx, facts);
      if (facts.some((f) => f.coldRequired))
        await this.assertAssignable(tx, t.warehouseId, {
          driverId: t.driverId,
          vehicleId: t.vehicleId,
          newDriver: false,
          newVehicle: false,
          cold: true,
        });
      await this.repo.addTripShipments(
        tx,
        id,
        facts.map((f, i) => ({
          shipmentId: f.id,
          seq: t.shipments.length + i + 1,
          plannedKg: f.weightKg.toFixed(2),
          leg: legs.get(f.id) ?? 1,
        })),
      );
      await this.audit(tx, caller, 'dispatch.trip_shipments_added', id, { shipmentIds });
      await this.emitTrip(tx, id, ['SHIPMENTS'], caller);
    });
    return this.trip(caller, id);
  }

  async removeShipment(caller: Caller, id: string, shipmentId: string) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id);
      if (t.status !== 'PLANNED' && t.status !== 'LOADING')
        throw new ConflictError('The trip has left', { details: { reason: 'TRIP_LOCKED' } });
      if (!t.shipments.some((s) => s.shipmentId === shipmentId))
        throw new NotFoundError('Trip shipment');
      await this.repo.removeTripShipment(tx, id, shipmentId);
      await this.deps.fulfilmentHandover.resetLoadsInTx(tx, { shipmentId, loadedTripId: id });
      await this.audit(tx, caller, 'dispatch.trip_shipment_removed', id, { shipmentId });
      await this.emitTrip(tx, id, ['SHIPMENTS'], caller);
    });
    return this.trip(caller, id);
  }

  /** Gate-in / loading progress (W3.19 Loading). */
  async loading(
    caller: Caller,
    id: string,
    input: {
      gateIn?: boolean;
      loadedPct?: number;
      shipments?: { shipmentId: string; loadedKg: number }[];
    },
  ) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id);
      if (t.status !== 'PLANNED' && t.status !== 'LOADING')
        throw new ConflictError('The trip has left', { details: { reason: 'TRIP_LOCKED' } });
      for (const s of input.shipments ?? []) {
        if (!t.shipments.some((x) => x.shipmentId === s.shipmentId))
          throw new ValidationError([
            { path: 'body.shipments', message: 'shipment is not on this trip' },
          ]);
        await this.repo.setLoadedKg(tx, id, s.shipmentId, s.loadedKg.toFixed(2));
      }
      await this.repo.updateTrip(tx, id, {
        status: 'LOADING',
        ...(t.loadingStartedAt === null ? { loadingStartedAt: new Date() } : {}),
        ...(input.gateIn === true && t.gateInAt === null ? { gateInAt: new Date() } : {}),
        ...(input.loadedPct === undefined ? {} : { loadedPct: input.loadedPct }),
      });
      if (t.status === 'PLANNED') await this.emitTrip(tx, id, ['STATUS'], caller);
    });
    return this.trip(caller, id);
  }

  /** Manual weighbridge: gross − tare = net, verified within tolerance of the planned payload. */
  async weighbridge(
    caller: Caller,
    id: string,
    input: { grossKg: number; tareKg: number; slipNo?: string | null; receipt?: string | null },
  ) {
    if (input.tareKg >= input.grossKg)
      throw new ValidationError([
        { path: 'body.tareKg', message: 'must be below the gross weight' },
      ]);
    const slip =
      input.receipt == null
        ? null
        : this.deps.mediaClient.verify(input.receipt, caller.userId, 'body.receipt', 'wms_document')
            .key;
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id);
      if (t.status === 'CANCELLED' || t.status === 'COMPLETED')
        throw new ConflictError('The trip is closed', { details: { reason: 'TRIP_LOCKED' } });
      const net = input.grossKg - input.tareKg;
      const planned = t.shipments.reduce(
        (n, s) => n + (num(s.loadedKg) ?? num(s.plannedKg) ?? 0),
        0,
      );
      const tol = await this.deps.fulfilmentSettings.get(
        'fulfilment.weighTolerancePct',
        t.warehouseId,
      );
      await this.repo.updateTrip(tx, id, {
        grossKg: input.grossKg.toFixed(2),
        tareKg: input.tareKg.toFixed(2),
        netKg: net.toFixed(2),
        weighSlipNo: input.slipNo ?? null,
        ...(slip === null ? {} : { weighSlipMediaKey: slip }),
        weighedAt: new Date(),
        weightVerified: planned === 0 ? null : Math.abs(net - planned) <= (planned * tol) / 100,
      });
      await this.audit(tx, caller, 'dispatch.weighbridge', id, {
        grossKg: input.grossKg,
        tareKg: input.tareKg,
        netKg: net,
        plannedKg: planned,
      });
    });
    return this.weighbridgeView(caller, id);
  }

  async weighbridgeView(caller: Caller, id: string) {
    const t = await this.visibleTrip(caller, id);
    const planned = t.shipments.reduce((n, s) => n + (num(s.loadedKg) ?? num(s.plannedKg) ?? 0), 0);
    const [urls, gateEntry] = await Promise.all([
      t.weighSlipMediaKey === null
        ? Promise.resolve({} as Record<string, string>)
        : this.deps.mediaClient.signRead([t.weighSlipMediaKey]),
      this.deps.dispatchFlow.gateOf(t.id),
    ]);
    return {
      tripId: t.id,
      tripNo: t.tripNo,
      grossKg: num(t.grossKg),
      tareKg: num(t.tareKg),
      netKg: num(t.netKg),
      plannedKg: planned,
      weightVerified: t.weightVerified,
      label:
        t.netKg === null
          ? null
          : `Net: ${(Number(t.netKg.toString()) / 1000).toFixed(2)} T${t.weightVerified === true ? ' Verified' : t.weightVerified === false ? ' Mismatch' : ''}`,
      slipNo: t.weighSlipNo,
      slipUrl: t.weighSlipMediaKey === null ? null : (urls[t.weighSlipMediaKey] ?? null),
      weighedAt: t.weighedAt,
      /** D-75 W11.12: the linked gate entry (purpose DISPATCH_TRIP) and its weighments. */
      gateEntry,
      modules: { liveWeighbridge: false },
    };
  }

  async recentWeighings(caller: Caller, warehouseId: string | undefined, limit: number) {
    const rows = await this.repo.recentWeighings(
      this.scope(caller, warehouseId),
      warehouseId,
      limit,
    );
    return rows.map((t) => ({
      tripId: t.id,
      tripNo: t.tripNo,
      netKg: num(t.netKg),
      grossKg: num(t.grossKg),
      tareKg: num(t.tareKg),
      weightVerified: t.weightVerified,
      weighedAt: t.weighedAt,
    }));
  }

  /**
   * Gate-out: every shipment must be READY_TO_DISPATCH (not on hold) → DISPATCHED.
   * D-61 saga: (1) access + state checked, then each shipment's GST invoice is issued (or
   * replayed) at order-service OUTSIDE the transaction; (2) the transaction dispatches and
   * re-checks every shipment's lines hash under its row lock. A failure before (2) leaves the
   * trip as it was; departing again replays the same invoices (idempotent).
   */
  async depart(caller: Caller, id: string, input: { etaAt?: string | null; note?: string | null }) {
    const pre = await this.repo.trip(id);
    if (pre === null) throw new NotFoundError('Trip');
    caller.access.require('logistics.dispatch_assign', pre.warehouseId);
    if (pre.status !== 'PLANNED' && pre.status !== 'LOADING')
      throw new ConflictError(`The trip is ${pre.status}`, { details: { reason: 'TRIP_LOCKED' } });
    if (pre.vehicleId === null || pre.driverId === null)
      throw new ConflictError('Assign a vehicle and a driver before departure', {
        details: { reason: 'VEHICLE_OR_DRIVER_MISSING' },
      });
    const transferTrip = pre.type === 'TRANSFER';
    // D-75 (flowVersion 1): every blocking checklist item still holds.
    await this.deps.dispatchFlow.preDepart(pre);
    const invoices = await this.deps.fulfilmentFloor.prepareInvoices(
      pre.shipments.map((s) => s.shipmentId),
      caller.userId,
    );
    const transferBoxes = transferTrip ? await this.deps.restockService.forTrip(pre.id) : [];
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id);
      if (t.status !== 'PLANNED' && t.status !== 'LOADING')
        throw new ConflictError(`The trip is ${t.status}`, { details: { reason: 'TRIP_LOCKED' } });
      if (t.vehicleId === null || t.driverId === null)
        throw new ConflictError('Assign a vehicle and a driver before departure', {
          details: { reason: 'VEHICLE_OR_DRIVER_MISSING' },
        });
      if (t.shipments.length === 0 && t.transfers.length === 0)
        throw new ConflictError('The trip has no shipments', { details: { reason: 'EMPTY_TRIP' } });
      // D-67: documents can expire between planning and the gate (app drivers only).
      const facts = await this.deps.fulfilmentQueries.shipmentFacts(
        t.shipments.map((s) => s.shipmentId),
      );
      await this.assertAssignable(tx, t.warehouseId, {
        driverId: t.driverId,
        vehicleId: t.vehicleId,
        newDriver: true,
        newVehicle: true,
        cold:
          facts.some((f) => f.coldRequired) ||
          transferBoxes.some((x) => x.packages.some((p) => p.loggerSerial !== null)),
      });
      // D-67: an app driver leaves only with the pickup custody confirmed for THIS assignment.
      const driver = await this.repo.driver(t.driverId, tx);
      if (driver?.appUserId != null && t.custodyStatus !== 'ACCEPTED')
        throw new ConflictError('The pickup custody is not confirmed yet', {
          details: { reason: 'CUSTODY_NOT_ACCEPTED' },
        });
      // D-75 (flowVersion 1): checklist confirmed for this assignment + scan-out (no-app drivers).
      await this.deps.dispatchFlow.departGatesInTx(tx, t, driver?.appUserId != null);
      const actor = {
        type: 'STAFF' as const,
        id: caller.userId,
        requestId: caller.requestId,
        access: caller.access,
      };
      const dispatched = [];
      for (const s of t.shipments) {
        const status = facts.find((f) => f.id === s.shipmentId)?.status;
        // D-75: a re-delivery leg (stock issued on leg 1) or the other half of a shipment split
        // over two trucks that already left: nothing to dispatch again.
        if (t.flowVersion >= 1 && (s.leg > 1 || (status !== undefined && LEFT.includes(status))))
          continue;
        dispatched.push({
          ...(await this.deps.fulfilmentFloor.dispatchInTx(
            tx,
            s.shipmentId,
            actor,
            `Trip ${t.tripNo}`,
            invoices.get(s.shipmentId),
          )),
          invoiceNo: invoices.get(s.shipmentId)?.invoice?.docNo ?? null,
        });
      }
      await this.repo.updateTrip(tx, id, {
        status: 'DEPARTED',
        departedAt: new Date(),
        loadedPct: 100,
        ...(input.etaAt == null ? {} : { etaAt: new Date(input.etaAt) }),
      });
      if (transferTrip) await this.deps.restockService.markDeparted(tx, id);
      await this.audit(tx, caller, 'dispatch.trip_departed', id, {
        tripNo: t.tripNo,
        shipments: dispatched,
      });
      await this.emitTrip(tx, id, ['STATUS'], caller);
    });
    return {
      ...(await this.trip(caller, id)),
      invoices: [...invoices.values()].map((g) => ({
        shipmentId: g.shipmentId,
        shipmentNo: g.shipmentNo,
        invoiceNo: g.invoice?.docNo ?? null,
        docType: g.invoice?.docType ?? null,
        grandTotal: g.invoice?.grandTotal ?? null,
        replacedInvoiceNo: g.invoice?.voidedDocNo ?? null,
        ewayBillRequired: g.ewayBillRequired,
      })),
    };
  }

  /**
   * W18.09 close: loaded ≠ delivered + returned (boxes or shipments) needs `closureNote` (422
   * CLOSURE_NOTE_REQUIRED with the counts). The driver app's "Back at depot" completes without it.
   */
  async complete(caller: Caller, id: string, input: { closureNote?: string | null } = {}) {
    const note = input.closureNote ?? null;
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id);
      if (t.status !== 'DEPARTED')
        throw new ConflictError('Only a departed trip can be completed', {
          details: { reason: 'INVALID_STATE' },
        });
      const c = await this.deps.dispatchFleet.closureOf(t);
      if (!c.balanced && note === null)
        throw new AppError(
          ErrorCode.VALIDATION_ERROR,
          'Explain the difference before closing the trip',
          422,
          {
            details: {
              reason: 'CLOSURE_NOTE_REQUIRED',
              packages: c.packages,
              shipments: c.shipments,
            },
          },
        );
      await this.repo.updateTrip(tx, id, {
        status: 'COMPLETED',
        completedAt: new Date(),
        ...(note === null ? {} : { closureNote: note }),
      });
      // 3PL links stay usable 12 h after completion (late POD), then expire.
      await this.repo.expireLinks(tx, id, new Date(Date.now() + 12 * 3_600_000));
      await this.audit(tx, caller, 'dispatch.trip_completed', id, {
        packages: c.packages,
        shipments: c.shipments,
        closureNote: note,
      });
      await this.emitTrip(tx, id, ['STATUS'], caller);
    });
    return this.trip(caller, id);
  }

  async cancel(caller: Caller, id: string, reason: string) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, id);
      if (t.status !== 'PLANNED' && t.status !== 'LOADING')
        throw new ConflictError('A departed trip cannot be cancelled', {
          details: { reason: 'TRIP_LOCKED' },
        });
      await this.repo.updateTrip(tx, id, {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        note: reason,
        custodyStatus: 'NONE',
        custodyId: null,
      });
      // D-67: shippers / loggers handed to the driver go back to PACKED (boxes stay packed).
      if (t.custodyStatus === 'ACCEPTED')
        await this.deps.assetsService.unissueForTrip(tx, id, caller.userId);
      // D-67 Phase 7: its transfers wait for another truck.
      if (t.transfers.length > 0) await this.deps.restockService.detachTrip(tx, id);
      // D-75: boxes scanned onto this truck are unloaded (scanned out again on the next trip).
      await this.deps.fulfilmentHandover.resetLoadsInTx(tx, { loadedTripId: id });
      await this.audit(tx, caller, 'dispatch.trip_cancelled', id, {}, reason);
      await this.emitTrip(tx, id, ['STATUS'], caller);
    });
    return this.trip(caller, id);
  }

  /** D-67: the warehouse confirms which assets of a completed / departed trip came back. */
  async confirmAssetReturns(caller: Caller, id: string, reason: string) {
    const t = await this.repo.trip(id);
    if (t === null) throw new NotFoundError('Trip');
    if (t.status !== 'COMPLETED' && t.status !== 'DEPARTED')
      throw new ConflictError('Returns are confirmed after departure', {
        details: { reason: 'INVALID_STATE' },
      });
    return this.deps.assetsService.confirmReturns(
      caller,
      { id: t.id, warehouseId: t.warehouseId, driverId: t.driverId },
      { reason },
    );
  }

  /** W3.08 Reassign: another vehicle and / or driver (audited, reason). */
  async reassign(
    caller: Caller,
    id: string,
    input: { vehicleId?: string; driverId?: string; reason: string },
  ) {
    await this.busyOnRace(input.driverId ?? null, input.vehicleId ?? null, () =>
      this.deps.runInTransaction(async (tx) => {
        const t = await this.lockTrip(tx, caller, id);
        if (!ACTIVE_TRIP.includes(t.status))
          throw new ConflictError('The trip is closed', { details: { reason: 'TRIP_LOCKED' } });
        const driverChanges = input.driverId !== undefined && input.driverId !== t.driverId;
        const vehicleChanges = input.vehicleId !== undefined && input.vehicleId !== t.vehicleId;
        // D-67: after departure the goods are in the app driver's custody; a swap needs a custody
        // transfer (Future), so it is refused here.
        if (t.status === 'DEPARTED' && (driverChanges || vehicleChanges) && t.driverId !== null) {
          const current = await this.repo.driver(t.driverId, tx);
          if (current?.appUserId != null)
            throw new ConflictError(
              'The goods are in the custody of the app driver; a swap needs a custody transfer',
              {
                details: { reason: 'CUSTODY_TRANSFER_REQUIRED' },
              },
            );
        }
        await this.assertFree(tx, input.vehicleId ?? null, input.driverId ?? null, id);
        const facts = await this.deps.fulfilmentQueries.shipmentFacts(
          t.shipments.map((s) => s.shipmentId),
        );
        await this.assertAssignable(tx, t.warehouseId, {
          driverId: input.driverId ?? t.driverId,
          vehicleId: input.vehicleId ?? t.vehicleId,
          newDriver: driverChanges,
          newVehicle: vehicleChanges,
          cold: facts.some((f) => f.coldRequired),
        });
        await this.repo.updateTrip(tx, id, {
          ...(input.vehicleId === undefined ? {} : { vehicleId: input.vehicleId }),
          ...(input.driverId === undefined ? {} : { driverId: input.driverId }),
          ...(driverChanges || vehicleChanges ? { assignmentVersion: { increment: 1 } } : {}),
          // D-67: a new assignment needs a new answer and a new pickup custody.
          ...(driverChanges || vehicleChanges
            ? {
                driverResponse: null,
                driverResponseAt: null,
                driverResponseReason: null,
                custodyStatus: 'NONE',
                custodyId: null,
              }
            : {}),
        });
        if ((driverChanges || vehicleChanges) && t.custodyStatus === 'ACCEPTED')
          await this.deps.assetsService.unissueForTrip(tx, id, caller.userId);
        // D-67 Phase 7: the destination's receive guard follows the trip's current driver.
        if (driverChanges && t.transfers.length > 0) {
          const next = input.driverId == null ? null : await this.repo.driver(input.driverId, tx);
          await this.deps.restockService.setTripDriver(tx, id, next?.appUserId != null);
        }
        await this.audit(
          tx,
          caller,
          'dispatch.trip_reassigned',
          id,
          { from: { vehicleId: t.vehicleId, driverId: t.driverId }, to: input },
          input.reason,
        );
        if (driverChanges || vehicleChanges) await this.emitTrip(tx, id, ['ASSIGNMENT'], caller);
      }),
    );
    return this.trip(caller, id);
  }

  /** Tracking ping (staff / driver app; 3PL links in Phase 4b). ≤ 1 stored per interval per trip. */
  async ping(
    caller: Caller | null,
    id: string,
    p: {
      lat: number;
      lng: number;
      speedKmh?: number | null;
      remainingKm?: number | null;
      network?: string | null;
      at?: string | null;
      batteryPct?: number | null;
    },
    source = 'STAFF',
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const t =
        caller === null
          ? await this.repo.lockTrip(tx, id)
          : await this.lockTrip(tx, caller, id, 'logistics.consignment_view');
      if (t === null) throw new NotFoundError('Trip');
      if (t.status !== 'DEPARTED' && t.status !== 'LOADING')
        throw new ConflictError('Pings are taken while the trip runs', {
          details: { reason: 'INVALID_STATE' },
        });
      const at = p.at == null ? new Date() : new Date(p.at);
      const minSec = await this.deps.fulfilmentSettings.get(
        'fulfilment.pingMinIntervalSec',
        t.warehouseId,
      );
      const last = await this.repo.lastPingAt(tx, id);
      // D-67: a late (older) point is kept too; only bursts newer than the interval are thinned.
      const stored = last === null || at < last || at.getTime() - last.getTime() >= minSec * 1000;
      if (stored)
        await this.repo.addPing(tx, {
          tripId: id,
          at,
          lat: p.lat,
          lng: p.lng,
          speedKmh: p.speedKmh ?? null,
          remainingKm: p.remainingKm ?? null,
          network: p.network ?? null,
          source,
          batteryPct: p.batteryPct ?? null,
        });
      // D-67: a late (older) ping is stored but never moves the last position back.
      if (t.lastPingAt === null || at > t.lastPingAt)
        await this.repo.updateTrip(tx, id, {
          lastPingAt: at,
          lastLat: p.lat.toFixed(6),
          lastLng: p.lng.toFixed(6),
          lastSpeedKmh: p.speedKmh == null ? null : p.speedKmh.toFixed(1),
          remainingKm: p.remainingKm == null ? null : p.remainingKm.toFixed(1),
          network: p.network ?? null,
          ...(p.batteryPct == null ? {} : { lastBatteryPct: p.batteryPct }),
        });
      return { stored, at };
    });
  }

  async route(caller: Caller, id: string) {
    const t = await this.visibleTrip(caller, id);
    const r = t.routeId === null ? null : await this.repo.route(t.routeId);
    const stops =
      (t.routeStops as unknown as Stop[]).length > 0
        ? (t.routeStops as unknown as Stop[])
        : ((r?.stops ?? []) as unknown as Stop[]);
    const [pings, outcomes] = await Promise.all([
      this.repo.pings(id, new Date(Date.now() - 24 * 3_600_000), 500),
      this.deps.dispatchFleet.stopOutcomes(t),
    ]);
    return {
      tripId: t.id,
      route:
        r === null ? null : { id: r.id, code: r.code, name: r.name, corridorName: r.corridorName },
      /** D-75 W18.08: `outcome` DELIVERED · FAILED · PENDING per shipment stop (null for waypoints). */
      stops: this.progress(stops, { lat: num(t.lastLat), lng: num(t.lastLng) }).map((s) => ({
        ...s,
        outcome: s.shipmentId === null ? null : (outcomes.get(s.shipmentId)?.outcome ?? null),
      })),
      breadcrumb: pings.reverse().map((x) => ({
        at: x.at,
        lat: Number(x.lat),
        lng: Number(x.lng),
        speedKmh: x.speedKmh === null ? null : Number(x.speedKmh),
      })),
    };
  }

  async tracking(caller: Caller, id: string) {
    const t = await this.visibleTrip(caller, id);
    const r = t.routeId === null ? null : await this.repo.route(t.routeId);
    const stops =
      (t.routeStops as unknown as Stop[]).length > 0
        ? (t.routeStops as unknown as Stop[])
        : ((r?.stops ?? []) as unknown as Stop[]);
    const pos = { lat: num(t.lastLat), lng: num(t.lastLng) };
    const path = this.progress(stops, pos);
    const next = path.find((s) => s.state === 'NEXT') ?? null;
    return {
      tripId: t.id,
      tripNo: t.tripNo,
      status: t.status,
      speedKmh: num(t.lastSpeedKmh),
      remainingKm: num(t.remainingKm),
      position: pos.lat === null ? null : pos,
      lastPingAt: t.lastPingAt,
      pingAgeSec:
        t.lastPingAt === null ? null : Math.round((Date.now() - t.lastPingAt.getTime()) / 1000),
      network: t.network,
      batteryPct: t.lastBatteryPct,
      nextMilestone:
        next === null ? null : { name: next.name, distanceKm: next.distanceKm, etaAt: t.etaAt },
      etaAt: t.etaAt,
    };
  }

  // ── W3.08 dispatched shipment views ──

  async dispatched(
    caller: Caller,
    f: { status?: string; q?: string; from?: string; to?: string; warehouseId?: string },
    p: Paging,
  ) {
    const page = await this.deps.fulfilmentQueries.shipmentPage(
      caller,
      {
        statuses: f.status === undefined ? ['DISPATCHED', 'OUT_FOR_DELIVERY'] : [f.status],
        ...(f.q === undefined ? {} : { q: f.q }),
        ...(f.from === undefined ? {} : { from: f.from }),
        ...(f.to === undefined ? {} : { to: f.to }),
        ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
      },
      p,
    );
    const trips = await this.repo.tripsOfShipments(page.items.map((s) => s.id));
    const vehicles = new Map(
      (
        await this.repo.vehiclesByIds(
          trips.flatMap((t) => (t.vehicleId === null ? [] : [t.vehicleId])),
        )
      ).map((v) => [v.id, v]),
    );
    return {
      ...page,
      items: page.items.map((s) => {
        const t = trips.find((x) => x.shipments.some((y) => y.shipmentId === s.id));
        return {
          shipmentId: s.id,
          shipmentNo: s.shipmentNo,
          orderId: s.orderId,
          orderNo: s.orderNo,
          customer: s.farmName ?? s.customerName,
          destination: { district: s.district, pinCode: s.pinCode },
          status: s.status,
          dispatchedAt: s.dispatchedAt,
          weightKg: Number(s.weightKg.toFixed(3)),
          trip:
            t === undefined
              ? null
              : {
                  id: t.id,
                  tripNo: t.tripNo,
                  status: t.status,
                  etaAt: t.etaAt,
                  vehicle: t.vehicleId === null ? null : (vehicles.get(t.vehicleId)?.regNo ?? null),
                },
        };
      }),
    };
  }

  async shipmentSummary(caller: Caller, shipmentId: string) {
    const { s, t } = await this.shipmentTrip(caller, shipmentId);
    const doors =
      t?.dockDoorId == null ? [] : await this.deps.docksService.doorCodes([t.dockDoorId]);
    return {
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      orderNo: s.orderNo,
      status: s.status,
      bay: t?.dockDoorId == null ? null : (doors[0]?.code ?? null),
      grossWeightKg: num(t?.grossKg) ?? s.weightKg,
      transit: t === null ? null : { status: t.status, etaAt: t.etaAt, departedAt: t.departedAt },
      destination: s.destination,
      customer: s.customer,
    };
  }

  async shipmentVehicle(caller: Caller, shipmentId: string) {
    const { t } = await this.shipmentTrip(caller, shipmentId);
    if (t === null) return { trip: null, partner: null, vehicle: null, driver: null };
    const [v, d, c] = await Promise.all([
      t.vehicleId === null ? null : this.repo.vehicle(t.vehicleId),
      t.driverId === null ? null : this.repo.driver(t.driverId),
      t.carrierId === null ? null : this.repo.carrier(t.carrierId),
    ]);
    return {
      trip: { id: t.id, tripNo: t.tripNo, type: t.type, status: t.status },
      partner: c === null ? null : { id: c.id, name: c.name, type: c.type },
      vehicle: v === null ? null : this.vehicleView(v),
      driver: d === null ? null : this.driverView(d),
    };
  }

  async shipmentTracking(caller: Caller, shipmentId: string) {
    const { t } = await this.shipmentTrip(caller, shipmentId);
    return t === null ? null : this.tracking(caller, t.id);
  }

  async shipmentDispatchInfo(caller: Caller, shipmentId: string) {
    const { s, t } = await this.shipmentTrip(caller, shipmentId);
    if (t === null)
      return {
        shipmentId,
        assignedAt: null,
        gateOut: null,
        etaAt: null,
        consignmentStatus: s.status,
        routePath: [],
      };
    const r = await this.route(caller, t.id);
    return {
      shipmentId,
      tripId: t.id,
      assignedAt: t.createdAt,
      gateOut:
        t.departedAt === null
          ? null
          : {
              at: t.departedAt,
              onTime: t.plannedDepartAt === null ? null : t.departedAt <= t.plannedDepartAt,
            },
      etaAt: t.etaAt,
      consignmentStatus: s.status,
      corridorName: r.route?.corridorName ?? null,
      routePath: r.stops,
    };
  }

  // ── W3.19 bulk & direct-to-farm ──

  async bulkKpis(caller: Caller, warehouseId: string | undefined) {
    const scope = this.scope(caller, warehouseId);
    const [counts, trips, vehicles] = await Promise.all([
      this.deps.fulfilmentQueries.bulkCounts(caller, warehouseId),
      this.repo.tripCounts(scope, warehouseId),
      this.repo.vehicles(scope, warehouseId === undefined ? {} : { warehouseId }),
    ]);
    const n = (st: readonly string[]) =>
      counts.filter((c) => st.includes(c.status)).reduce((x, c) => x + c.n, 0);
    const open = [
      'RELEASED',
      'ALLOCATED',
      'ASSIGNED',
      'PICKING',
      'PACKING',
      'QC',
      'READY_TO_DISPATCH',
    ];
    const bulkTrips = trips.filter((t) => t.type === 'BULK');
    return {
      activeConsignments: n(open),
      directToFarm: counts.filter((c) => open.includes(c.status)).reduce((x, c) => x + c.direct, 0),
      newToday: counts.reduce((x, c) => x + c.today, 0),
      ready: n(['READY_TO_DISPATCH']),
      inTransit: n(['DISPATCHED', 'OUT_FOR_DELIVERY']),
      vehicles: vehicles.filter((v) => v.status === 'ACTIVE').length,
      tripsActive: bulkTrips
        .filter((t) => ACTIVE_TRIP.includes(t.status))
        .reduce((x, t) => x + t.n, 0),
      tripsLoading: bulkTrips.filter((t) => t.status === 'LOADING').reduce((x, t) => x + t.n, 0),
      tabs: [
        { key: 'all', label: 'All', count: n(open) },
        {
          key: 'direct',
          label: 'Direct to farm',
          count: counts.filter((c) => open.includes(c.status)).reduce((x, c) => x + c.direct, 0),
        },
        { key: 'ready', label: 'Ready', count: n(['READY_TO_DISPATCH']) },
        { key: 'transit', label: 'In transit', count: n(['DISPATCHED', 'OUT_FOR_DELIVERY']) },
      ],
      modules: { rfid: false, fastag: false },
      asOf: new Date().toISOString(),
    };
  }

  async bulkOrders(
    caller: Caller,
    f: { tab?: string; q?: string; warehouseId?: string; status?: string },
    p: Paging,
  ) {
    const open = [
      'RELEASED',
      'ALLOCATED',
      'ASSIGNED',
      'PICKING',
      'PACKING',
      'QC',
      'READY_TO_DISPATCH',
    ];
    const statuses =
      f.status !== undefined
        ? [f.status]
        : f.tab === 'ready'
          ? ['READY_TO_DISPATCH']
          : f.tab === 'transit'
            ? ['DISPATCHED', 'OUT_FOR_DELIVERY']
            : open;
    const page = await this.deps.fulfilmentQueries.shipmentPage(
      caller,
      {
        statuses,
        bulk: true,
        ...(f.tab === 'direct' ? { directToFarm: true } : {}),
        ...(f.q === undefined ? {} : { q: f.q }),
        ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
      },
      p,
    );
    const trips = await this.repo.tripsOfShipments(page.items.map((s) => s.id));
    const vehicles = new Map(
      (
        await this.repo.vehiclesByIds(
          trips.flatMap((t) => (t.vehicleId === null ? [] : [t.vehicleId])),
        )
      ).map((v) => [v.id, v]),
    );
    const doors = await this.deps.docksService.doorCodes(
      trips.flatMap((t) => (t.dockDoorId === null ? [] : [t.dockDoorId])),
    );
    return {
      ...page,
      items: page.items.map((s) => {
        const mine = trips.filter((t) => t.shipments.some((x) => x.shipmentId === s.id));
        const door = mine.find((t) => t.dockDoorId !== null);
        return {
          shipmentId: s.id,
          consignmentNo: s.shipmentNo,
          orderNo: s.orderNo,
          customer: s.farmName ?? s.customerName,
          directToFarm: s.warehouseType === 'MOTHER',
          destination: { district: s.district, pinCode: s.pinCode },
          weightKg: Number(s.weightKg.toFixed(3)),
          tonnes: Math.round(Number(s.weightKg.toString()) / 10) / 100,
          status: s.status,
          slot:
            door === undefined
              ? 'Unscheduled'
              : (doors.find((d) => d.id === door.dockDoorId)?.code ?? null),
          trucks: mine.map((t, i) => ({
            tripId: t.id,
            tripNo: t.tripNo,
            label: `Truck ${String(i + 1)}`,
            status: t.status,
            vehicle: t.vehicleId === null ? null : (vehicles.get(t.vehicleId)?.regNo ?? null),
            driverAssigned: t.driverId !== null,
          })),
        };
      }),
    };
  }

  async bays(caller: Caller, warehouseId: string) {
    caller.access.require('fulfilment.view', warehouseId);
    const scope = [warehouseId];
    const [doors, trips, turnaround] = await Promise.all([
      this.deps.docksService.doorsFacts(warehouseId),
      this.repo.trips(scope, { warehouseId, limit: 200, offset: null }),
      this.repo.avgTurnaroundMin(scope, warehouseId, new Date(Date.now() - 7 * 86_400_000)),
    ]);
    return {
      warehouseId,
      avgTurnaroundMinutes: turnaround,
      bays: doors.map((d) => {
        const loading = trips.find((t) => t.dockDoorId === d.id && t.status === 'LOADING');
        const queue = trips.filter((t) => t.dockDoorId === d.id && t.status === 'PLANNED');
        return {
          dockDoorId: d.id,
          code: d.code,
          name: d.name,
          equipment: d.equipment,
          vehicleClass: d.vehicleClass,
          status: d.status,
          heavy: d.equipment !== 'STANDARD' || d.vehicleClass === 'HEAVY_TRUCK',
          loadingPct: loading?.loadedPct ?? 0,
          loadingTrip: loading === undefined ? null : { id: loading.id, tripNo: loading.tripNo },
          queue: queue.map((t) => ({
            id: t.id,
            tripNo: t.tripNo,
            plannedDepartAt: t.plannedDepartAt,
          })),
        };
      }),
    };
  }

  async corridors(caller: Caller, warehouseId: string) {
    caller.access.require('fulfilment.view', warehouseId);
    const [routes, trips] = await Promise.all([
      this.repo.routes([warehouseId], { warehouseId, active: true }),
      this.repo.trips([warehouseId], { warehouseId, limit: 200, offset: null }),
    ]);
    return routes.map((r) => {
      const mine = trips.filter((t) => t.routeId === r.id && ACTIVE_TRIP.includes(t.status));
      return {
        routeId: r.id,
        code: r.code,
        name: r.name,
        corridorName: r.corridorName,
        stops: r.stops,
        activeTrips: mine.length,
        departed: mine.filter((t) => t.status === 'DEPARTED').length,
        consignments: mine.reduce((n, t) => n + t.shipments.length, 0),
      };
    });
  }

  async *bulkCsv(caller: Caller, f: { tab?: string; q?: string; warehouseId?: string }) {
    yield 'Consignment,Order,Customer,Direct to farm,District,PIN,Tonnes,Status,Slot,Trucks\n';
    let cursor: string | undefined;
    for (;;) {
      const page = await this.bulkOrders(caller, f, {
        limit: 500,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const r of page.items)
        yield `${[
          r.consignmentNo,
          r.orderNo,
          r.customer,
          r.directToFarm,
          r.destination.district,
          r.destination.pinCode,
          r.tonnes,
          r.status,
          r.slot,
          r.trucks.map((t) => t.vehicle ?? t.tripNo).join(' / '),
        ]
          .map((v) => csvCell(v))
          .join(',')}\n`;
      if (page.nextCursor === null) return;
      cursor = page.nextCursor;
    }
  }

  // ── 3PL driver links (§2a.8) ──

  /**
   * A trip link for a 3PL driver without a staff account: random 32-byte token (returned once,
   * stored as SHA-256), one trip, valid until completion + 12 h (or 48 h), revocable. The
   * dispatcher shares it (SMS through the notification provider when integrated).
   */
  async createLink(caller: Caller, tripId: string, input: { phone: string }) {
    const token = randomBytes(32).toString('base64url');
    const created = await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTrip(tx, caller, tripId);
      if (!ACTIVE_TRIP.includes(t.status))
        throw new ConflictError('The trip is closed', { details: { reason: 'TRIP_LOCKED' } });
      await this.repo.revokeLinks(tx, tripId);
      const l = await this.repo.createLink(tx, {
        tripId,
        tokenHash: createHash('sha256').update(token).digest('hex'),
        phone: input.phone,
        expiresAt: new Date(Date.now() + 48 * 3_600_000),
        createdBy: caller.userId,
      });
      await this.audit(tx, caller, 'dispatch.driver_link_created', tripId, {
        phoneLast4: input.phone.slice(-4),
      });
      return l;
    });
    const base = this.deps.config.DRIVER_LINK_BASE_URL ?? '/v1/driver/trips';
    return {
      tripId,
      url: `${base}/${token}`,
      token,
      expiresAt: created.expiresAt,
      modules: { sms: false },
    };
  }

  async revokeLink(caller: Caller, tripId: string) {
    const n = await this.deps.runInTransaction(async (tx) => {
      await this.lockTrip(tx, caller, tripId);
      const r = await this.repo.revokeLinks(tx, tripId);
      await this.audit(tx, caller, 'dispatch.driver_link_revoked', tripId, { revoked: r.count });
      return r.count;
    });
    return { revoked: n };
  }

  /** Token → trip (404 unknown; 410 expired / revoked / trip closed). */
  async resolveToken(token: string): Promise<TripRow> {
    const l = await this.repo.linkByHash(createHash('sha256').update(token).digest('hex'));
    if (l === null) throw new NotFoundError('Trip');
    if (l.revokedAt !== null || l.expiresAt.getTime() <= Date.now())
      throw new AppError(ErrorCode.CONFLICT, 'This trip link is no longer valid', 410, {
        details: { reason: 'LINK_EXPIRED' },
      });
    const t = await this.repo.trip(l.tripId);
    if (t === null || t.status === 'CANCELLED')
      throw new AppError(ErrorCode.CONFLICT, 'This trip link is no longer valid', 410, {
        details: { reason: 'LINK_EXPIRED' },
      });
    await this.repo.touchLink(l.id);
    return t;
  }

  /** Driver view: stops and drops only (no prices, no customer phone beyond the drop). */
  async driverTrip(token: string) {
    const t = await this.resolveToken(token);
    const facts = await this.deps.fulfilmentQueries.shipmentFacts(
      t.shipments.map((s) => s.shipmentId),
    );
    return {
      tripNo: t.tripNo,
      status: t.status,
      etaAt: t.etaAt,
      stops: (t.routeStops as unknown as Stop[]).map((s) => ({
        name: s.name,
        lat: s.lat,
        lng: s.lng,
      })),
      drops: facts.map((f) => ({
        shipmentId: f.id,
        shipmentNo: f.shipmentNo,
        status: f.status,
        units: f.units,
        destination: f.destination,
        customerName: f.customer.farmName ?? f.customer.name,
      })),
    };
  }

  async driverPing(
    token: string,
    p: {
      lat: number;
      lng: number;
      speedKmh?: number | null;
      remainingKm?: number | null;
      network?: string | null;
      at?: string | null;
    },
  ) {
    const t = await this.resolveToken(token);
    return this.ping(null, t.id, p, 'DRIVER_LINK');
  }

  /** The shipment must be on the link's trip. */
  async driverShipment(token: string, shipmentId: string): Promise<TripRow> {
    const t = await this.resolveToken(token);
    if (!t.shipments.some((s) => s.shipmentId === shipmentId)) throw new NotFoundError('Shipment');
    return t;
  }

  // ── for fulfilment (POD, customer app) ──

  async weighSlipOf(shipmentId: string) {
    const [t] = await this.repo.tripsOfShipments([shipmentId]);
    if (t?.weighedAt == null) return null;
    const urls =
      t.weighSlipMediaKey === null
        ? {}
        : await this.deps.mediaClient.signRead([t.weighSlipMediaKey]);
    return {
      tripNo: t.tripNo,
      netKg: num(t.netKg),
      slipNo: t.weighSlipNo,
      verified: t.weightVerified,
      url: t.weighSlipMediaKey === null ? null : (urls[t.weighSlipMediaKey] ?? null),
    };
  }

  async customerTracking(shipmentId: string) {
    const [t] = await this.repo.tripsOfShipments([shipmentId]);
    if (t === undefined) return null;
    return {
      status: t.status,
      etaAt: t.etaAt,
      lastPingAt: t.lastPingAt,
      position: t.lastLat === null ? null : { lat: num(t.lastLat), lng: num(t.lastLng) },
      remainingKm: num(t.remainingKm),
    };
  }

  // ── helpers ──

  /** Stops with PASSED / NEXT / UPCOMING from the current position (closest stop = reached). */
  private progress(stops: readonly Stop[], pos: { lat: number | null; lng: number | null }) {
    const d = stops.map((s) => km(pos, { lat: s.lat, lng: s.lng }));
    let closest = -1;
    let best = Number.POSITIVE_INFINITY;
    d.forEach((x, i) => {
      if (x !== null && x < best) {
        best = x;
        closest = i;
      }
    });
    // The closest stop is passed when we are within 2 km of it, or already nearer to the following
    // stop than the closest stop itself is (we are on the leg after it).
    const after = stops[closest + 1];
    const leg =
      after === undefined
        ? null
        : km({ lat: stops[closest]?.lat ?? null, lng: stops[closest]?.lng ?? null }, after);
    const toAfter = after === undefined ? null : km(pos, after);
    const passed = best <= 2 || (leg !== null && toAfter !== null && toAfter < leg);
    const nextIdx = closest === -1 ? 0 : passed ? closest + 1 : closest;
    return stops.map((s, i) => ({
      name: s.name,
      lat: s.lat,
      lng: s.lng,
      shipmentId: s.shipmentId ?? null,
      distanceKm: d[i] ?? null,
      state:
        pos.lat === null
          ? 'UPCOMING'
          : i < nextIdx
            ? 'PASSED'
            : i === nextIdx
              ? 'NEXT'
              : 'UPCOMING',
    }));
  }

  private async tripViews(rows: readonly TripRow[]) {
    const [vehicles, drivers, carriers, routes, warehouses] = await Promise.all([
      this.repo.vehiclesByIds(rows.flatMap((t) => (t.vehicleId === null ? [] : [t.vehicleId]))),
      this.repo.driversByIds(rows.flatMap((t) => (t.driverId === null ? [] : [t.driverId]))),
      this.repo.carriersByIds(rows.flatMap((t) => (t.carrierId === null ? [] : [t.carrierId]))),
      this.repo.routesByIds(rows.flatMap((t) => (t.routeId === null ? [] : [t.routeId]))),
      this.deps.warehousesService.findMany([...new Set(rows.map((t) => t.warehouseId))]),
    ]);
    // D-78 C45: progress = shipments delivered; position = the last GPS ping.
    const cargo = new Map(
      (
        await this.deps.fulfilmentHandover.tripCargo(
          rows.flatMap((t) => t.shipments.map((s) => s.shipmentId)),
        )
      ).map((c) => [c.id, c]),
    );
    return rows.map((t) => {
      const stops = t.routeStops as unknown as Stop[];
      const v = vehicles.find((x) => x.id === t.vehicleId);
      const d = drivers.find((x) => x.id === t.driverId);
      const c = carriers.find((x) => x.id === t.carrierId);
      const r = routes.find((x) => x.id === t.routeId);
      return {
        id: t.id,
        tripNo: t.tripNo,
        warehouseId: t.warehouseId,
        type: t.type,
        status: t.status,
        vehicle:
          v === undefined
            ? null
            : {
                id: v.id,
                regNo: v.regNo,
                vehicleClass: v.vehicleClass,
                capacityKg: num(v.capacityKg),
              },
        driver: d === undefined ? null : { id: d.id, name: d.name },
        carrier: c === undefined ? null : { id: c.id, name: c.name, type: c.type },
        route: r === undefined ? null : { id: r.id, code: r.code, name: r.name },
        dockDoorId: t.dockDoorId,
        shipments: t.shipments.length,
        plannedKg: t.shipments.reduce((n, s) => n + (num(s.plannedKg) ?? 0), 0),
        loadedPct: t.loadedPct,
        plannedDepartAt: t.plannedDepartAt,
        departedAt: t.departedAt,
        etaAt: t.etaAt,
        completedAt: t.completedAt,
        netKg: num(t.netKg),
        weightVerified: t.weightVerified,
        lastPingAt: t.lastPingAt,
        position:
          t.lastLat === null || t.lastLng === null
            ? null
            : { lat: Number(t.lastLat), lng: Number(t.lastLng) },
        stopsTotal: t.shipments.length,
        stopsDone: t.shipments.filter((s) => cargo.get(s.shipmentId)?.delivered === true).length,
        packages: t.shipments.reduce((n, s) => n + (cargo.get(s.shipmentId)?.packages ?? 0), 0),
        /** D-67: the app driver's answer (ACCEPTED · DECLINED · null = not yet). */
        driverResponse: t.driverResponse,
        driverResponseAt: t.driverResponseAt,
        driverResponseReason: t.driverResponseReason,
        /** D-75: 1 = checklist + scan-out gates at depart (trips made after the D-75 deploy). */
        flowVersion: t.flowVersion,
        windowStart: t.windowStart,
        windowEnd: t.windowEnd,
        from: warehouses.find((w) => w.id === t.warehouseId)?.name ?? null,
        to: stops.at(-1)?.name ?? null,
        lastBatteryPct: t.lastBatteryPct,
        version: t.version,
      };
    });
  }

  private routeView(r: RouteRow) {
    return { ...r, stops: r.stops as unknown as Stop[], distanceKm: num(r.distanceKm) };
  }

  private vehicleView(v: VehicleRow) {
    return {
      ...v,
      capacityKg: num(v.capacityKg),
      capacityM3: num(v.capacityM3),
      coldCapacityKg: num(v.coldCapacityKg),
      coldMinC: num(v.coldMinC),
      coldMaxC: num(v.coldMaxC),
    };
  }

  private driverView(d: DriverRow) {
    return d;
  }

  private checkShipments(
    warehouseId: string,
    ids: readonly string[],
    facts: readonly {
      id: string;
      warehouseId: string;
      status: string;
      holdActive: boolean;
      rescheduledFor?: Date | null;
    }[],
    allowed: readonly string[],
  ) {
    const issues: { path: string; message: string }[] = [];
    for (const id of ids) {
      const f = facts.find((x) => x.id === id);
      if (f === undefined) issues.push({ path: 'body.shipmentIds', message: `${id} not found` });
      else if (f.warehouseId !== warehouseId)
        issues.push({ path: 'body.shipmentIds', message: `${id} is at another warehouse` });
      else if (f.status === 'DELIVERY_FAILED' && f.rescheduledFor == null)
        issues.push({
          path: 'body.shipmentIds',
          message: `${id} needs a re-delivery slot (REATTEMPT) first`,
        });
      else if (!allowed.includes(f.status))
        issues.push({ path: 'body.shipmentIds', message: `${id} is ${f.status}` });
    }
    if (issues.length > 0) throw new ValidationError(issues);
  }

  /**
   * D-75 re-delivery legs: a DELIVERY_FAILED shipment with a REATTEMPT slot joins as leg = last
   * leg + 1, under its row lock (a failure clears the slot in the same lock), refused while an open
   * trip holds it. Its boxes are scanned out again. Other shipments are leg 1.
   */
  private async legsFor(tx: Tx, facts: readonly { id: string; status: string }[]) {
    const ids = facts.map((f) => f.id);
    // W11.11: a shipment booked with a courier never goes on a trip (courier booking takes the same locks).
    await this.deps.fulfilmentHandover.lockShipmentsInTx(tx, ids);
    const booked = await this.repo.couriered(tx, ids);
    if (booked.length > 0)
      throw new ConflictError(
        `Booked with a courier (AWB ${booked.map((b) => b.awbNo).join(', ')}); cancel the booking first`,
        { details: { reason: 'ON_COURIER', shipmentIds: booked.map((b) => b.shipmentId) } },
      );
    const legs = new Map<string, number>();
    const again = facts
      .filter((f) => f.status === 'DELIVERY_FAILED')
      .map((f) => f.id)
      .sort();
    for (const id of again) {
      const s = await this.deps.fulfilmentHandover.lockForLeg(tx, id);
      if (s === null) throw new NotFoundError('Shipment');
      if (s.status !== 'DELIVERY_FAILED' || s.rescheduledFor === null)
        throw new ConflictError(`${s.shipmentNo} has no re-delivery slot`, {
          details: { reason: 'NO_REDELIVERY_SLOT', shipmentId: id },
        });
      const mine = await this.repo.legsOf([id], tx);
      const open = mine.find((l) => ACTIVE_TRIP.includes(l.trip.status));
      if (open !== undefined)
        throw new ConflictError(`${s.shipmentNo} is on trip ${open.trip.tripNo}`, {
          details: { reason: 'ON_ANOTHER_TRIP', tripNo: open.trip.tripNo },
        });
      legs.set(id, Math.max(1, ...mine.map((l) => l.leg)) + 1);
      await this.deps.fulfilmentHandover.resetLoadsInTx(tx, { shipmentId: id });
    }
    return legs;
  }

  /**
   * D-75 W11.12 gate: the trip of a DISPATCH_TRIP gate entry; the truck's outward pass and exit
   * wait for the trip to depart.
   */
  async tripLeftForGate(tx: Tx, gateEntryId: string): Promise<{ tripId: string; tripNo: string }> {
    const link = await this.repo.gateLinkOfEntry(tx, gateEntryId);
    if (link === null)
      throw new ConflictError('Link this gate entry to its dispatch trip first', {
        details: { reason: 'TRIP_NOT_LINKED' },
      });
    const t = await this.repo.trip(link.tripId, tx);
    if (t === null || (t.status !== 'DEPARTED' && t.status !== 'COMPLETED'))
      throw new ConflictError(`Trip ${t?.tripNo ?? ''} has not departed yet`, {
        details: { reason: 'TRIP_NOT_DEPARTED' },
      });
    return { tripId: t.id, tripNo: t.tripNo };
  }

  /** D-67: new trip version + `dispatch.trip_changed.v1` snapshot (logistics projection). */
  private async emitTrip(tx: Tx, id: string, changes: DispatchTripChangeV1[], caller: Caller) {
    const t = await this.repo.touchTrip(tx, id);
    await emitWarehouseEvent(
      tx,
      'dispatch.trip_changed.v1',
      tripSnapshot(t, changes),
      caller.requestId,
    );
  }

  /**
   * D-67 trip guards. A newly assigned driver / vehicle must be ACTIVE and from the trip's
   * warehouse or the shared pool. Document eligibility (logistics-service) applies only to trips of
   * app drivers (appUserId set), so legacy and 3PL-link trips keep working unchanged.
   */
  private async assertAssignable(
    tx: Tx,
    warehouseId: string,
    o: {
      driverId: string | null;
      vehicleId: string | null;
      newDriver: boolean;
      newVehicle: boolean;
      cold: boolean;
    },
  ) {
    const driver = o.driverId === null ? null : await this.repo.driver(o.driverId, tx);
    if (o.driverId !== null && driver === null) throw new NotFoundError('Driver');
    // A new vehicle is read under FOR SHARE: a service start (FOR UPDATE) waits for this trip, and
    // this trip waits for a starting service and then sees MAINTENANCE (W18.11 race).
    const vehicle =
      o.vehicleId === null
        ? null
        : o.newVehicle
          ? await this.repo.lockVehicle(tx, o.vehicleId, 'SHARE')
          : await this.repo.vehicle(o.vehicleId, tx);
    if (o.vehicleId !== null && vehicle === null) throw new NotFoundError('Vehicle');
    if (o.newDriver && driver !== null) {
      if (driver.warehouseId !== null && driver.warehouseId !== warehouseId)
        throw refuse('DRIVER_OTHER_WAREHOUSE', 'The driver belongs to another warehouse');
      if (driver.status !== 'ACTIVE')
        throw refuse('DRIVER_NOT_ACTIVE', `The driver is ${driver.status}`);
    }
    if (o.newVehicle && vehicle !== null) {
      if (vehicle.warehouseId !== null && vehicle.warehouseId !== warehouseId)
        throw refuse('VEHICLE_OTHER_WAREHOUSE', 'The vehicle belongs to another warehouse');
      if (vehicle.status !== 'ACTIVE')
        throw refuse('VEHICLE_NOT_ACTIVE', `The vehicle is ${vehicle.status}`);
    }
    if (driver?.appUserId == null) return;
    if (!driver.eligible || (o.cold && !driver.coldEligible))
      throw refuse('DRIVER_INELIGIBLE', 'The driver is not cleared for this trip (documents)', {
        reasons: driver.eligibilityReasons,
        cold: o.cold,
      });
    if (vehicle !== null && (!vehicle.eligible || (o.cold && !vehicle.coldEligible)))
      throw refuse('VEHICLE_INELIGIBLE', 'The vehicle is not cleared for this trip (documents)', {
        reasons: vehicle.eligibilityReasons,
        cold: o.cold,
      });
  }

  /**
   * Two warehouses booking the same pool driver / vehicle at once: the second write hits the
   * one-active-trip partial unique index. Prisma does not name the index, so re-read which one.
   */
  private async busyOnRace<T>(
    driverId: string | null,
    vehicleId: string | null,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!isUniqueRace(error)) throw error;
      await this.deps.runInTransaction((tx) => this.assertFree(tx, vehicleId, driverId));
      throw error;
    }
  }

  private async assertFree(
    tx: Tx,
    vehicleId: string | null,
    driverId: string | null,
    exceptTripId?: string,
  ) {
    if (vehicleId !== null) {
      const busy = await this.repo.activeTripOf(tx, 'vehicle', vehicleId, exceptTripId);
      if (busy !== null)
        throw new ConflictError(`The vehicle is on trip ${busy.tripNo}`, {
          details: { reason: 'VEHICLE_BUSY' },
        });
    }
    if (driverId !== null) {
      const busy = await this.repo.activeTripOf(tx, 'driver', driverId, exceptTripId);
      if (busy !== null)
        throw new ConflictError(`The driver is on trip ${busy.tripNo}`, {
          details: { reason: 'DRIVER_BUSY' },
        });
    }
  }

  private async shipmentTrip(caller: Caller, shipmentId: string) {
    const [s] = await this.deps.fulfilmentQueries.shipmentFacts([shipmentId]);
    if (s === undefined) throw new NotFoundError('Shipment');
    caller.access.require('fulfilment.view', s.warehouseId);
    const trips = await this.repo.tripsOfShipments([shipmentId]);
    return { s, t: trips[0] ?? null };
  }

  private async visibleTrip(caller: Caller, id: string) {
    const t = await this.repo.trip(id);
    if (t === null) throw new NotFoundError('Trip');
    caller.access.require('fulfilment.view', t.warehouseId);
    return t;
  }

  private async lockTrip(tx: Tx, caller: Caller, id: string, key = 'logistics.dispatch_assign') {
    const t = await this.repo.lockTrip(tx, id);
    if (t === null) throw new NotFoundError('Trip');
    caller.access.require(key, t.warehouseId);
    return t;
  }

  private scope(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require('fulfilment.view', warehouseId);
    return caller.access.scope('fulfilment.view');
  }

  private requireAnywhere(caller: Caller, key: string) {
    if (!caller.access.holdsAnywhere(key)) throw new ForbiddenError();
  }

  private async audit(
    tx: Tx,
    caller: Caller,
    action: string,
    id: string,
    after: unknown,
    reason: string | null = null,
  ) {
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      { action, targetType: 'trip', targetId: id, after: after as Record<string, unknown>, reason },
    );
  }

  /** D-76 #44: running costs (fuel, toll, upkeep) of trips, per trip with its shipments. */
  async costsByTrip(range: {
    gte: Date;
    lt: Date;
  }): Promise<Awaited<ReturnType<Cradle['dispatchRepository']['costsByTrip']>>> {
    return this.deps.dispatchRepository.costsByTrip(range.gte, range.lt);
  }
}
