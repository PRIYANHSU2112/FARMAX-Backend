import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { WarehouseScope } from '../../middleware/access.js';

const inScope = (col: string, scope: WarehouseScope, warehouseId?: string): Prisma.Sql => {
  if (warehouseId !== undefined) return Prisma.sql`AND ${Prisma.raw(col)} = ${warehouseId}::uuid`;
  return scope === 'ALL'
    ? Prisma.empty
    : Prisma.sql`AND ${Prisma.raw(col)} = ANY(${[...scope]}::uuid[])`;
};
const whIn = (scope: WarehouseScope, warehouseId?: string) =>
  warehouseId !== undefined
    ? { warehouseId }
    : scope === 'ALL'
      ? {}
      : { warehouseId: { in: [...scope] } };

export type ShortPickRow = Prisma.WmsShortPickGetPayload<object>;
export type WaveRow = Prisma.WmsPickBatchGetPayload<object>;
export type ContainerRow = Prisma.WmsPickContainerGetPayload<object>;
export type SlotRow = Prisma.WmsPickContainerSlotGetPayload<object>;

export interface ScanInsert {
  warehouseId: string;
  stage: 'PICK' | 'PACK' | 'LOAD';
  result: string;
  code: string;
  binCode?: string | null;
  qty?: number;
  shipmentId?: string | null;
  allocationId?: string | null;
  pickBatchId?: string | null;
  packageId?: string | null;
  tripId?: string | null;
  userId?: string | null;
  detail?: Record<string, unknown> | null;
}

export interface WaveMember {
  taskId: string;
  taskNo: string;
  taskStatus: string;
  assigneeUserId: string | null;
  shipmentId: string;
  shipmentNo: string;
  orderNo: string | null;
  customerName: string | null;
  status: string;
  priority: string;
  holdActive: boolean;
  coldRequired: boolean;
  slaDueAt: Date | null;
  routeId: string | null;
  lineCount: number;
  unitCount: number;
  picked: number;
}

/**
 * D-75 P2 picking tables (fulfilment feature): scan log (partitioned), short picks, waves (pick
 * batches with a method), wave zones, picking carts / put-walls and their slots.
 */
export class FulfilmentPickingRepository {
  private readonly db: Cradle['db'];

  constructor(deps: Pick<Cradle, 'db'>) {
    this.db = deps.db;
  }

  // ── scan log ──

  /** One scan row; `tx` null = its own statement (a refused scan, after the rollback). */
  async logScan(tx: Tx | null, r: ScanInsert): Promise<void> {
    await (tx ?? this.db).$executeRaw`INSERT INTO "warehouse_scan_logs"
      ("id", "at", "warehouseId", "stage", "result", "code", "binCode", "qty", "shipmentId", "allocationId",
       "pickBatchId", "packageId", "tripId", "userId", "detail")
      VALUES (${uuidv7()}::uuid, ${new Date()}, ${r.warehouseId}::uuid, ${r.stage}::"WmsScanStage", ${r.result.slice(0, 20)},
        ${r.code.slice(0, 120)}, ${r.binCode?.slice(0, 60) ?? null}, ${r.qty ?? 0}, ${r.shipmentId ?? null}::uuid,
        ${r.allocationId ?? null}::uuid, ${r.pickBatchId ?? null}::uuid, ${r.packageId ?? null}::uuid,
        ${r.tripId ?? null}::uuid, ${r.userId ?? null}::uuid,
        ${r.detail === undefined || r.detail === null ? null : JSON.stringify(r.detail)}::jsonb)`;
  }

  recentScans(
    scope: WarehouseScope,
    q: { warehouseId?: string; stage?: string; before?: [Date, string]; limit: number },
  ) {
    return this.db.$queryRaw<
      {
        id: string;
        at: Date;
        warehouseId: string;
        stage: string;
        result: string;
        code: string;
        binCode: string | null;
        qty: number;
        shipmentId: string | null;
        userId: string | null;
      }[]
    >`SELECT "id"::text AS id, "at", "warehouseId"::text AS "warehouseId", "stage"::text AS stage, "result", "code",
        "binCode", "qty", "shipmentId"::text AS "shipmentId", "userId"::text AS "userId"
      FROM "warehouse_scan_logs" WHERE true ${inScope('"warehouseId"', scope, q.warehouseId)}
        ${q.stage === undefined ? Prisma.empty : Prisma.sql`AND "stage"::text = ${q.stage}`}
        ${q.before === undefined ? Prisma.empty : Prisma.sql`AND ("at", "id") < (${q.before[0]}, ${q.before[1]}::uuid)`}
      ORDER BY "at" DESC, "id" DESC LIMIT ${q.limit + 1}`;
  }

