import type { Tx } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';
import { DH_OVER_R } from './coldchain.rules.js';

export type DeviceRow = Prisma.WmsColdDeviceGetPayload<object>;
export type ExcursionRow = Prisma.WmsColdExcursionGetPayload<object>;
export type AlarmPolicyRow = Prisma.WmsColdAlarmPolicyGetPayload<object>;
export type StabilityRow = Prisma.WmsStabilityPolicyGetPayload<object>;
export interface Inserted {
  deviceId: string;
  at: Date;
  tempC: number;
}

const whIn = (scope: WarehouseScope, warehouseId?: string) =>
  warehouseId !== undefined ? { warehouseId } : scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } };
const before = (cursor: string | undefined) => (cursor === undefined ? {} : { id: { lt: cursor } });
const OPEN_EXC = ['OPEN', 'RECOVERED', 'UNDER_INVESTIGATION'] as const;

/** D-77 W10 cold-chain tables (`warehouse_cold_*`, `warehouse_stability_policies`, `warehouse_batch_exposures`). */
export class ColdchainRepository {
  private readonly db: Cradle['db'];
  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── devices + gateway keys ──

  devices(scope: WarehouseScope, q: { warehouseId?: string; zoneId?: string; kind?: string; status?: string; cursor?: string; limit: number }) {
    return this.db.wmsColdDevice.findMany({
      where: {
        ...whIn(scope, q.warehouseId),
        ...(q.zoneId === undefined ? {} : { zoneId: q.zoneId }),
        ...(q.kind === undefined ? {} : { kind: q.kind as 'SENSOR' }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...before(q.cursor),
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
  }
  /** Active sensors of rooms (dashboard / sweep). */
  sensors(warehouseIds?: readonly string[]) {
    return this.db.wmsColdDevice.findMany({
      where: { kind: 'SENSOR', status: 'ACTIVE', ...(warehouseIds === undefined ? {} : { warehouseId: { in: [...warehouseIds] } }) },
    });
  }
  /** Every device of a warehouse, retired too (calibrations, register). */
  devicesOf(warehouseId: string) {
    return this.db.wmsColdDevice.findMany({
      where: { warehouseId },
      select: { id: true, kind: true, code: true, model: true, status: true, calibratedUntil: true },
      orderBy: { code: 'asc' },
    });
  }
  device(id: string, tx?: Tx) {
    return (tx ?? this.db).wmsColdDevice.findUnique({ where: { id } });
  }
  async lockDevice(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_cold_devices" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsColdDevice.findUnique({ where: { id } });
  }
  /** Sensors of a gateway by code (ingest). */
  gatewaySensors(gatewayId: string, codes: readonly string[]) {
    return this.db.wmsColdDevice.findMany({
      where: { gatewayId, code: { in: [...codes] }, status: 'ACTIVE', kind: 'SENSOR' },
      select: { id: true, code: true },
    });
  }
  createDevice(tx: Tx, data: Prisma.WmsColdDeviceUncheckedCreateInput) {
    return tx.wmsColdDevice.create({ data });
  }
  updateDevice(tx: Tx, id: string, data: Prisma.WmsColdDeviceUncheckedUpdateInput) {
    return tx.wmsColdDevice.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }
  createKey(tx: Tx, data: Prisma.WmsColdGatewayKeyUncheckedCreateInput) {
    return tx.wmsColdGatewayKey.create({ data });
  }
  keyByKid(kid: string) {
    return this.db.wmsColdGatewayKey.findUnique({ where: { kid } });
  }
  keys(gatewayId: string) {
    return this.db.wmsColdGatewayKey.findMany({
      where: { gatewayId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, kid: true, createdBy: true, createdAt: true, revokedAt: true, revokedBy: true, lastUsedAt: true },
    });
  }
  revokeKey(tx: Tx, kid: string, by: string) {
    return tx.wmsColdGatewayKey.updateMany({ where: { kid, revokedAt: null }, data: { revokedAt: new Date(), revokedBy: by } });
  }
  /** Last-used stamp, at most once a minute per key (no write per batch). */
  touchKey(kid: string) {
    return this.db.$executeRaw`UPDATE "warehouse_cold_gateway_keys" SET "lastUsedAt" = now() AT TIME ZONE 'UTC'
      WHERE "kid" = ${kid} AND ("lastUsedAt" IS NULL OR "lastUsedAt" < (now() AT TIME ZONE 'UTC') - interval '1 minute')`;
  }

  // ── readings ──

  /**
   * One statement: insert the readings (a replayed (device, at) is skipped) and add ONLY the rows
   * actually inserted to the hourly rollup, so a retried batch adds nothing to counts or MKT.
   */
  async ingest(
    rows: readonly { deviceId: string; at: string; tempC: number; humidity: number | null }[],
    source: 'GATEWAY' | 'MANUAL',
    by: { userId: string | null; reason: string | null },
    tx?: Tx,
  ): Promise<Inserted[]> {
    if (rows.length === 0) return [];
    const out = await (tx ?? this.db).$queryRaw<{ deviceId: string; at: Date; tempC: number }[]>`
      WITH src AS (
        SELECT * FROM unnest(${rows.map((r) => r.deviceId)}::uuid[], ${rows.map((r) => r.at)}::text[],
          ${rows.map((r) => r.tempC.toFixed(2))}::text[], ${rows.map((r) => (r.humidity === null ? null : r.humidity.toFixed(2)))}::text[])
          AS s("deviceId", "at", "tempC", "humidity")
      ), ins AS (
        INSERT INTO "warehouse_cold_readings" ("deviceId", "at", "tempC", "humidity", "source", "enteredBy", "reason", "receivedAt")
        SELECT "deviceId", "at"::timestamp(3), "tempC"::numeric(5,2), "humidity"::numeric(5,2), ${source},
          ${by.userId}::uuid, ${by.reason}, now() AT TIME ZONE 'UTC' FROM src
        ON CONFLICT ("deviceId", "at") DO NOTHING
        RETURNING "deviceId", "at", "tempC"
      ), roll AS (
        INSERT INTO "warehouse_cold_reading_hours" ("deviceId", "hour", "minC", "maxC", "sumC", "count", "arrSum")
        SELECT "deviceId", date_trunc('hour', "at"), min("tempC"), max("tempC"), sum("tempC"), count(*)::int,
          sum(exp(-${DH_OVER_R}::float8 / ("tempC"::float8 + 273.15)))
        FROM ins GROUP BY 1, 2
        ON CONFLICT ("deviceId", "hour") DO UPDATE SET
          "minC" = LEAST("warehouse_cold_reading_hours"."minC", EXCLUDED."minC"),
          "maxC" = GREATEST("warehouse_cold_reading_hours"."maxC", EXCLUDED."maxC"),
          "sumC" = "warehouse_cold_reading_hours"."sumC" + EXCLUDED."sumC",
          "count" = "warehouse_cold_reading_hours"."count" + EXCLUDED."count",
          "arrSum" = "warehouse_cold_reading_hours"."arrSum" + EXCLUDED."arrSum"
        RETURNING 1
      )
      SELECT "deviceId", "at", "tempC"::float8 AS "tempC" FROM ins ORDER BY "deviceId", "at"`;
    return out;
  }

  /** Latest reading of each device (only moves forward). */
  setLast(tx: Tx, deviceId: string, at: Date, tempC: number) {
    return tx.$executeRaw`UPDATE "warehouse_cold_devices" SET "lastReadingAt" = ${at}, "lastTempC" = ${tempC.toFixed(2)}::numeric,
      "offlineSince" = NULL WHERE "id" = ${deviceId}::uuid AND ("lastReadingAt" IS NULL OR "lastReadingAt" < ${at})`;
  }

  /** Keyset (at, deviceId) newest first: sensors sharing a timestamp are never skipped between pages. */
  readings(deviceIds: readonly string[], from: Date, to: Date, cursor: { at: Date; deviceId: string } | null, limit: number) {
    return this.db.wmsColdReading.findMany({
      where: {
        deviceId: { in: [...deviceIds] },
        at: { gte: from, lt: to },
        ...(cursor === null ? {} : { OR: [{ at: { lt: cursor.at } }, { at: cursor.at, deviceId: { lt: cursor.deviceId } }] }),
      },
      orderBy: [{ at: 'desc' }, { deviceId: 'desc' }],
      take: limit + 1,
    });
  }
  /** Raw series for the 6 h chart. */
  /** D-78 C22: the newest humidity reading of each sensor since `since`. */
  async latestHumidity(deviceIds: readonly string[], since: Date): Promise<Map<string, number>> {
    if (deviceIds.length === 0) return new Map();
    const rows = await this.db.$queryRaw<{ deviceId: string; humidity: number }[]>`
      SELECT DISTINCT ON ("deviceId") "deviceId", "humidity"::float8 AS "humidity"
      FROM "warehouse_cold_readings"
      WHERE "deviceId" = ANY(${[...deviceIds]}::uuid[]) AND "at" >= ${since} AND "humidity" IS NOT NULL
      ORDER BY "deviceId", "at" DESC`;
    return new Map(rows.map((r) => [r.deviceId, r.humidity]));
  }

  series(deviceIds: readonly string[], from: Date) {
    return this.db.wmsColdReading.findMany({
      where: { deviceId: { in: [...deviceIds] }, at: { gte: from } },
      orderBy: { at: 'asc' },
      select: { deviceId: true, at: true, tempC: true, humidity: true },
      take: 20_000,
    });
  }
  hours(deviceIds: readonly string[], from: Date, to: Date) {
    return this.db.wmsColdReadingHour.findMany({
      where: { deviceId: { in: [...deviceIds] }, hour: { gte: from, lt: to } },
      orderBy: { hour: 'asc' },
    });
  }
  /** Readings in a window for the CSV export (batches of `limit` after `after`). */
  exportBatch(deviceIds: readonly string[], from: Date, to: Date, after: { at: Date; deviceId: string } | null, limit: number) {
    return this.db.wmsColdReading.findMany({
      where: {
        deviceId: { in: [...deviceIds] },
        at: { gte: from, lt: to },
        ...(after === null ? {} : { OR: [{ at: { gt: after.at } }, { at: after.at, deviceId: { gt: after.deviceId } }] }),
      },
      orderBy: [{ at: 'asc' }, { deviceId: 'asc' }],
      take: limit,
    });
  }
  /** ping-retention: next months' partitions exist (readings are kept: GDP record). */
  async maintainPartitions(): Promise<string[]> {
    const created: string[] = [];
    const now = new Date();
    for (let i = 0; i <= 2; i += 1) {
      const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
      const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i + 1, 1));
      const name = `warehouse_cold_readings_${from.toISOString().slice(0, 7).replace('-', '')}`;
      const [hit] = await this.db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_class WHERE relname = ${name}`;
      if ((hit?.n ?? 0) > 0) continue;
      await this.db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "warehouse_cold_readings" FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
      );
      created.push(name);
    }
    return created;
  }

  // ── excursions ──

  async lockOpen(tx: Tx, deviceId: string) {
    const [r] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "warehouse_cold_excursions"
      WHERE "deviceId" = ${deviceId}::uuid AND "status" = 'OPEN' FOR UPDATE`;
    return r === undefined ? null : tx.wmsColdExcursion.findUnique({ where: { id: r.id } });
  }
  async lockExcursion(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_cold_excursions" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsColdExcursion.findUnique({ where: { id } });
  }
  excursion(id: string) {
    return this.db.wmsColdExcursion.findUnique({ where: { id } });
  }
  createExcursion(tx: Tx, data: Prisma.WmsColdExcursionUncheckedCreateInput) {
    return tx.wmsColdExcursion.create({ data });
  }
  updateExcursion(tx: Tx, id: string, data: Prisma.WmsColdExcursionUncheckedUpdateInput) {
    return tx.wmsColdExcursion.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }
  excursions(scope: WarehouseScope, q: { warehouseId?: string; status?: string; zoneId?: string; deviceId?: string; cursor?: string; limit: number }) {
    return this.db.wmsColdExcursion.findMany({
      where: {
        ...whIn(scope, q.warehouseId),
        ...(q.status === undefined ? {} : q.status === 'ACTIVE' ? { status: { in: [...OPEN_EXC] } } : { status: q.status as 'OPEN' }),
        ...(q.zoneId === undefined ? {} : { zoneId: q.zoneId }),
        ...(q.deviceId === undefined ? {} : { deviceId: q.deviceId }),
        ...before(q.cursor),
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
  }
  openIds() {
    return this.db.wmsColdExcursion.findMany({ where: { status: 'OPEN' }, select: { id: true }, take: 500 });
  }
  excursionsIn(deviceIds: readonly string[], from: Date, to: Date) {
    return this.db.wmsColdExcursion.findMany({
      where: { deviceId: { in: [...deviceIds] }, startedAt: { lt: to }, OR: [{ endedAt: null }, { endedAt: { gte: from } }] },
      orderBy: { startedAt: 'asc' },
      take: 500,
    });
  }

  // ── policies (alarm + stability) ──

  alarmPolicies(q: { scopeKey?: string; status?: string; cursor?: string; limit: number }) {
    return this.db.wmsColdAlarmPolicy.findMany({
      where: {
        ...(q.scopeKey === undefined ? {} : { scopeKey: q.scopeKey }),
        ...(q.status === undefined ? {} : { status: q.status as 'DRAFT' }),
        ...before(q.cursor),
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
  }
  alarmPolicy(id: string, tx?: Tx) {
    return (tx ?? this.db).wmsColdAlarmPolicy.findUnique({ where: { id } });
  }
  /** ACTIVE alarm policies of these scopes ('ALL' and / or zone ids). */
  activeAlarm(scopeKeys: readonly string[], tx?: Tx) {
    return (tx ?? this.db).wmsColdAlarmPolicy.findMany({ where: { scopeKey: { in: [...scopeKeys] }, status: 'ACTIVE' } });
  }
  async lockAlarm(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_cold_alarm_policies" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsColdAlarmPolicy.findUnique({ where: { id } });
  }
  createAlarm(tx: Tx, data: Prisma.WmsColdAlarmPolicyUncheckedCreateInput) {
    return tx.wmsColdAlarmPolicy.create({ data });
  }
  updateAlarm(tx: Tx, id: string, data: Prisma.WmsColdAlarmPolicyUncheckedUpdateInput) {
    return tx.wmsColdAlarmPolicy.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }
  /** The ACTIVE one of a scope, locked (activation supersedes it). */
  async lockActiveAlarm(tx: Tx, scopeKey: string) {
    const [r] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "warehouse_cold_alarm_policies"
      WHERE "scopeKey" = ${scopeKey} AND "status" = 'ACTIVE' FOR UPDATE`;
    return r?.id ?? null;
  }
  stabilityPolicies(q: { scopeKey?: string; status?: string; cursor?: string; limit: number }) {
    return this.db.wmsStabilityPolicy.findMany({
      where: {
        ...(q.scopeKey === undefined ? {} : { scopeKey: q.scopeKey }),
        ...(q.status === undefined ? {} : { status: q.status as 'DRAFT' }),
        ...before(q.cursor),
      },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
  }
  stability(id: string) {
    return this.db.wmsStabilityPolicy.findUnique({ where: { id } });
  }
  activeStability(scopeKeys: readonly string[]) {
    return this.db.wmsStabilityPolicy.findMany({ where: { scopeKey: { in: [...scopeKeys] }, status: 'ACTIVE' } });
  }
  async lockStability(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_stability_policies" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsStabilityPolicy.findUnique({ where: { id } });
  }
  async lockActiveStability(tx: Tx, scopeKey: string) {
    const [r] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "warehouse_stability_policies"
      WHERE "scopeKey" = ${scopeKey} AND "status" = 'ACTIVE' FOR UPDATE`;
    return r?.id ?? null;
  }
  createStability(tx: Tx, data: Prisma.WmsStabilityPolicyUncheckedCreateInput) {
    return tx.wmsStabilityPolicy.create({ data });
  }
  updateStability(tx: Tx, id: string, data: Prisma.WmsStabilityPolicyUncheckedUpdateInput) {
    return tx.wmsStabilityPolicy.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  // ── qualifications, calibrations ──

  createQualification(tx: Tx, data: Prisma.WmsColdQualificationUncheckedCreateInput) {
    return tx.wmsColdQualification.create({ data });
  }
  qualifications(scope: WarehouseScope, q: { warehouseId?: string; zoneId?: string; cursor?: string; limit: number }) {
    return this.db.wmsColdQualification.findMany({
      where: { ...whIn(scope, q.warehouseId), ...(q.zoneId === undefined ? {} : { zoneId: q.zoneId }), ...before(q.cursor) },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
  }
  createCalibration(tx: Tx, data: Prisma.WmsColdCalibrationUncheckedCreateInput) {
    return tx.wmsColdCalibration.create({ data });
  }
  calibrations(deviceIds: readonly string[], q: { cursor?: string; limit: number }) {
    return this.db.wmsColdCalibration.findMany({
      where: { deviceId: { in: [...deviceIds] }, ...before(q.cursor) },
      orderBy: { id: 'desc' },
      take: q.limit + 1,
    });
  }
  /** Calendar: qualifications and sensor calibrations whose validity ends in [from, to]. */
  dueIn(scope: WarehouseScope, from: Date, to: Date, warehouseId?: string) {
    return Promise.all([
      this.db.wmsColdQualification.findMany({
        where: { ...whIn(scope, warehouseId), validUntil: { gte: from, lte: to } },
        orderBy: { validUntil: 'asc' },
        take: 500,
      }),
      this.db.wmsColdDevice.findMany({
        where: { ...whIn(scope, warehouseId), status: 'ACTIVE', calibratedUntil: { gte: from, lte: to } },
        orderBy: { calibratedUntil: 'asc' },
        take: 500,
      }),
    ]);
  }

  // ── exposure ──

  addExposures(tx: Tx, rows: Prisma.WmsBatchExposureCreateManyInput[]) {
    return rows.length === 0 ? Promise.resolve({ count: 0 }) : tx.wmsBatchExposure.createMany({ data: rows, skipDuplicates: true });
  }
  exposures(batchId: string) {
    return this.db.wmsBatchExposure.findMany({ where: { batchId }, orderBy: { at: 'asc' }, take: 500 });
  }
  /** MKT inputs of one device over a window, from the hourly rollup. */
  async window(tx: Tx, deviceId: string, from: Date, to: Date) {
    const [r] = await tx.$queryRaw<{ arr: number | null; n: number }[]>`
      SELECT sum("arrSum") AS arr, coalesce(sum("count"), 0)::int AS n FROM "warehouse_cold_reading_hours"
      WHERE "deviceId" = ${deviceId}::uuid AND "hour" >= date_trunc('hour', ${from}::timestamp) AND "hour" <= ${to}`;
    return { arrSum: r?.arr ?? 0, readings: r?.n ?? 0 };
  }

  // ── dashboard ──

  async counts(scope: WarehouseScope, warehouseId?: string) {
    const where = whIn(scope, warehouseId);
    const [open, recovered, investigating] = await Promise.all(
      (['OPEN', 'RECOVERED', 'UNDER_INVESTIGATION'] as const).map((status) => this.db.wmsColdExcursion.count({ where: { ...where, status } })),
    );
    return { open: open ?? 0, recovered: recovered ?? 0, investigating: investigating ?? 0 };
  }
  openExcursions(warehouseIds: readonly string[] | 'ALL') {
    return this.db.wmsColdExcursion.findMany({
      where: { status: 'OPEN', ...(warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...warehouseIds] } }) },
      take: 200,
    });
  }
  /** Offline sweep: active sensors silent for longer than their limit (marked once). */
  markOffline(deviceId: string, since: Date) {
    return this.db.wmsColdDevice.updateMany({ where: { id: deviceId, offlineSince: null }, data: { offlineSince: since } });
  }

  /** D-78 N24: devices in scope and their newest reading. */
  async gatewayHealth(warehouseIds: 'ALL' | readonly string[]): Promise<{ devices: number; lastReadingAt: Date | null }> {
    const r = await this.db.wmsColdDevice.aggregate({
      where: warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...warehouseIds] } },
      _count: { _all: true },
      _max: { lastReadingAt: true },
    });
    return { devices: r._count._all, lastReadingAt: r._max.lastReadingAt };
  }
}
