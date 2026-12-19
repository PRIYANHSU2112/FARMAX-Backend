import { type Tx, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { BuiltLane, LaneOverride, LanePin } from './deliveryrates.lanes.js';
import type {
  BulkRow,
  CardRow,
  CostRow,
  CourierRow,
  LaneRow,
  LaneWarehouse,
  PincodeGeoRow,
  PublishRow,
  SettingsRow,
  VehicleTypeRow,
} from './deliveryrates.types.js';

/** Version of a list that is replaced whole: the newest row (0 = empty list). */
const listVersion = (rows: readonly { updatedAt: Date }[]) =>
  Math.max(0, ...rows.map((r) => r.updatedAt.getTime()));

/** Only place that touches the logistics delivery tables (D-80). */
export class DeliveryRatesRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── Warehouse + coverage read models (inbox transaction) ──

  /** warehouse.upserted.v1: lands only when `version` is newer than the stored one. */
  async upsertWarehouse(tx: Tx, w: LaneWarehouse, version: number): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO "logistics_warehouses"
        ("warehouseId", "code", "name", "type", "status", "stateCode", "district", "pinCode",
         "latitude", "longitude", "hasColdChain", "servesAllPins", "allPinsPriority",
         "sourceVersion", "updatedAt")
      VALUES (${w.warehouseId}::uuid, ${w.code}, ${w.name}, ${w.type}, ${w.status}, ${w.stateCode},
         ${w.district}, ${w.pinCode}, ${w.lat}::numeric, ${w.lng}::numeric, ${w.hasColdChain},
         ${w.servesAllPins}, ${w.allPinsPriority}, ${version}, now())
      ON CONFLICT ("warehouseId") DO UPDATE SET
        "code" = EXCLUDED."code", "name" = EXCLUDED."name", "type" = EXCLUDED."type",
        "status" = EXCLUDED."status", "stateCode" = EXCLUDED."stateCode", "district" = EXCLUDED."district",
        "pinCode" = EXCLUDED."pinCode", "latitude" = EXCLUDED."latitude", "longitude" = EXCLUDED."longitude",
        "hasColdChain" = EXCLUDED."hasColdChain", "servesAllPins" = EXCLUDED."servesAllPins",
        "allPinsPriority" = EXCLUDED."allPinsPriority", "sourceVersion" = EXCLUDED."sourceVersion",
        "updatedAt" = now()
      WHERE "logistics_warehouses"."sourceVersion" < EXCLUDED."sourceVersion"`;
    return n > 0;
  }

  /** A discarded draft: removed with its coverage unless a newer snapshot is stored. */
  async deleteWarehouse(tx: Tx, warehouseId: string, version: number): Promise<boolean> {
    const n = await tx.$executeRaw`
      DELETE FROM "logistics_warehouses"
      WHERE "warehouseId" = ${warehouseId}::uuid AND "sourceVersion" < ${version}`;
    if (n > 0)
      await tx.$executeRaw`
        DELETE FROM "logistics_warehouse_coverage" WHERE "warehouseId" = ${warehouseId}::uuid`;
    return n > 0;
  }

  /**
   * warehouse.coverage_replaced.v1: the complete PIN list replaces the stored one when
   * `coverageVersion` is newer. The warehouse row is locked so two coverage events serialise.
   */
  async replaceCoverage(
    tx: Tx,
    warehouseId: string,
    coverageVersion: number,
    entries: readonly { pinCode: string; priority: number }[],
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<{ coverageVersion: number }[]>`
      SELECT "coverageVersion" FROM "logistics_warehouses"
      WHERE "warehouseId" = ${warehouseId}::uuid FOR UPDATE`;
    const current = rows[0];
    // The upserted event comes first; a coverage event that overtakes it is retried by the inbox.
    if (current === undefined) throw new Error(`warehouse ${warehouseId} not projected yet; retry`);
    if (current.coverageVersion >= coverageVersion) return false;
    await withPrismaErrors(async () => {
      await tx.lgxWarehouseCoverage.deleteMany({ where: { warehouseId } });
      if (entries.length > 0)
        await tx.lgxWarehouseCoverage.createMany({
          data: entries.map((e) => ({ warehouseId, pinCode: e.pinCode, priority: e.priority })),
        });
      await tx.lgxWarehouse.update({ where: { warehouseId }, data: { coverageVersion } });
    });
    return true;
  }

  // ── PIN centroids ──

  /**
   * Bulk upsert of imported centroids (≤ 1,000 rows per call). An admin correction (source ADMIN)
   * is never overwritten by a re-import. Returns the rows written.
   */
  async upsertGeoBatch(rows: readonly PincodeGeoRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    return withPrismaErrors(
      () => this.db.$executeRaw`
        INSERT INTO "logistics_pincode_geo"
          ("pinCode", "latitude", "longitude", "district", "stateCode", "source", "updatedAt")
        SELECT r."pinCode", r."lat"::numeric, r."lng"::numeric, r."district", r."stateCode", 'IMPORT', now()
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
          AS r("pinCode" text, "lat" float8, "lng" float8, "district" text, "stateCode" text)
        ON CONFLICT ("pinCode") DO UPDATE SET
          "latitude" = EXCLUDED."latitude", "longitude" = EXCLUDED."longitude",
          "district" = EXCLUDED."district", "stateCode" = EXCLUDED."stateCode", "updatedAt" = now()
        WHERE "logistics_pincode_geo"."source" = 'IMPORT'`,
    );
  }

  async geoCounts(): Promise<{ total: number; admin: number; withoutCoordinates: number }> {
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<{ total: number; admin: number; missing: number }[]>`
        SELECT COUNT(*)::int AS "total",
               (COUNT(*) FILTER (WHERE "source" = 'ADMIN'))::int AS "admin",
               (COUNT(*) FILTER (WHERE "latitude" IS NULL OR "longitude" IS NULL))::int AS "missing"
        FROM "logistics_pincode_geo"`,
    );
    const r = rows[0];
    return { total: r?.total ?? 0, admin: r?.admin ?? 0, withoutCoordinates: r?.missing ?? 0 };
  }

  /** Warehouses without coordinates (their lanes cannot be measured; reported, phase 1 gap list). */
  warehousesWithoutLocation(): Promise<{ warehouseId: string; code: string; status: string }[]> {
    return withPrismaErrors(() =>
      this.db.lgxWarehouse.findMany({
        where: { OR: [{ latitude: null }, { longitude: null }], status: { not: 'INACTIVE' } },
        select: { warehouseId: true, code: true, status: true },
        orderBy: { code: 'asc' },
      }),
    );
  }

  // ── D-80 P3 draft rate tables (admin) ──

  vehicleTypes(): Promise<VehicleTypeRow[]> {
    return withPrismaErrors(
      () =>
        this.db.lgxVehicleType.findMany({ orderBy: { code: 'asc' } }) as Promise<VehicleTypeRow[]>,
    );
  }

  vehicleType(id: string): Promise<VehicleTypeRow | null> {
    return this.db.lgxVehicleType.findUnique({ where: { id } }) as Promise<VehicleTypeRow | null>;
  }

  createVehicleType(tx: Tx, data: Prisma.LgxVehicleTypeUncheckedCreateInput) {
    return withPrismaErrors(() => tx.lgxVehicleType.create({ data }) as Promise<VehicleTypeRow>);
  }

  /** Guarded by `version` (false = someone changed it first). */
  async updateVehicleType(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.LgxVehicleTypeUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await withPrismaErrors(() =>
      tx.lgxVehicleType.updateMany({
        where: { id, version },
        data: { ...data, version: { increment: 1 } },
      }),
    );
    return count === 1;
  }

  costs(): Promise<CostRow[]> {
    return this.db.lgxVehicleTypeCost.findMany({ orderBy: { id: 'asc' } });
  }

  cost(id: string): Promise<CostRow | null> {
    return this.db.lgxVehicleTypeCost.findUnique({ where: { id } });
  }

  createCost(tx: Tx, data: Prisma.LgxVehicleTypeCostUncheckedCreateInput): Promise<CostRow> {
    return withPrismaErrors(() => tx.lgxVehicleTypeCost.create({ data }));
  }

  async updateCost(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.LgxVehicleTypeCostUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await withPrismaErrors(() =>
      tx.lgxVehicleTypeCost.updateMany({
        where: { id, version },
        data: { ...data, version: { increment: 1 } },
      }),
    );
    return count === 1;
  }

  async deleteCost(tx: Tx, id: string, version: number): Promise<boolean> {
    const { count } = await tx.lgxVehicleTypeCost.deleteMany({ where: { id, version } });
    return count === 1;
  }

  cards(): Promise<CardRow[]> {
    return this.db.lgxDeliveryRateCard.findMany({ orderBy: { id: 'asc' } }) as Promise<CardRow[]>;
  }

  card(id: string): Promise<CardRow | null> {
    return this.db.lgxDeliveryRateCard.findUnique({ where: { id } }) as Promise<CardRow | null>;
  }

  createCard(tx: Tx, data: Prisma.LgxDeliveryRateCardUncheckedCreateInput): Promise<CardRow> {
    return withPrismaErrors(() => tx.lgxDeliveryRateCard.create({ data }) as Promise<CardRow>);
  }

  async updateCard(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.LgxDeliveryRateCardUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await withPrismaErrors(() =>
      tx.lgxDeliveryRateCard.updateMany({
        where: { id, version },
        data: { ...data, version: { increment: 1 } },
      }),
    );
    return count === 1;
  }

  async deleteCard(tx: Tx, id: string, version: number): Promise<boolean> {
    const { count } = await tx.lgxDeliveryRateCard.deleteMany({ where: { id, version } });
    return count === 1;
  }

  async courier(tx?: Tx): Promise<{ version: number; zones: CourierRow[] }> {
    const zones = (await (tx ?? this.db).lgxCourierZone.findMany({
      omit: { updatedBy: true },
    })) as CourierRow[];
    return { version: listVersion(zones), zones };
  }

  async bulk(tx?: Tx): Promise<{ version: number; rows: BulkRow[] }> {
    const rows = await (tx ?? this.db).lgxBulkRate.findMany({ omit: { updatedBy: true } });
    return { version: listVersion(rows), rows };
  }

  /** Replaces of one whole list run one after another (readers are not blocked). */
  async lockCourier(tx: Tx): Promise<void> {
    await tx.$executeRaw`LOCK TABLE "logistics_courier_zones" IN EXCLUSIVE MODE`;
  }
  async lockBulk(tx: Tx): Promise<void> {
    await tx.$executeRaw`LOCK TABLE "logistics_bulk_rates" IN EXCLUSIVE MODE`;
  }

  async replaceCourier(
    tx: Tx,
    rows: readonly Omit<Prisma.LgxCourierZoneUncheckedCreateInput, 'updatedAt'>[],
  ): Promise<void> {
    await tx.lgxCourierZone.deleteMany({});
    if (rows.length > 0)
      await withPrismaErrors(() => tx.lgxCourierZone.createMany({ data: [...rows] }));
  }

  async replaceBulk(
    tx: Tx,
    rows: readonly Omit<Prisma.LgxBulkRateUncheckedCreateInput, 'updatedAt'>[],
  ): Promise<void> {
    await tx.lgxBulkRate.deleteMany({});
    if (rows.length > 0)
      await withPrismaErrors(() => tx.lgxBulkRate.createMany({ data: [...rows] }));
  }

  async settings(tx?: Tx): Promise<SettingsRow> {
    return (await (tx ?? this.db).lgxDeliverySettings.findUniqueOrThrow({
      where: { id: 1 },
      omit: { id: true },
    })) as SettingsRow;
  }

  async updateSettings(
    tx: Tx,
    version: number,
    data: Prisma.LgxDeliverySettingsUpdateManyMutationInput,
  ): Promise<boolean> {
    const { count } = await withPrismaErrors(() =>
      tx.lgxDeliverySettings.updateMany({
        where: { id: 1, version },
        data: { ...data, version: { increment: 1 } },
      }),
    );
    return count === 1;
  }

  minimums(): Promise<{ warehouseId: string; minFeePaise: number }[]> {
    return this.db.lgxWarehouseDeliveryMinimum.findMany({
      select: { warehouseId: true, minFeePaise: true },
      orderBy: { warehouseId: 'asc' },
    });
  }

  async setMinimum(tx: Tx, warehouseId: string, minFeePaise: number | null, by: string) {
    if (minFeePaise === null)
      await tx.lgxWarehouseDeliveryMinimum.deleteMany({ where: { warehouseId } });
    else
      await tx.lgxWarehouseDeliveryMinimum.upsert({
        where: { warehouseId },
        create: { warehouseId, minFeePaise, updatedBy: by },
        update: { minFeePaise, updatedBy: by },
      });
  }

  fuelPrices(take: number) {
    return this.db.lgxFuelPrice.findMany({ orderBy: { effectiveOn: 'desc' }, take });
  }

  addFuelPrice(tx: Tx, data: Prisma.LgxFuelPriceUncheckedCreateInput) {
    return withPrismaErrors(() => tx.lgxFuelPrice.create({ data }));
  }

  /** The row locked for an edit, so the audit keeps the price it really replaced. */
  async lockFuelPrice(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT "id" FROM "logistics_fuel_prices" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.lgxFuelPrice.findUnique({ where: { id } });
  }

  setFuelPrice(tx: Tx, id: string, pricePaise: number) {
    return tx.lgxFuelPrice.update({ where: { id }, data: { pricePaise } });
  }

  /** Diesel per litre in force on `day` (latest on or before it), national. */
  async fuelOn(day: Date, tx?: Tx): Promise<number | null> {
    const row = await (tx ?? this.db).lgxFuelPrice.findFirst({
      where: { area: 'ALL', effectiveOn: { lte: day } },
      orderBy: { effectiveOn: 'desc' },
      select: { pricePaise: true },
    });
    return row?.pricePaise ?? null;
  }

  // ── Publishes (maker-checker) ──

  publishes(status: string | undefined, cursor: string | undefined, take: number) {
    return this.db.lgxDeliveryRatePublish.findMany({
      where: status === undefined ? {} : { status },
      orderBy: { id: 'desc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
      omit: { snapshot: true },
    });
  }

  publish(id: string, tx?: Tx): Promise<PublishRow | null> {
    return (tx ?? this.db).lgxDeliveryRatePublish.findUnique({
      where: { id },
    }) as Promise<PublishRow | null>;
  }

  /** The live (highest) published version with its snapshot. */
  livePublish(tx: Tx): Promise<PublishRow | null> {
    return tx.lgxDeliveryRatePublish.findFirst({
      where: { status: 'PUBLISHED' },
      orderBy: { version: 'desc' },
    }) as Promise<PublishRow | null>;
  }

  /** The row locked for a decision (two approvals serialise; the second sees it decided). */
  async lockPublish(tx: Tx, id: string): Promise<PublishRow | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "logistics_delivery_rate_publishes" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return rows.length === 0 ? null : this.publish(id, tx);
  }

  /** A second PENDING request violates the partial unique index (→ 409 PUBLISH_PENDING). */
  createPublish(tx: Tx, data: Prisma.LgxDeliveryRatePublishUncheckedCreateInput) {
    return tx.lgxDeliveryRatePublish.create({ data });
  }

  async latestVersion(tx?: Tx): Promise<number> {
    const r = await (tx ?? this.db).lgxDeliveryRatePublish.aggregate({ _max: { version: true } });
    return r._max.version ?? 0;
  }

  async latestPublished(): Promise<PublishRow | null> {
    return this.db.lgxDeliveryRatePublish.findFirst({
      where: { status: 'PUBLISHED' },
      orderBy: { version: 'desc' },
    }) as Promise<PublishRow | null>;
  }

  decidePublish(tx: Tx, id: string, data: Prisma.LgxDeliveryRatePublishUncheckedUpdateInput) {
    return withPrismaErrors(() => tx.lgxDeliveryRatePublish.update({ where: { id }, data }));
  }

  // ── PIN centroid corrections ──

  geo(pinCode: string) {
    return this.db.lgxPincodeGeo.findUnique({ where: { pinCode } });
  }

  correctGeo(
    tx: Tx,
    pinCode: string,
    data: {
      latitude: number;
      longitude: number;
      district: string | null;
      stateCode: string | null;
    },
  ) {
    return tx.lgxPincodeGeo.upsert({
      where: { pinCode },
      create: { pinCode, ...data, source: 'ADMIN' },
      update: { ...data, source: 'ADMIN' },
    });
  }

  // ── Lanes ──

  /**
   * Marks warehouses as needing a lane rebuild (all when `ids` is null). The stamp is clock time
   * and only moves up, so a job enqueued for an older stamp knows a newer one supersedes it.
   */
  async markLanesDirty(
    tx: Tx,
    ids: readonly string[] | null,
  ): Promise<{ warehouseId: string; stamp: Date }[]> {
    const rows =
      ids === null
        ? await tx.$queryRaw<{ warehouseId: string; stamp: Date }[]>`
            UPDATE "logistics_warehouses"
            SET "lanesDirtyAt" = GREATEST(COALESCE("lanesDirtyAt", 'epoch'), clock_timestamp())
            RETURNING "warehouseId", "lanesDirtyAt" AS "stamp"`
        : ids.length === 0
          ? []
          : await tx.$queryRaw<{ warehouseId: string; stamp: Date }[]>`
            UPDATE "logistics_warehouses"
            SET "lanesDirtyAt" = GREATEST(COALESCE("lanesDirtyAt", 'epoch'), clock_timestamp())
            WHERE "warehouseId" = ANY(${ids}::uuid[])
            RETURNING "warehouseId", "lanesDirtyAt" AS "stamp"`;
    return rows;
  }

  /** Warehouses whose lanes include the PIN or that serve every PIN (a PIN location changed). */
  async warehousesForPin(tx: Tx, pinCode: string): Promise<string[]> {
    const rows = await tx.$queryRaw<{ warehouseId: string }[]>`
      SELECT "warehouseId" FROM "logistics_warehouses" WHERE "servesAllPins"
      UNION
      SELECT "warehouseId" FROM "logistics_warehouse_coverage" WHERE "pinCode" = ${pinCode}`;
    return rows.map((r) => r.warehouseId);
  }

  dirtyWarehouses(): Promise<{ warehouseId: string; lanesDirtyAt: Date | null }[]> {
    return this.db.lgxWarehouse.findMany({
      where: { lanesDirtyAt: { not: null } },
      select: { warehouseId: true, lanesDirtyAt: true },
    });
  }

  allWarehouseIds(): Promise<string[]> {
    return this.db.lgxWarehouse
      .findMany({ select: { warehouseId: true }, orderBy: { code: 'asc' } })
      .then((rows) => rows.map((r) => r.warehouseId));
  }

  /** The warehouse row locked for a rebuild (serialises with coverage events and other rebuilds). */
  async lockLaneWarehouse(tx: Tx, warehouseId: string) {
    const rows = await tx.$queryRaw<
      {
        lat: number | null;
        lng: number | null;
        servesAllPins: boolean;
        laneVersion: number;
        lanesDirtyAt: Date | null;
      }[]
    >`
      SELECT "latitude"::float8 AS "lat", "longitude"::float8 AS "lng", "servesAllPins",
             "laneVersion", "lanesDirtyAt"
      FROM "logistics_warehouses" WHERE "warehouseId" = ${warehouseId}::uuid FOR UPDATE`;
    return rows[0] ?? null;
  }

  /** Coverage PINs (+ every known PIN when it serves all) with their centroid and district. */
  lanePins(tx: Tx, warehouseId: string, servesAll: boolean): Promise<LanePin[]> {
    return servesAll
      ? tx.$queryRaw<LanePin[]>`
          SELECT p."pinCode", g."latitude"::float8 AS "lat", g."longitude"::float8 AS "lng", g."district"
          FROM (SELECT "pinCode" FROM "logistics_pincode_geo"
                UNION SELECT "pinCode" FROM "logistics_warehouse_coverage"
                      WHERE "warehouseId" = ${warehouseId}::uuid) p
          LEFT JOIN "logistics_pincode_geo" g ON g."pinCode" = p."pinCode"`
      : tx.$queryRaw<LanePin[]>`
          SELECT c."pinCode", g."latitude"::float8 AS "lat", g."longitude"::float8 AS "lng", g."district"
          FROM "logistics_warehouse_coverage" c
          LEFT JOIN "logistics_pincode_geo" g ON g."pinCode" = c."pinCode"
          WHERE c."warehouseId" = ${warehouseId}::uuid`;
  }

  laneOverrides(tx: Tx, warehouseId: string): Promise<LaneOverride[]> {
    return tx.$queryRaw<LaneOverride[]>`
      SELECT "pinCode", "roadKm"::float8 AS "roadKm", "deliveryDays", "outOfRoutePaise"
      FROM "logistics_lane_overrides" WHERE "warehouseId" = ${warehouseId}::uuid`;
  }

  storedLanes(tx: Tx, warehouseId: string): Promise<BuiltLane[]> {
    return tx.$queryRaw<BuiltLane[]>`
      SELECT "pinCode", "roadKm"::float8 AS "roadKm", "deliveryDays", "outOfRoutePaise", "estimated", "source"
      FROM "logistics_delivery_lanes" WHERE "warehouseId" = ${warehouseId}::uuid`;
  }

  /** Swaps the warehouse's lanes for the new set at `laneVersion`. */
  async replaceLanes(
    tx: Tx,
    warehouseId: string,
    laneVersion: number,
    lanes: readonly BuiltLane[],
  ): Promise<void> {
    await tx.$executeRaw`DELETE FROM "logistics_delivery_lanes" WHERE "warehouseId" = ${warehouseId}::uuid`;
    for (let i = 0; i < lanes.length; i += 1_000)
      await tx.$executeRaw`
        INSERT INTO "logistics_delivery_lanes"
          ("warehouseId", "pinCode", "roadKm", "deliveryDays", "outOfRoutePaise", "estimated", "source", "laneVersion")
        SELECT ${warehouseId}::uuid, r."pinCode", r."roadKm"::numeric, r."deliveryDays", r."outOfRoutePaise",
               r."estimated", r."source", ${laneVersion}
        FROM jsonb_to_recordset(${JSON.stringify(lanes.slice(i, i + 1_000))}::jsonb)
          AS r("pinCode" text, "roadKm" float8, "deliveryDays" int, "outOfRoutePaise" int,
               "estimated" boolean, "source" text)`;
    await tx.$executeRaw`
      UPDATE "logistics_warehouses" SET "laneVersion" = ${laneVersion}
      WHERE "warehouseId" = ${warehouseId}::uuid`;
  }

  /** Clears the dirty stamp only if no newer change arrived during the rebuild. */
  async clearLanesDirty(tx: Tx, warehouseId: string, stamp: Date): Promise<void> {
    await tx.$executeRaw`
      UPDATE "logistics_warehouses" SET "lanesDirtyAt" = NULL
      WHERE "warehouseId" = ${warehouseId}::uuid AND "lanesDirtyAt" <= ${stamp}`;
  }

  lanes(
    where: { warehouseId?: string; pinCode?: string; estimated?: boolean },
    cursor: { warehouseId: string; pinCode: string } | undefined,
    take: number,
  ): Promise<LaneRow[]> {
    return this.db.lgxDeliveryLane
      .findMany({
        where,
        orderBy: [{ warehouseId: 'asc' }, { pinCode: 'asc' }],
        take,
        ...(cursor === undefined ? {} : { cursor: { warehouseId_pinCode: cursor }, skip: 1 }),
      })
      .then((rows) => rows.map((r) => ({ ...r, roadKm: Number(r.roadKm) }) as LaneRow));
  }

  lane(warehouseId: string, pinCode: string): Promise<LaneRow | null> {
    return this.db.lgxDeliveryLane
      .findUnique({ where: { warehouseId_pinCode: { warehouseId, pinCode } } })
      .then((r) => (r === null ? null : ({ ...r, roadKm: Number(r.roadKm) } as LaneRow)));
  }

  override(warehouseId: string, pinCode: string) {
    return this.db.lgxLaneOverride.findUnique({
      where: { warehouseId_pinCode: { warehouseId, pinCode } },
    });
  }

  setOverride(
    tx: Tx,
    data: {
      warehouseId: string;
      pinCode: string;
      roadKm: number | null;
      deliveryDays: number | null;
      outOfRoutePaise: number | null;
      reason: string;
      updatedBy: string;
    },
  ) {
    const { warehouseId, pinCode, ...rest } = data;
    return tx.lgxLaneOverride.upsert({
      where: { warehouseId_pinCode: { warehouseId, pinCode } },
      create: data,
      update: rest,
    });
  }

  async clearOverride(tx: Tx, warehouseId: string, pinCode: string): Promise<boolean> {
    const { count } = await tx.lgxLaneOverride.deleteMany({ where: { warehouseId, pinCode } });
    return count === 1;
  }

  laneWarehouse(warehouseId: string) {
    return this.db.lgxWarehouse.findUnique({
      where: { warehouseId },
      select: { warehouseId: true, code: true, status: true, laneVersion: true },
    });
  }
}