  /** ping-retention: next months' scan-log partitions exist; months older than 6 dropped. */
  async maintainScanPartitions(): Promise<{ created: string[]; dropped: string[] }> {
    const created: string[] = [];
    const dropped: string[] = [];
    const now = new Date();
    for (let i = 0; i <= 2; i += 1) {
      const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
      const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i + 1, 1));
      const name = `warehouse_scan_logs_${from.toISOString().slice(0, 7).replace('-', '')}`;
      const [hit] = await this.db.$queryRaw<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM pg_class WHERE relname = ${name}`;
      if ((hit?.n ?? 0) > 0) continue;
      await this.db.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "${name}" PARTITION OF "warehouse_scan_logs" FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
      );
      created.push(name);
    }
    const old = await this.db.$queryRaw<{ name: string }[]>`
      SELECT c.relname AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
      WHERE p.relname = 'warehouse_scan_logs' AND c.relname ~ '^warehouse_scan_logs_[0-9]{6}$'`;
    const cut = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 6, 1));
    const cutKey = cut.getUTCFullYear() * 100 + cut.getUTCMonth() + 1;
    for (const o of old)
      if (Number(o.name.slice(-6)) < cutKey) {
        await this.db.$executeRawUnsafe(`DROP TABLE IF EXISTS "${o.name}"`);
        dropped.push(o.name);
      }
    await this.db.$executeRaw`DELETE FROM "warehouse_scan_logs" WHERE "at" < ${cut}`;
    return { created, dropped };
  }

  // ── short picks ──

  createShortPick(tx: Tx, data: Prisma.WmsShortPickUncheckedCreateInput): Promise<ShortPickRow> {
    return withPrismaErrors(() => tx.wmsShortPick.create({ data }));
  }

  shortPick(id: string, tx?: Tx): Promise<ShortPickRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsShortPick.findUnique({ where: { id } }));
  }

  async lockShortPick(tx: Tx, id: string): Promise<ShortPickRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_short_picks" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.shortPick(id, tx);
  }

  updateShortPick(
    tx: Tx,
    id: string,
    data: Prisma.WmsShortPickUncheckedUpdateInput,
  ): Promise<ShortPickRow> {
    return tx.wmsShortPick.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  shortPicks(
    scope: WarehouseScope,
    f: {
      warehouseId?: string;
      status?: string;
      shipmentId?: string;
      after: [string, string] | null;
      limit: number;
    },
  ): Promise<ShortPickRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsShortPick.findMany({
        where: {
          ...whIn(scope, f.warehouseId),
          ...(f.status === undefined || f.status === 'all'
            ? {}
            : { status: f.status as ShortPickRow['status'] }),
          ...(f.shipmentId === undefined ? {} : { shipmentId: f.shipmentId }),
          ...(f.after === null
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(f.after[0]) } },
                  { createdAt: new Date(f.after[0]), id: { lt: f.after[1] } },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: f.limit + 1,
      }),
    );
  }

  async countShortPicks(
    scope: WarehouseScope,
    warehouseId: string | undefined,
    status: 'OPEN',
  ): Promise<number> {
    return this.db.wmsShortPick.count({ where: { ...whIn(scope, warehouseId), status } });
  }

  async openShortPickOf(tx: Tx, shipmentId: string): Promise<boolean> {
    return (await tx.wmsShortPick.count({ where: { shipmentId, status: 'OPEN' } })) > 0;
  }

  async openShortageOf(tx: Tx, shipmentId: string): Promise<boolean> {
    return (
      (await tx.wmsException.count({
        where: {
          shipmentId,
          type: 'SHORTAGE',
          status: { in: ['OPEN', 'IN_REVIEW', 'PENDING_APPROVAL'] },
        },
      })) > 0
    );
  }

  // ── allocations (fulfilment's own table) ──

  async lockAllocation(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_lot_allocations" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsLotAllocation.findUnique({ where: { id } });
  }

  /** Allocations still on the floor (ALLOCATED / PICKED) of some shipments. */
  openAllocations(shipmentIds: readonly string[], tx?: Tx) {
    if (shipmentIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsLotAllocation.findMany({
        where: {
          shipmentId: { in: [...new Set(shipmentIds)] },
          status: { in: ['ALLOCATED', 'PICKED'] },
        },
        orderBy: [{ shipmentId: 'asc' }, { lineNo: 'asc' }],
      }),
    );
  }

  /** 06.02 by zone: open (unpicked) allocation lines per bin and shipment. */
  openByBin(scope: WarehouseScope, warehouseId?: string) {
    return this.db.$queryRaw<
      { binId: string | null; shipmentId: string; lines: number; units: number }[]
    >`
      SELECT a."binId"::text AS "binId", a."shipmentId"::text AS "shipmentId", count(*)::int AS lines,
        sum(a."qty" - a."pickedQty")::int AS units
      FROM "warehouse_lot_allocations" a
      WHERE a."status" = 'ALLOCATED' ${inScope('a."warehouseId"', scope, warehouseId)}
      GROUP BY a."binId", a."shipmentId" LIMIT 5000`;
  }

  async openShortPickOfAllocation(tx: Tx, allocationId: string): Promise<boolean> {
    return (await tx.wmsShortPick.count({ where: { allocationId, status: 'OPEN' } })) > 0;
  }

  /** Zones (as bin ids) of the open allocations of some shipments. */
  binsOfShipments(shipmentIds: readonly string[]) {
    if (shipmentIds.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw<{ shipmentId: string; binId: string }[]>`
      SELECT DISTINCT a."shipmentId"::text AS "shipmentId", a."binId"::text AS "binId" FROM "warehouse_lot_allocations" a
      WHERE a."shipmentId" = ANY(${[...new Set(shipmentIds)]}::uuid[]) AND a."status" = 'ALLOCATED' AND a."binId" IS NOT NULL`;
  }

  // ── waves ──

  async waveStatus(tx: Tx | null, id: string): Promise<string | null> {
    const w = await (tx ?? this.db).wmsPickBatch.findUnique({
      where: { id },
      select: { status: true, method: true },
    });
    if (w === null) return null;
    return w.method === null ? null : w.status;
  }

  /** The wave (pick batch with a method) of a shipment's latest wave task. */
  async waveOf(shipmentId: string): Promise<string | null> {
    const [r] = await this.db.$queryRaw<{ id: string }[]>`
      SELECT t."pickBatchId"::text AS id FROM "warehouse_tasks" t JOIN "warehouse_pick_batches" b ON b."id" = t."pickBatchId"
      WHERE t."shipmentId" = ${shipmentId}::uuid AND b."method" IS NOT NULL ORDER BY t."createdAt" DESC LIMIT 1`;
    return r?.id ?? null;
  }

  wave(id: string, tx?: Tx): Promise<WaveRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsPickBatch.findUnique({ where: { id } }));
  }

  async lockWave(tx: Tx, id: string): Promise<WaveRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_pick_batches" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.wave(id, tx);
  }

  createWave(tx: Tx, data: Prisma.WmsPickBatchUncheckedCreateInput): Promise<WaveRow> {
    return tx.wmsPickBatch.create({ data });
  }

  updateWave(tx: Tx, id: string, data: Prisma.WmsPickBatchUncheckedUpdateInput): Promise<WaveRow> {
    return tx.wmsPickBatch.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  waves(
    scope: WarehouseScope,
    f: { warehouseId?: string; status?: string; after: [string, string] | null; limit: number },
  ): Promise<WaveRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsPickBatch.findMany({
        where: {
          method: { not: null },
          ...whIn(scope, f.warehouseId),
          ...(f.status === undefined || f.status === 'all'
            ? {}
            : { status: f.status as WaveRow['status'] }),
          ...(f.after === null
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(f.after[0]) } },
                  { createdAt: new Date(f.after[0]), id: { lt: f.after[1] } },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: f.limit + 1,
      }),
    );
  }

  /** Orders, units and picked units per wave (live tasks only). */
  waveTotals(waveIds: readonly string[]) {
    if (waveIds.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw<
      { waveId: string; orders: number; units: number; picked: number; open: number }[]
    >`
      SELECT t."pickBatchId"::text AS "waveId", count(*)::int AS orders, sum(s."unitCount")::int AS units,
        COALESCE(sum(ln.picked), 0)::int AS picked,
        count(*) FILTER (WHERE s."status" IN ('ALLOCATED', 'ASSIGNED', 'PICKING'))::int AS open
      FROM "warehouse_tasks" t JOIN "warehouse_shipments" s ON s."id" = t."shipmentId"
      LEFT JOIN LATERAL (SELECT sum(l."pickedQty") AS picked FROM "warehouse_shipment_lines" l WHERE l."shipmentId" = s."id") ln ON true
      WHERE t."pickBatchId" = ANY(${[...waveIds]}::uuid[]) AND t."status" <> 'CANCELLED'
      GROUP BY t."pickBatchId"`;
  }

  /** The wave's live orders (task not cancelled), with the shipment and order facts. */
  waveMembers(waveId: string, tx?: Tx): Promise<WaveMember[]> {
    return (tx ?? this.db).$queryRaw<WaveMember[]>`
      SELECT t."id"::text AS "taskId", t."taskNo", t."status"::text AS "taskStatus", t."assigneeUserId"::text AS "assigneeUserId",
        s."id"::text AS "shipmentId", s."shipmentNo", o."orderNo", COALESCE(o."farmName", o."customerName") AS "customerName",
        s."status"::text AS status, s."priority"::text AS priority, s."holdActive", s."coldRequired", s."slaDueAt",
        s."routeId"::text AS "routeId", s."lineCount", s."unitCount",
        COALESCE((SELECT sum(l."pickedQty") FROM "warehouse_shipment_lines" l WHERE l."shipmentId" = s."id"), 0)::int AS picked
      FROM "warehouse_tasks" t JOIN "warehouse_shipments" s ON s."id" = t."shipmentId"
      LEFT JOIN "warehouse_orders" o ON o."orderId" = s."orderId"
      WHERE t."pickBatchId" = ${waveId}::uuid AND t."status" <> 'CANCELLED'
      ORDER BY s."id"`;
  }

  /** 06.42 eligible: ALLOCATED shipments with no live task (not in a wave, not assigned). */
  eligible(
    scope: WarehouseScope,
    f: {
      warehouseId?: string;
      routeId?: string;
      priority?: string;
      dueBefore?: Date;
      cold?: boolean;
    },
    limit: number,
  ) {
    return this.db.$queryRaw<
      {
        shipmentId: string;
        shipmentNo: string;
        warehouseId: string;
        orderNo: string | null;
        customerName: string | null;
        priority: string;
        holdActive: boolean;
        coldRequired: boolean;
        slaDueAt: Date | null;
        routeId: string | null;
        lineCount: number;
        unitCount: number;
      }[]
    >`SELECT s."id"::text AS "shipmentId", s."shipmentNo", s."warehouseId"::text AS "warehouseId", o."orderNo",
        COALESCE(o."farmName", o."customerName") AS "customerName", s."priority"::text AS priority, s."holdActive",
        s."coldRequired", s."slaDueAt", s."routeId"::text AS "routeId", s."lineCount", s."unitCount"
      FROM "warehouse_shipments" s LEFT JOIN "warehouse_orders" o ON o."orderId" = s."orderId"
      WHERE s."status" = 'ALLOCATED' ${inScope('s."warehouseId"', scope, f.warehouseId)}
        ${f.routeId === undefined ? Prisma.empty : Prisma.sql`AND s."routeId" = ${f.routeId}::uuid`}
        ${f.priority === undefined ? Prisma.empty : Prisma.sql`AND s."priority"::text = ${f.priority}`}
        ${f.dueBefore === undefined ? Prisma.empty : Prisma.sql`AND s."slaDueAt" < ${f.dueBefore}`}
        ${f.cold === undefined ? Prisma.empty : Prisma.sql`AND s."coldRequired" = ${f.cold}`}
        AND NOT EXISTS (SELECT 1 FROM "warehouse_tasks" t WHERE t."shipmentId" = s."id" AND t."status" IN ('OPEN', 'IN_PROGRESS'))
      ORDER BY COALESCE(s."slaDueAt", 'infinity'::timestamp), s."id" LIMIT ${limit}`;
  }

  async activeWaveCount(scope: WarehouseScope, warehouseId?: string): Promise<number> {
    return this.db.wmsPickBatch.count({
      where: { ...whIn(scope, warehouseId), method: { not: null }, status: 'RELEASED' },
    });
  }

  async activePickers(scope: WarehouseScope, warehouseId?: string): Promise<number> {
    const [r] = await this.db.$queryRaw<{ n: number }[]>`
      SELECT count(DISTINCT t."assigneeUserId")::int AS n FROM "warehouse_tasks" t
      WHERE t."status" = 'IN_PROGRESS' AND t."assigneeUserId" IS NOT NULL ${inScope('t."warehouseId"', scope, warehouseId)}`;
    return r?.n ?? 0;
  }

  zones(waveId: string, tx?: Tx) {
    return (tx ?? this.db).wmsWaveZone.findMany({ where: { pickBatchId: waveId } });
  }

  async zoneOperator(waveId: string, zoneId: string): Promise<string | null> {
    const z = await this.db.wmsWaveZone.findUnique({
      where: { pickBatchId_zoneId: { pickBatchId: waveId, zoneId } },
    });
    return z?.operatorUserId ?? null;
  }

  upsertZone(tx: Tx, waveId: string, zoneId: string, operatorUserId: string | null) {
    return tx.wmsWaveZone.upsert({
      where: { pickBatchId_zoneId: { pickBatchId: waveId, zoneId } },
      create: { pickBatchId: waveId, zoneId, operatorUserId },
      update: { operatorUserId },
    });
  }

  // ── containers + slots ──

  containers(scope: WarehouseScope, f: { warehouseId?: string; type?: string; active?: boolean }) {
    return withPrismaErrors(() =>
      this.db.wmsPickContainer.findMany({
        where: {
          ...whIn(scope, f.warehouseId),
          ...(f.type === undefined ? {} : { type: f.type as ContainerRow['type'] }),
          ...(f.active === undefined ? {} : { active: f.active }),
        },
        orderBy: [{ warehouseId: 'asc' }, { code: 'asc' }],
        take: 500,
      }),
    );
  }

  container(id: string, tx?: Tx): Promise<ContainerRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsPickContainer.findUnique({ where: { id } }));
  }

  async lockContainer(tx: Tx, id: string): Promise<ContainerRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_pick_containers" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.container(id, tx);
  }

  createContainer(
    tx: Tx,
    data: Prisma.WmsPickContainerUncheckedCreateInput,
  ): Promise<ContainerRow> {
    return withPrismaErrors(() => tx.wmsPickContainer.create({ data }));
  }

  updateContainer(
    tx: Tx,
    id: string,
    data: Prisma.WmsPickContainerUncheckedUpdateInput,
  ): Promise<ContainerRow> {
    return tx.wmsPickContainer.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  /** Live (OPEN / BLOCKED) slots of some containers. */
  liveSlots(containerIds: readonly string[], tx?: Tx): Promise<SlotRow[]> {
    if (containerIds.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).wmsPickContainerSlot.findMany({
      where: {
        containerId: { in: [...new Set(containerIds)] },
        status: { in: ['OPEN', 'BLOCKED'] },
      },
      orderBy: [{ containerId: 'asc' }, { slotNo: 'asc' }],
    });
  }

  slotsOfWave(waveId: string, tx?: Tx): Promise<SlotRow[]> {
    return (tx ?? this.db).wmsPickContainerSlot.findMany({
      where: { pickBatchId: waveId },
      orderBy: { slotNo: 'asc' },
    });
  }

  createSlot(tx: Tx, data: Prisma.WmsPickContainerSlotUncheckedCreateInput): Promise<SlotRow> {
    return withPrismaErrors(() => tx.wmsPickContainerSlot.create({ data }));
  }

  setSlot(
    tx: Tx,
    id: string,
    data: Prisma.WmsPickContainerSlotUncheckedUpdateInput,
  ): Promise<SlotRow> {
    return tx.wmsPickContainerSlot.update({ where: { id }, data });
  }

  async lockLiveSlot(tx: Tx, containerId: string, slotNo: number): Promise<SlotRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_pick_container_slots"
      WHERE "containerId" = ${containerId}::uuid AND "slotNo" = ${slotNo} AND "status" IN ('OPEN', 'BLOCKED') FOR UPDATE`;
    return tx.wmsPickContainerSlot.findFirst({
      where: { containerId, slotNo, status: { in: ['OPEN', 'BLOCKED'] } },
    });
  }

  /** Hold: the order's OPEN slots are skipped by consolidation; release reopens them. */
  async holdSlots(tx: Tx, shipmentIds: readonly string[], held: boolean): Promise<void> {
    if (shipmentIds.length === 0) return;
    if (held)
      await tx.wmsPickContainerSlot.updateMany({
        where: { shipmentId: { in: [...shipmentIds] }, status: 'OPEN' },
        data: { status: 'BLOCKED', blockReason: 'HOLD' },
      });
    else
      await tx.wmsPickContainerSlot.updateMany({
        where: { shipmentId: { in: [...shipmentIds] }, status: 'BLOCKED', blockReason: 'HOLD' },
        data: { status: 'OPEN', blockReason: null },
      });
  }
}
