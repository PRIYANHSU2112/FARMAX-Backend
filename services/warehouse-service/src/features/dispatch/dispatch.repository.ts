import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';

const TRIP = {
  shipments: { orderBy: { seq: 'asc' } },
  transfers: { orderBy: { seq: 'asc' } },
} as const satisfies Prisma.WmsTripInclude;
export type TripRow = Prisma.WmsTripGetPayload<{ include: typeof TRIP }>;
export type RouteRow = Prisma.WmsDispatchRouteGetPayload<object>;
export type VehicleRow = Prisma.WmsVehicleGetPayload<object>;
export type DriverRow = Prisma.WmsDriverGetPayload<object>;
export type CarrierRow = Prisma.WmsCarrierGetPayload<object>;
export type TripCostRow = Prisma.WmsTripCostGetPayload<object>;
export type VehicleServiceRow = Prisma.WmsVehicleServiceGetPayload<object>;
export type JsonInput = Prisma.InputJsonValue;
const CONSIGNMENT = { pieces: true } as const satisfies Prisma.WmsCourierConsignmentInclude;
export type ConsignmentRow = Prisma.WmsCourierConsignmentGetPayload<{
  include: typeof CONSIGNMENT;
}>;
const OPEN: TripRow['status'][] = ['PLANNED', 'LOADING', 'DEPARTED'];

const NIL_UUID = '00000000-0000-0000-0000-000000000000';
/** D-80 P8: a completed trip or courier consignment as logistics costs it. */
export interface CostingUnit {
  id: string;
  no: string;
  warehouseId: string;
  completedAt: Date;
  vehicleId: string | null;
  vehicleTypeCode: string | null;
  driverType: string | null;
  /** Tolls + other expenses entered on the trip; courier: the planned courier cost. null = none. */
  expensePaise: number | null;
  shipments: { shipmentId: string; orderId: string; pinCode: string | null }[];
}

const scoped = (scope: WarehouseScope, warehouseId?: string) =>
  warehouseId !== undefined
    ? { warehouseId }
    : scope === 'ALL'
      ? {}
      : { warehouseId: { in: [...scope] } };

/** Only place that touches the dispatch tables (D-57b Phase 4a). */
export class DispatchRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  async routeNames(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.wmsDispatchRoute.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  /** Trips on the road (DEPARTED). */
  tripsDeparted(ids: 'ALL' | readonly string[]): Promise<number> {
    return this.db.wmsTrip.count({
      where: { status: 'DEPARTED', ...(ids === 'ALL' ? {} : { warehouseId: { in: [...ids] } }) },
    });
  }

  // ── routes ──

  routes(scope: WarehouseScope, q: { warehouseId?: string; active?: boolean; q?: string }) {
    return withPrismaErrors(() =>
      this.db.wmsDispatchRoute.findMany({
        where: {
          ...scoped(scope, q.warehouseId),
          ...(q.active === undefined ? {} : { isActive: q.active }),
          ...(q.q === undefined
            ? {}
            : {
                OR: [
                  { code: { contains: q.q, mode: 'insensitive' } },
                  { name: { contains: q.q, mode: 'insensitive' } },
                ],
              }),
        },
        orderBy: [{ warehouseId: 'asc' }, { code: 'asc' }],
        take: 500,
      }),
    );
  }

  route(id: string, tx?: Tx): Promise<RouteRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsDispatchRoute.findUnique({ where: { id } }));
  }

  routesByIds(ids: readonly string[]): Promise<RouteRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsDispatchRoute.findMany({ where: { id: { in: [...new Set(ids)] } } }),
    );
  }

  /** Active route of a warehouse whose PIN list holds the PIN. */
  routeForPin(warehouseId: string, pinCode: string, tx?: Tx) {
    return (tx ?? this.db).wmsDispatchRoute.findFirst({
      where: { warehouseId, isActive: true, pinCodes: { has: pinCode } },
      orderBy: { code: 'asc' },
    });
  }

  createRoute(tx: Tx, data: Prisma.WmsDispatchRouteUncheckedCreateInput) {
    return tx.wmsDispatchRoute.create({ data });
  }

  updateRoute(tx: Tx, id: string, data: Prisma.WmsDispatchRouteUncheckedUpdateInput) {
    return tx.wmsDispatchRoute.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  // ── carriers / vehicles / drivers ──

  carriers(q: { type?: string; status?: string; q?: string }) {
    return withPrismaErrors(() =>
      this.db.wmsCarrier.findMany({
        where: {
          ...(q.type === undefined ? {} : { type: q.type as CarrierRow['type'] }),
          ...(q.status === undefined ? {} : { status: q.status as CarrierRow['status'] }),
          ...(q.q === undefined ? {} : { name: { contains: q.q, mode: 'insensitive' } }),
        },
        orderBy: { name: 'asc' },
        take: 500,
      }),
    );
  }

  carrier(id: string) {
    return withPrismaErrors(() => this.db.wmsCarrier.findUnique({ where: { id } }));
  }

  /**
   * D-78 C44: per carrier, the last 90 days' completed trips that had a delivery window (on time =
   * completed by the window end) and the capacity of its active vehicles.
   */
  async carrierStats(ids: readonly string[], vehicleClass?: string) {
    const out = new Map<
      string,
      { onTimePct: number | null; capacityKg: number; hasClass: boolean }
    >();
    if (ids.length === 0) return out;
    const [trips, vehicles] = await Promise.all([
      this.db.$queryRaw<{ carrierId: string; n: number; onTime: number }[]>`
        SELECT "carrierId"::text AS "carrierId", count(*)::int AS n, count(*) FILTER (WHERE "completedAt" <= "windowEnd")::int AS "onTime"
        FROM "warehouse_dispatch_trips" WHERE "carrierId" = ANY(${[...ids]}::uuid[]) AND "status" = 'COMPLETED'
          AND "windowEnd" IS NOT NULL AND "completedAt" >= ${new Date(Date.now() - 90 * 86_400_000)}
        GROUP BY "carrierId"`,
      this.db.wmsVehicle.findMany({
        where: { carrierId: { in: [...ids] }, status: 'ACTIVE' },
        select: { carrierId: true, capacityKg: true, vehicleClass: true },
      }),
    ]);
    for (const id of ids) {
      const t = trips.find((x) => x.carrierId === id);
      const own = vehicles.filter((v) => v.carrierId === id);
      out.set(id, {
        onTimePct: t === undefined || t.n === 0 ? null : Math.round((t.onTime / t.n) * 1000) / 10,
        capacityKg: own.reduce((n, v) => n + Number(v.capacityKg), 0),
        hasClass: vehicleClass === undefined || own.some((v) => v.vehicleClass === vehicleClass),
      });
    }
    return out;
  }

  carriersByIds(ids: readonly string[]): Promise<CarrierRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsCarrier.findMany({ where: { id: { in: [...new Set(ids)] } } }),
    );
  }

  createCarrier(tx: Tx, data: Prisma.WmsCarrierUncheckedCreateInput) {
    return tx.wmsCarrier.create({ data });
  }

  updateCarrier(tx: Tx, id: string, data: Prisma.WmsCarrierUncheckedUpdateInput) {
    return tx.wmsCarrier.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  vehicles(
    scope: WarehouseScope,
    q: {
      warehouseId?: string;
      status?: string;
      carrierId?: string;
      q?: string;
      available?: boolean;
      vehicleClass?: string;
    },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsVehicle.findMany({
        where: {
          ...(q.warehouseId !== undefined
            ? { OR: [{ warehouseId: q.warehouseId }, { warehouseId: null }] }
            : scope === 'ALL'
              ? {}
              : { OR: [{ warehouseId: { in: [...scope] } }, { warehouseId: null }] }),
          ...(q.status === undefined ? {} : { status: q.status as VehicleRow['status'] }),
          ...(q.carrierId === undefined ? {} : { carrierId: q.carrierId }),
          ...(q.q === undefined ? {} : { regNo: { contains: q.q.toUpperCase() } }),
          ...(q.vehicleClass === undefined
            ? {}
            : { vehicleClass: q.vehicleClass as VehicleRow['vehicleClass'] }),
        },
        orderBy: { regNo: 'asc' },
        take: 500,
      }),
    );
  }

  vehicle(id: string, tx?: Tx) {
    return withPrismaErrors(() => (tx ?? this.db).wmsVehicle.findUnique({ where: { id } }));
  }

  vehicleByReg(regNo: string, tx?: Tx) {
    return withPrismaErrors(() => (tx ?? this.db).wmsVehicle.findUnique({ where: { regNo } }));
  }

  vehiclesByIds(ids: readonly string[]): Promise<VehicleRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsVehicle.findMany({ where: { id: { in: [...new Set(ids)] } } }),
    );
  }

  createVehicle(tx: Tx, data: Prisma.WmsVehicleUncheckedCreateInput) {
    return tx.wmsVehicle.create({ data });
  }

  updateVehicle(tx: Tx, id: string, data: Prisma.WmsVehicleUncheckedUpdateInput) {
    return tx.wmsVehicle.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  drivers(
    scope: WarehouseScope,
    q: { warehouseId?: string; status?: string; carrierId?: string; q?: string },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsDriver.findMany({
        where: {
          ...(q.warehouseId !== undefined
            ? { OR: [{ warehouseId: q.warehouseId }, { warehouseId: null }] }
            : scope === 'ALL'
              ? {}
              : { OR: [{ warehouseId: { in: [...scope] } }, { warehouseId: null }] }),
          ...(q.status === undefined ? {} : { status: q.status as DriverRow['status'] }),
          ...(q.carrierId === undefined ? {} : { carrierId: q.carrierId }),
          ...(q.q === undefined ? {} : { name: { contains: q.q, mode: 'insensitive' } }),
        },
        orderBy: { name: 'asc' },
        take: 500,
      }),
    );
  }

  driver(id: string, tx?: Tx) {
    return withPrismaErrors(() => (tx ?? this.db).wmsDriver.findUnique({ where: { id } }));
  }

  driversByIds(ids: readonly string[]): Promise<DriverRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsDriver.findMany({ where: { id: { in: [...new Set(ids)] } } }),
    );
  }

  createDriver(tx: Tx, data: Prisma.WmsDriverUncheckedCreateInput) {
    return tx.wmsDriver.create({ data });
  }

  updateDriver(tx: Tx, id: string, data: Prisma.WmsDriverUncheckedUpdateInput) {
    return tx.wmsDriver.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  // ── trips ──

  trip(id: string, tx?: Tx): Promise<TripRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsTrip.findUnique({ where: { id }, include: TRIP }),
    );
  }

  async lockTrip(tx: Tx, id: string): Promise<TripRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_dispatch_trips" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.trip(id, tx);
  }

  async createTrip(
    tx: Tx,
    data: Prisma.WmsTripUncheckedCreateInput,
    shipments: { shipmentId: string; seq: number; plannedKg: string | null; leg?: number }[],
  ): Promise<TripRow> {
    const t = await tx.wmsTrip.create({ data, select: { id: true } });
    if (shipments.length > 0)
      await tx.wmsTripShipment.createMany({ data: shipments.map((s) => ({ ...s, tripId: t.id })) });
    const row = await this.trip(t.id, tx);
    if (row === null) throw new Error('trip vanished');
    return row;
  }

  /** D-67 Phase 7: the restock transfers of a TRANSFER trip. */
  async addTripTransfers(tx: Tx, tripId: string, transferIds: readonly string[]): Promise<void> {
    await tx.wmsTripTransfer.createMany({
      data: transferIds.map((transferId, i) => ({ tripId, transferId, seq: i + 1 })),
    });
  }

  async addTripShipments(
    tx: Tx,
    tripId: string,
    shipments: { shipmentId: string; seq: number; plannedKg: string | null; leg?: number }[],
  ) {
    if (shipments.length > 0)
      await tx.wmsTripShipment.createMany({
        data: shipments.map((s) => ({ ...s, tripId })),
        skipDuplicates: true,
      });
  }

  async setLoadedKg(tx: Tx, tripId: string, shipmentId: string, loadedKg: string) {
    await tx.wmsTripShipment.update({
      where: { tripId_shipmentId: { tripId, shipmentId } },
      data: { loadedKg },
      select: { tripId: true },
    });
  }

  async removeTripShipment(tx: Tx, tripId: string, shipmentId: string) {
    await tx.wmsTripShipment.delete({ where: { tripId_shipmentId: { tripId, shipmentId } } });
  }

  /** D-67: new trip version for a change that does not touch the trip row (shipments), then read. */
  async touchTrip(tx: Tx, id: string): Promise<TripRow> {
    await tx.wmsTrip.update({
      where: { id },
      data: { version: { increment: 1 } },
      select: { id: true },
    });
    const row = await this.trip(id, tx);
    if (row === null) throw new Error('trip vanished');
    return row;
  }

  /** D-67: logistics eligibility flags; only a newer version is applied. No master-data version bump. */
  async applyEligibility(
    tx: Tx,
    e: {
      subjectType: 'DRIVER' | 'VEHICLE';
      subjectId: string;
      eligible: boolean;
      coldEligible: boolean;
      reasons: string[];
      version: number;
    },
  ): Promise<void> {
    const data = {
      eligible: e.eligible,
      coldEligible: e.coldEligible,
      eligibilityReasons: e.reasons,
      eligibilityVersion: e.version,
    };
    const where = { id: e.subjectId, eligibilityVersion: { lt: e.version } };
    if (e.subjectType === 'DRIVER') await tx.wmsDriver.updateMany({ where, data });
    else await tx.wmsVehicle.updateMany({ where, data });
  }

  /** D-67 resync paging (logistics projections): by id, after the last id of the previous page. */
  syncDrivers(after: string | undefined, take: number): Promise<DriverRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsDriver.findMany({
        ...(after === undefined ? {} : { where: { id: { gt: after } } }),
        orderBy: { id: 'asc' },
        take,
      }),
    );
  }

  syncVehicles(after: string | undefined, take: number): Promise<VehicleRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsVehicle.findMany({
        ...(after === undefined ? {} : { where: { id: { gt: after } } }),
        orderBy: { id: 'asc' },
        take,
      }),
    );
  }

  /** Trips still running, or created since `since` (closed history older than that is not needed). */
  syncTrips(after: string | undefined, take: number, since: Date): Promise<TripRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsTrip.findMany({
        where: {
          ...(after === undefined ? {} : { id: { gt: after } }),
          OR: [
            { status: { in: ['PLANNED', 'LOADING', 'DEPARTED'] } },
            { createdAt: { gte: since } },
          ],
        },
        include: TRIP,
        orderBy: { id: 'asc' },
        take,
      }),
    );
  }

  async updateTrip(tx: Tx | undefined, id: string, data: Prisma.WmsTripUncheckedUpdateInput) {
    await (tx ?? this.db).wmsTrip.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: { id: true },
    });
  }

  trips(
    scope: WarehouseScope,
    q: {
      warehouseId?: string;
      status?: string;
      type?: string;
      vehicleId?: string;
      q?: string;
      cursor?: string;
      limit: number;
      offset: number | null;
    },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsTrip.findMany({
        where: {
          ...scoped(scope, q.warehouseId),
          ...(q.status === undefined ? {} : { status: q.status as TripRow['status'] }),
          ...(q.type === undefined ? {} : { type: q.type as TripRow['type'] }),
          ...(q.vehicleId === undefined ? {} : { vehicleId: q.vehicleId }),
          ...(q.q === undefined ? {} : { tripNo: { contains: q.q.toUpperCase() } }),
          ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
        },
        include: TRIP,
        orderBy: { id: 'desc' },
        take: q.limit + 1,
        ...(q.offset === null ? {} : { skip: q.offset }),
      }),
    );
  }

  countTrips(scope: WarehouseScope, q: { warehouseId?: string; status?: string; type?: string }) {
    return withPrismaErrors(() =>
      this.db.wmsTrip.count({
        where: {
          ...scoped(scope, q.warehouseId),
          ...(q.status === undefined ? {} : { status: q.status as TripRow['status'] }),
          ...(q.type === undefined ? {} : { type: q.type as TripRow['type'] }),
        },
        take: 10_001,
      }),
    );
  }

  /** Trips (not cancelled) carrying some shipments. */
  tripsOfShipments(shipmentIds: readonly string[]) {
    if (shipmentIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsTrip.findMany({
        where: {
          status: { not: 'CANCELLED' },
          shipments: { some: { shipmentId: { in: [...new Set(shipmentIds)] } } },
        },
        include: TRIP,
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  activeTripOf(tx: Tx, kind: 'vehicle' | 'driver', id: string, exceptTripId?: string) {
    return tx.wmsTrip.findFirst({
      where: {
        ...(kind === 'vehicle' ? { vehicleId: id } : { driverId: id }),
        status: { in: ['PLANNED', 'LOADING', 'DEPARTED'] },
        ...(exceptTripId === undefined ? {} : { id: { not: exceptTripId } }),
      },
      select: { id: true, tripNo: true },
    });
  }

  recentWeighings(scope: WarehouseScope, warehouseId: string | undefined, limit: number) {
    return withPrismaErrors(() =>
      this.db.wmsTrip.findMany({
        where: { ...scoped(scope, warehouseId), weighedAt: { not: null } },
        orderBy: { weighedAt: 'desc' },
        take: limit,
        include: TRIP,
      }),
    );
  }

  async tripCounts(scope: WarehouseScope, warehouseId?: string) {
    const rows = await withPrismaErrors(() =>
      this.db.wmsTrip.groupBy({
        by: ['status', 'type'],
        where: scoped(scope, warehouseId),
        _count: { _all: true },
      }),
    );
    return rows.map((r) => ({ status: r.status, type: r.type, n: r._count._all }));
  }

  async avgTurnaroundMin(scope: WarehouseScope, warehouseId: string | undefined, since: Date) {
    const [r] = await this.db.$queryRaw<{ m: number | null }[]>`
      SELECT avg(EXTRACT(EPOCH FROM ("departedAt" - COALESCE("gateInAt", "loadingStartedAt"))) / 60)::float8 AS m
      FROM "warehouse_dispatch_trips"
      WHERE "departedAt" >= ${since} AND COALESCE("gateInAt", "loadingStartedAt") IS NOT NULL
        ${warehouseId !== undefined ? Prisma.sql`AND "warehouseId" = ${warehouseId}::uuid` : scope === 'ALL' ? Prisma.empty : Prisma.sql`AND "warehouseId" = ANY(${[...scope]}::uuid[])`}`;
    return r?.m == null ? null : Math.round(r.m);
  }

  // ── D-75 W11: legs, board, gate link ──

  /** Every trip leg of some shipments (any trip status, newest trip first). */
  legsOf(shipmentIds: readonly string[], tx?: Tx) {
    if (shipmentIds.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).wmsTripShipment.findMany({
      where: { shipmentId: { in: [...shipmentIds] } },
      select: {
        shipmentId: true,
        leg: true,
        trip: { select: { id: true, tripNo: true, status: true, departedAt: true } },
      },
      orderBy: { tripId: 'desc' },
    });
  }

  /** Shipment ids on trips of some statuses (board tabs; bounded). */
  async tripShipmentIds(
    scope: WarehouseScope,
    warehouseId: string | undefined,
    statuses: readonly TripRow['status'][],
  ): Promise<string[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsTripShipment.findMany({
        where: { trip: { ...scoped(scope, warehouseId), status: { in: [...statuses] } } },
        select: { shipmentId: true },
        take: 2_000,
      }),
    );
    return [...new Set(rows.map((r) => r.shipmentId))];
  }

  /** Vehicle / driver id → the trip number of its open trip (busy flags, one query). */
  async openTripNos(kind: 'vehicle' | 'driver', ids: readonly string[]) {
    if (ids.length === 0) return new Map<string, string>();
    const rows = await withPrismaErrors(() =>
      this.db.wmsTrip.findMany({
        where: {
          ...(kind === 'vehicle'
            ? { vehicleId: { in: [...ids] } }
            : { driverId: { in: [...ids] } }),
          status: { in: OPEN },
        },
        select: { vehicleId: true, driverId: true, tripNo: true },
      }),
    );
    return new Map(
      rows.map((r) => [(kind === 'vehicle' ? r.vehicleId : r.driverId) ?? '', r.tripNo]),
    );
  }

  gateLinkOfTrip(tripId: string, tx?: Tx) {
    return (tx ?? this.db).wmsTripGateEntry.findUnique({ where: { tripId } });
  }

  gateLinkOfEntry(tx: Tx, gateEntryId: string) {
    return tx.wmsTripGateEntry.findUnique({ where: { gateEntryId } });
  }

  linkGate(tx: Tx, data: { tripId: string; gateEntryId: string; linkedBy: string }) {
    return withPrismaErrors(() =>
      tx.wmsTripGateEntry.create({ data: { ...data, linkedAt: new Date() } }),
    );
  }

  /** Open STANDARD / BULK trips per status (board KPIs). */
  async openTripCounts(scope: WarehouseScope, warehouseId?: string) {
    const rows = await withPrismaErrors(() =>
      this.db.wmsTrip.groupBy({
        by: ['status'],
        where: { ...scoped(scope, warehouseId), status: { in: OPEN }, type: { not: 'TRANSFER' } },
        _count: { _all: true },
      }),
    );
    return new Map(rows.map((r) => [r.status, r._count._all]));
  }

  // ── D-75 W11.11 courier consignments ──

  consignment(id: string, tx?: Tx): Promise<ConsignmentRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsCourierConsignment.findUnique({ where: { id }, include: CONSIGNMENT }),
    );
  }

  async lockConsignment(tx: Tx, id: string): Promise<ConsignmentRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_courier_consignments" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.consignment(id, tx);
  }

  consignments(
    scope: WarehouseScope,
    q: {
      warehouseId?: string;
      status?: string;
      shipmentId?: string;
      q?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsCourierConsignment.findMany({
        where: {
          ...scoped(scope, q.warehouseId),
          ...(q.status === undefined ? {} : { status: q.status as ConsignmentRow['status'] }),
          ...(q.shipmentId === undefined ? {} : { shipmentId: q.shipmentId }),
          ...(q.q === undefined ? {} : { awbNo: { contains: q.q.toUpperCase() } }),
          ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
        },
        include: CONSIGNMENT,
        orderBy: { id: 'desc' },
        take: q.limit + 1,
      }),
    );
  }

  async createConsignment(
    tx: Tx,
    data: Prisma.WmsCourierConsignmentUncheckedCreateInput,
    pieces: { packageId: string; awbNo: string | null }[],
  ): Promise<ConsignmentRow> {
    const c = await withPrismaErrors(() =>
      tx.wmsCourierConsignment.create({ data, select: { id: true } }),
    );
    await withPrismaErrors(() =>
      tx.wmsCourierPiece.createMany({
        data: pieces.map((p) => ({ ...p, consignmentId: c.id, carrierId: data.carrierId })),
      }),
    );
    const row = await this.consignment(c.id, tx);
    if (row === null) throw new Error('consignment vanished');
    return row;
  }

  async updateConsignment(
    tx: Tx,
    id: string,
    data: Prisma.WmsCourierConsignmentUncheckedUpdateInput,
  ) {
    await tx.wmsCourierConsignment.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: { id: true },
    });
  }

  /** Shipments of these with a live (not cancelled) courier consignment. */
  couriered(tx: Tx, shipmentIds: readonly string[]) {
    return tx.wmsCourierConsignment.findMany({
      where: { shipmentId: { in: [...shipmentIds] }, status: { not: 'CANCELLED' } },
      select: { shipmentId: true, awbNo: true },
    });
  }

  activeConsignmentOf(tx: Tx, shipmentId: string) {
    return tx.wmsCourierConsignment.findFirst({
      where: { shipmentId, status: { not: 'CANCELLED' } },
      select: { id: true, awbNo: true },
    });
  }

  /** The first of some AWBs already used by this courier (master or box AWB), else null. */
  async awbTaken(tx: Tx, carrierId: string, awbs: readonly string[]): Promise<string | null> {
    const where = { carrierId, awbNo: { in: [...awbs] } };
    const master = await tx.wmsCourierConsignment.findFirst({ where, select: { awbNo: true } });
    if (master !== null) return master.awbNo;
    const box = await tx.wmsCourierPiece.findFirst({ where, select: { awbNo: true } });
    return box?.awbNo ?? null;
  }

  async scanPiece(tx: Tx, consignmentId: string, packageId: string, by: string) {
    await tx.wmsCourierPiece.update({
      where: { consignmentId_packageId: { consignmentId, packageId } },
      data: { scannedAt: new Date(), scannedBy: by },
      select: { packageId: true },
    });
  }

  // ── 3PL driver links (§2a.8) ──

  createLink(
    tx: Tx,
    data: { tripId: string; tokenHash: string; phone: string; expiresAt: Date; createdBy: string },
  ) {
    return tx.wmsDriverLink.create({ data });
  }

  linkByHash(tokenHash: string) {
    return withPrismaErrors(() => this.db.wmsDriverLink.findUnique({ where: { tokenHash } }));
  }

  activeLinks(tripId: string) {
    return withPrismaErrors(() =>
      this.db.wmsDriverLink.findMany({
        where: { tripId, revokedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  async revokeLinks(tx: Tx, tripId: string) {
    return tx.wmsDriverLink.updateMany({
      where: { tripId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async expireLinks(tx: Tx, tripId: string, at: Date) {
    await tx.wmsDriverLink.updateMany({
      where: { tripId, revokedAt: null, expiresAt: { gt: at } },
      data: { expiresAt: at },
    });
  }

  async touchLink(id: string) {
    await this.db.wmsDriverLink.update({
      where: { id },
      data: { lastUsedAt: new Date() },
      select: { id: true },
    });
  }

  // ── pings (partitioned) ──

  // ── D-67 driver app (internal routes for logistics-service) ──

  tripByNo(tripNo: string): Promise<TripRow | null> {
    return withPrismaErrors(() => this.db.wmsTrip.findUnique({ where: { tripNo }, include: TRIP }));
  }

  /** The driver's running trip and those completed since `since` (asset returns). */
  recentTripsOf(driverId: string, since: Date) {
    return withPrismaErrors(() =>
      this.db.wmsTrip.findMany({
        where: {
          driverId,
          OR: [{ status: 'DEPARTED' }, { status: 'COMPLETED', completedAt: { gte: since } }],
        },
        select: { id: true },
      }),
    );
  }

  /** The driver's trips that ran during [from, to] (pings are attributed to them). */
  runningTripsOf(tx: Tx, driverId: string, from: Date, to: Date) {
    return tx.wmsTrip.findMany({
      where: {
        driverId,
        status: { in: ['DEPARTED', 'COMPLETED'] },
        departedAt: { not: null, lte: to },
        OR: [{ completedAt: null }, { completedAt: { gte: from } }],
      },
      select: {
        id: true,
        warehouseId: true,
        status: true,
        departedAt: true,
        completedAt: true,
        lastPingAt: true,
      },
    });
  }

  /** D-67 Phase 6: every stored point of a trip (paid km). */
  /**
   * D-80 P8: completed delivery trips by (completedAt, id), each with its shipments and expenses.
   * Fuel and repair entries are left out: the vehicle type's cost per km already covers them, and
   * one fill lasts several trips.
   */
  costingTrips(since: Date, after: { at: Date; id: string } | null, limit: number) {
    return this.db.$queryRaw<CostingUnit[]>`
      SELECT t."id", t."tripNo" AS "no", t."warehouseId", t."completedAt", t."vehicleId",
             v."vehicleTypeCode", d."driverType"::text AS "driverType", e.paise::float8 AS "expensePaise",
             s.shipments
      FROM "warehouse_dispatch_trips" t
      LEFT JOIN "warehouse_dispatch_vehicles" v ON v."id" = t."vehicleId"
      LEFT JOIN "warehouse_dispatch_drivers" d ON d."id" = t."driverId"
      LEFT JOIN LATERAL (
        SELECT sum(c."amountPaise") AS paise FROM "warehouse_dispatch_trip_costs" c
        WHERE c."tripId" = t."id" AND c."status" = 'ACTIVE' AND c."type" IN ('TOLL', 'OTHER')) e ON true
      JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('shipmentId', x."id", 'orderId', x."orderId",
                 'pinCode', o."pinCode") ORDER BY ts."seq", x."id") AS shipments
        FROM "warehouse_dispatch_trip_shipments" ts
        JOIN "warehouse_shipments" x ON x."id" = ts."shipmentId"
        JOIN "warehouse_orders" o ON o."orderId" = x."orderId"
        WHERE ts."tripId" = t."id") s ON s.shipments IS NOT NULL
      WHERE t."status" = 'COMPLETED' AND t."completedAt" >= ${since}
        AND (t."completedAt", t."id") > (${after?.at ?? since}, ${after?.id ?? NIL_UUID}::uuid)
      ORDER BY t."completedAt", t."id"
      LIMIT ${limit}`;
  }

  /** D-80 P8: handed-over courier consignments by (handedOverAt, id) with the planned courier cost. */
  costingCourier(since: Date, after: { at: Date; id: string } | null, limit: number) {
    return this.db.$queryRaw<CostingUnit[]>`
      SELECT c."id", c."awbNo" AS "no", c."warehouseId", c."handedOverAt" AS "completedAt",
             NULL::uuid AS "vehicleId", NULL::text AS "vehicleTypeCode", NULL::text AS "driverType",
             x."estimatedCostPaise"::float8 AS "expensePaise", 0::float8 AS "gpsKm",
             jsonb_build_array(jsonb_build_object('shipmentId', x."id", 'orderId', x."orderId",
               'pinCode', o."pinCode")) AS shipments
      FROM "warehouse_courier_consignments" c
      JOIN "warehouse_shipments" x ON x."id" = c."shipmentId"
      JOIN "warehouse_orders" o ON o."orderId" = x."orderId"
      WHERE c."status" = 'HANDED_OVER' AND c."handedOverAt" >= ${since}
        AND (c."handedOverAt", c."id") > (${after?.at ?? since}, ${after?.id ?? NIL_UUID}::uuid)
      ORDER BY c."handedOverAt", c."id"
      LIMIT ${limit}`;
  }

  pingsOf(tripId: string) {
    return this.db.wmsTripPing.findMany({
      where: { tripId },
      select: { at: true, lat: true, lng: true, accuracyM: true },
    });
  }

  /** Many pings at once; an exact repeat (same trip + time) is ignored. */
  async addPings(
    tx: Tx,
    rows: readonly {
      tripId: string;
      at: Date;
      lat: number;
      lng: number;
      speedKmh: number | null;
      accuracyM: number | null;
    }[],
  ): Promise<number> {
    if (rows.length === 0) return 0;
    const values = rows.map(
      (r) =>
        Prisma.sql`(${r.tripId}::uuid, ${r.at}, ${r.lat}, ${r.lng}, ${r.speedKmh}, ${r.accuracyM}, 'DRIVER_APP')`,
    );
    return tx.$executeRaw`INSERT INTO "warehouse_dispatch_trip_pings" ("tripId", "at", "lat", "lng", "speedKmh", "accuracyM", "source")
      VALUES ${Prisma.join(values)} ON CONFLICT DO NOTHING`;
  }

  /** Last known position moves only forward in time (late points never move it back). */
  async advanceLastPosition(
    tx: Tx,
    tripId: string,
    p: { at: Date; lat: number; lng: number; speedKmh: number | null },
  ): Promise<void> {
    await tx.wmsTrip.updateMany({
      where: { id: tripId, OR: [{ lastPingAt: null }, { lastPingAt: { lt: p.at } }] },
      data: {
        lastPingAt: p.at,
        lastLat: p.lat.toFixed(6),
        lastLng: p.lng.toFixed(6),
        lastSpeedKmh: p.speedKmh === null ? null : p.speedKmh.toFixed(1),
      },
    });
  }

  /** The driver's answer, only for the CURRENT assignment of a running trip. */
  async applyDriverResponse(
    tx: Tx,
    e: {
      tripId: string;
      driverId: string;
      assignmentVersion: number;
      response: string;
      reason: string | null;
      at: string;
    },
  ): Promise<boolean> {
    const { count } = await tx.wmsTrip.updateMany({
      where: {
        id: e.tripId,
        driverId: e.driverId,
        assignmentVersion: e.assignmentVersion,
        status: { in: ['PLANNED', 'LOADING', 'DEPARTED'] },
      },
      data: {
        driverResponse: e.response,
        driverResponseAt: new Date(e.at),
        driverResponseReason: e.reason,
      },
    });
    return count === 1;
  }

  /**
   * Shipments on the driver's (not cancelled) trips, newest trip first, keyset by
   * (trip createdAt, shipment id). Read-only join of dispatch + fulfilment tables.
   */
  driverDeliveries(
    driverId: string,
    f: { statuses?: readonly string[]; q?: string; after?: { t: Date; s: string } },
    take: number,
  ) {
    const q = f.q === undefined ? null : `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.db.$queryRaw<
      {
        shipmentId: string;
        shipmentNo: string;
        status: string;
        cold: boolean;
        units: number;
        outForDeliveryAt: Date | null;
        deliveredAt: Date | null;
        updatedAt: Date;
        tripId: string;
        tripNo: string;
        tripCreatedAt: Date;
        customerName: string | null;
        farmName: string | null;
        village: string | null;
        district: string | null;
        boxes: number;
      }[]
    >`
      SELECT s."id" AS "shipmentId", s."shipmentNo", s."status"::text AS "status", s."coldRequired" AS "cold",
             s."unitCount" AS "units", s."outForDeliveryAt", s."deliveredAt", s."updatedAt",
             t."id" AS "tripId", t."tripNo", t."createdAt" AS "tripCreatedAt",
             o."customerName", o."farmName", o."shipTo"->>'village' AS "village", o."district",
             (SELECT count(*)::int FROM "warehouse_packages" p WHERE p."shipmentId" = s."id") AS "boxes"
        FROM "warehouse_dispatch_trip_shipments" ts
        JOIN "warehouse_dispatch_trips" t ON t."id" = ts."tripId"
        JOIN "warehouse_shipments" s ON s."id" = ts."shipmentId"
        LEFT JOIN "warehouse_orders" o ON o."orderId" = s."orderId"
       WHERE t."driverId" = ${driverId}::uuid AND t."status" <> 'CANCELLED'
         ${f.statuses === undefined ? Prisma.empty : Prisma.sql`AND s."status"::text = ANY(${[...f.statuses]})`}
         ${q === null ? Prisma.empty : Prisma.sql`AND (s."shipmentNo" ILIKE ${q} OR o."customerName" ILIKE ${q} OR o."farmName" ILIKE ${q} OR t."tripNo" ILIKE ${q})`}
         ${f.after === undefined ? Prisma.empty : Prisma.sql`AND (t."createdAt", s."id") < (${f.after.t}, ${f.after.s}::uuid)`}
       ORDER BY t."createdAt" DESC, s."id" DESC
       LIMIT ${take}`;
  }

  /** Today's counters of a driver (home tiles). */
  async driverSummary(driverId: string, from: Date, to: Date) {
    const [r] = await this.db.$queryRaw<
      { toPickUp: number; inTransit: number; delivered: number; failed: number }[]
    >`
      SELECT
        count(*) FILTER (WHERE t."status" IN ('PLANNED', 'LOADING') AND s."status" = 'READY_TO_DISPATCH')::int AS "toPickUp",
        count(*) FILTER (WHERE t."status" = 'DEPARTED' AND s."status" IN ('DISPATCHED', 'OUT_FOR_DELIVERY'))::int AS "inTransit",
        count(*) FILTER (WHERE s."status" IN ('DELIVERED', 'FULFILLED') AND s."deliveredAt" >= ${from} AND s."deliveredAt" < ${to})::int AS "delivered",
        count(*) FILTER (WHERE s."status" = 'DELIVERY_FAILED' AND s."updatedAt" >= ${from} AND s."updatedAt" < ${to})::int AS "failed"
        FROM "warehouse_dispatch_trip_shipments" ts
        JOIN "warehouse_dispatch_trips" t ON t."id" = ts."tripId"
        JOIN "warehouse_shipments" s ON s."id" = ts."shipmentId"
       WHERE t."driverId" = ${driverId}::uuid AND t."status" <> 'CANCELLED'
         AND (t."status" IN ('PLANNED', 'LOADING', 'DEPARTED') OR t."completedAt" >= ${from})`;
    return r ?? { toPickUp: 0, inTransit: 0, delivered: 0, failed: 0 };
  }

  async lastPingAt(tx: Tx, tripId: string): Promise<Date | null> {
    const [r] = await tx.$queryRaw<{ at: Date }[]>`
      SELECT "at" FROM "warehouse_dispatch_trip_pings" WHERE "tripId" = ${tripId}::uuid ORDER BY "at" DESC LIMIT 1`;
    return r?.at ?? null;
  }

  async addPing(
    tx: Tx,
    p: {
      tripId: string;
      at: Date;
      lat: number;
      lng: number;
      speedKmh: number | null;
      remainingKm: number | null;
      network: string | null;
      source: string;
      batteryPct?: number | null;
    },
  ) {
    await tx.$executeRaw`INSERT INTO "warehouse_dispatch_trip_pings" ("tripId", "at", "lat", "lng", "speedKmh", "remainingKm", "network", "source", "batteryPct")
      VALUES (${p.tripId}::uuid, ${p.at}, ${p.lat}, ${p.lng}, ${p.speedKmh}, ${p.remainingKm}, ${p.network}, ${p.source}, ${p.batteryPct ?? null})
      ON CONFLICT DO NOTHING`;
  }

  pings(tripId: string, since: Date, limit: number) {
    return this.db.$queryRaw<
      { at: Date; lat: string; lng: string; speedKmh: string | null; remainingKm: string | null }[]
    >`
      SELECT "at", "lat"::text, "lng"::text, "speedKmh"::text, "remainingKm"::text FROM "warehouse_dispatch_trip_pings"
      WHERE "tripId" = ${tripId}::uuid AND "at" >= ${since} ORDER BY "at" DESC LIMIT ${limit}`;
  }

  /** ping-retention: next months' partitions exist; partitions older than 90 days dropped. */
  async maintainPingPartitions(): Promise<{ created: string[]; dropped: string[] }> {
    const created: string[] = [];
    const dropped: string[] = [];
    const now = new Date();
    for (let i = 0; i <= 2; i += 1) {
      const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
      const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i + 1, 1));
      const name = `warehouse_dispatch_trip_pings_${from.toISOString().slice(0, 7).replace('-', '')}`;
      const exists = await this.db.$queryRaw<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM pg_class WHERE relname = ${name}`;
      if ((exists[0]?.n ?? 0) > 0) continue;
      // A row already in the default partition for that month blocks the new partition: move it.
      await this.db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "warehouse_dispatch_trip_pings" FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
      );
      created.push(name);
    }
    const old = await this.db.$queryRaw<{ name: string }[]>`
      SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = 'warehouse_dispatch_trip_pings' AND c.relname ~ '^warehouse_dispatch_trip_pings_[0-9]{6}$'`;
    const cutoff = new Date(Date.now() - 90 * 86_400_000);
    const cutoffKey = Number(
      `${String(cutoff.getUTCFullYear())}${String(cutoff.getUTCMonth() + 1).padStart(2, '0')}`,
    );
    for (const o of old) {
      const key = Number(o.name.slice(-6));
      if (key < cutoffKey) {
        await this.db.$executeRawUnsafe(`DROP TABLE IF EXISTS "${o.name}"`);
        dropped.push(o.name);
      }
    }
    await this.db.$executeRaw`DELETE FROM "warehouse_dispatch_trip_pings" WHERE "at" < ${cutoff}`;
    return { created, dropped };
  }

  /** ping-downsample: pings older than 7 days → first per 5-minute bucket per trip. */
  async downsamplePings(): Promise<number> {
    return this.db.$executeRaw`
      DELETE FROM "warehouse_dispatch_trip_pings" p
      USING (
        SELECT "tripId", "at", row_number() OVER (PARTITION BY "tripId", date_trunc('hour', "at"), floor(EXTRACT(MINUTE FROM "at") / 5) ORDER BY "at") AS rn
        FROM "warehouse_dispatch_trip_pings"
        WHERE "at" < now() - interval '7 days' AND "at" >= now() - interval '8 days'
      ) d
      WHERE p."tripId" = d."tripId" AND p."at" = d."at" AND d.rn > 1`;
  }

  // ── D-75 W18 fleet ──

  /**
   * Vehicle row lock: SHARE when a trip takes the vehicle, UPDATE when a service starts — so a
   * service start and a trip assignment never both pass (each re-reads after the other commits).
   */
  async lockVehicle(tx: Tx, id: string, mode: 'SHARE' | 'UPDATE'): Promise<VehicleRow | null> {
    if (mode === 'SHARE')
      await tx.$queryRaw`SELECT 1 FROM "warehouse_dispatch_vehicles" WHERE "id" = ${id}::uuid FOR SHARE`;
    else
      await tx.$queryRaw`SELECT 1 FROM "warehouse_dispatch_vehicles" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsVehicle.findUnique({ where: { id } });
  }

  /** Open trips (PLANNED / LOADING / DEPARTED) of some vehicles: fleet board rows. */
  openTripsOfVehicles(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsTrip.findMany({
        where: { vehicleId: { in: [...ids] }, status: { in: OPEN } },
        select: {
          id: true,
          tripNo: true,
          status: true,
          vehicleId: true,
          driverId: true,
          plannedDepartAt: true,
          etaAt: true,
        },
      }),
    );
  }

  /** Open trips that run late: departed past the ETA, or not departed past the planned time. */
  delayedTripCount(scope: WarehouseScope, warehouseId: string | undefined, now: Date) {
    return withPrismaErrors(() =>
      this.db.wmsTrip.count({
        where: {
          ...scoped(scope, warehouseId),
          OR: [
            { status: 'DEPARTED', etaAt: { lt: now } },
            { status: { in: ['PLANNED', 'LOADING'] }, plannedDepartAt: { lt: now } },
          ],
        },
      }),
    );
  }

  /** Active drivers whose default vehicle is one of these (fleet board driver column). */
  driversOfVehicles(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsDriver.findMany({
        where: { defaultVehicleId: { in: [...ids] }, status: 'ACTIVE' },
        select: { id: true, name: true, defaultVehicleId: true },
        orderBy: { name: 'asc' },
      }),
    );
  }

  async setStopOrder(tx: Tx, tripId: string, shipmentIds: readonly string[]): Promise<void> {
    for (const [i, shipmentId] of shipmentIds.entries())
      await tx.wmsTripShipment.update({
        where: { tripId_shipmentId: { tripId, shipmentId } },
        data: { seq: i + 1 },
        select: { tripId: true },
      });
  }

  // W18.10 running cost

  tripCosts(tripId: string, tx?: Tx): Promise<TripCostRow[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsTripCost.findMany({
        where: { tripId },
        orderBy: { id: 'asc' },
        take: 500,
      }),
    );
  }

  async addCosts(tx: Tx, rows: Prisma.WmsTripCostUncheckedCreateInput[]): Promise<void> {
    await tx.wmsTripCost.createMany({ data: rows });
  }

  /** ACTIVE → VOID once (the row lock of the UPDATE makes a second void see VOID → 0). */
  async voidCost(
    tx: Tx,
    tripId: string,
    id: string,
    data: { voidedAt: Date; voidedBy: string; voidReason: string },
  ): Promise<number> {
    const r = await tx.wmsTripCost.updateMany({
      where: { id, tripId, status: 'ACTIVE' },
      data: { ...data, status: 'VOID' },
    });
    return r.count;
  }

  costOf(tx: Tx, tripId: string, id: string) {
    return tx.wmsTripCost.findFirst({ where: { id, tripId } });
  }

  /** ACTIVE costs entered in [from, to) per vehicle + type, and the trips they cover. */
  async runningCost(
    scope: WarehouseScope,
    f: { warehouseId?: string; vehicleId?: string; from: Date; to: Date },
  ) {
    const where = Prisma.sql`"status" = 'ACTIVE' AND "createdAt" >= ${f.from} AND "createdAt" < ${f.to}
      ${f.warehouseId !== undefined ? Prisma.sql`AND "warehouseId" = ${f.warehouseId}::uuid` : scope === 'ALL' ? Prisma.empty : Prisma.sql`AND "warehouseId" = ANY(${[...scope]}::uuid[])`}
      ${f.vehicleId === undefined ? Prisma.empty : Prisma.sql`AND "vehicleId" = ${f.vehicleId}::uuid`}`;
    const [sums, trips] = await Promise.all([
      this.db.$queryRaw<{ vehicleId: string | null; type: string; paise: bigint }[]>`
        SELECT "vehicleId", "type"::text AS "type", sum("amountPaise")::bigint AS "paise"
        FROM "warehouse_dispatch_trip_costs" WHERE ${where}
        GROUP BY "vehicleId", "type"`,
      this.db.$queryRaw<{ vehicleId: string | null; trips: number }[]>`
        SELECT "vehicleId", count(DISTINCT "tripId")::int AS "trips"
        FROM "warehouse_dispatch_trip_costs" WHERE ${where}
        GROUP BY "vehicleId"`,
    ]);
    return { sums, trips };
  }

  // W18.11 maintenance

  createService(tx: Tx, data: Prisma.WmsVehicleServiceUncheckedCreateInput) {
    return tx.wmsVehicleService.create({ data });
  }

  service(id: string, tx?: Tx): Promise<VehicleServiceRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsVehicleService.findUnique({ where: { id } }));
  }

  async lockService(tx: Tx, id: string): Promise<VehicleServiceRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_vehicle_services" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.service(id, tx);
  }

  updateService(tx: Tx, id: string, data: Prisma.WmsVehicleServiceUncheckedUpdateInput) {
    return tx.wmsVehicleService.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  /** Keyset by (dueDate, id); shared-pool vehicles (no warehouse) are listed for every scope. */
  services(
    scope: WarehouseScope,
    f: {
      warehouseId?: string;
      status?: string;
      vehicleId?: string;
      dueBefore?: Date;
      after: [Date, string] | null;
      limit: number;
    },
  ): Promise<VehicleServiceRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsVehicleService.findMany({
        where: {
          AND: [
            f.warehouseId !== undefined
              ? { OR: [{ warehouseId: f.warehouseId }, { warehouseId: null }] }
              : scope === 'ALL'
                ? {}
                : { OR: [{ warehouseId: { in: [...scope] } }, { warehouseId: null }] },
            f.after === null
              ? {}
              : {
                  OR: [
                    { dueDate: { gt: f.after[0] } },
                    { dueDate: f.after[0], id: { gt: f.after[1] } },
                  ],
                },
          ],
          ...(f.status === undefined ? {} : { status: f.status as VehicleServiceRow['status'] }),
          ...(f.vehicleId === undefined ? {} : { vehicleId: f.vehicleId }),
          ...(f.dueBefore === undefined ? {} : { dueDate: { lte: f.dueBefore } }),
        },
        orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
        take: f.limit + 1,
      }),
    );
  }

  servicesOfVehicle(vehicleId: string, take: number): Promise<VehicleServiceRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsVehicleService.findMany({
        where: { vehicleId },
        orderBy: [{ dueDate: 'desc' }, { id: 'desc' }],
        take,
      }),
    );
  }

  /** Per vehicle: the IN_PROGRESS service and the earliest SCHEDULED one. */
  async serviceState(vehicleIds: readonly string[]) {
    if (vehicleIds.length === 0)
      return new Map<string, { inService: string | null; nextDue: Date | null }>();
    const rows = await withPrismaErrors(() =>
      this.db.wmsVehicleService.findMany({
        where: { vehicleId: { in: [...vehicleIds] }, status: { in: ['SCHEDULED', 'IN_PROGRESS'] } },
        select: { vehicleId: true, status: true, serviceNo: true, dueDate: true },
        orderBy: { dueDate: 'asc' },
        take: 2_000,
      }),
    );
    const out = new Map<string, { inService: string | null; nextDue: Date | null }>();
    for (const r of rows) {
      const cur = out.get(r.vehicleId) ?? { inService: null, nextDue: null };
      if (r.status === 'IN_PROGRESS') cur.inService = r.serviceNo;
      else cur.nextDue ??= r.dueDate;
      out.set(r.vehicleId, cur);
    }
    return out;
  }

  async serviceInProgress(tx: Tx, vehicleId: string): Promise<boolean> {
    return (await tx.wmsVehicleService.count({ where: { vehicleId, status: 'IN_PROGRESS' } })) > 0;
  }

  /** SCHEDULED services due on or before a date, at a warehouse (maintenance alerts). */
  dueServices(until: Date, take: number) {
    return withPrismaErrors(() =>
      this.db.wmsVehicleService.findMany({
        where: { status: 'SCHEDULED', dueDate: { lte: until }, warehouseId: { not: null } },
        orderBy: { dueDate: 'asc' },
        take,
      }),
    );
  }

  /** D-76 #44: active running costs entered in [gte, lt), per trip, with the trip's shipments. */
  costsByTrip(gte: Date, lt: Date) {
    return this.db.$queryRaw<
      { tripId: string; warehouseId: string; paise: number; shipmentIds: string[] }[]
    >`
      SELECT c."tripId", min(c."warehouseId"::text) AS "warehouseId", c.paise::float8 AS paise,
        array_remove(array_agg(ts."shipmentId"), NULL)::text[] AS "shipmentIds"
      FROM (
        SELECT tc."tripId", min(tc."warehouseId"::text)::uuid AS "warehouseId", sum(tc."amountPaise") AS paise
        FROM "warehouse_dispatch_trip_costs" tc
        WHERE tc."status" = 'ACTIVE' AND tc."createdAt" >= ${gte} AND tc."createdAt" < ${lt}
        GROUP BY tc."tripId"
      ) c
      LEFT JOIN "warehouse_dispatch_trip_shipments" ts ON ts."tripId" = c."tripId"
      GROUP BY c."tripId", c.paise`;
  }
}
