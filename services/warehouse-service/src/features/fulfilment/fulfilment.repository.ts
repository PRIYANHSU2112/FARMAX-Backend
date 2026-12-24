import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';

import {
  type StatusMap,
  type TeamTaskCount,
  type TeamTaskFilter,
  type TeamTaskRow,
  rawOf,
  teamTaskCountSql,
  teamTaskSql,
} from '../team/index.js';
import type { Cradle } from '@fastify/awilix';

import { INVOICEABLE, type ShipmentStatus } from './fulfilment.rules.js';

const SHIPMENT = {
  lines: { orderBy: { lineNo: 'asc' } },
} as const satisfies Prisma.WmsShipmentInclude;
export type ShipmentRow = Prisma.WmsShipmentGetPayload<{ include: typeof SHIPMENT }>;
export type OrderRow = Prisma.WmsFulfilmentOrderGetPayload<{
  include: { lines: { orderBy: { lineNo: 'asc' } } };
}>;
export type AllocationRow = Prisma.WmsLotAllocationGetPayload<object>;
export type TaskRow = Prisma.WmsTaskGetPayload<object>;
export type HoldRow = Prisma.WmsHoldGetPayload<object>;
export type ExceptionRow = Prisma.WmsExceptionGetPayload<object>;
export type ReallocationRow = Prisma.WmsReallocationGetPayload<object>;
export type ShelfLifeRuleRow = Prisma.WmsShelfLifeRuleGetPayload<object>;
/** Types services may use without importing the database client. */
export type JsonInput = Prisma.InputJsonValue;
export type ShipmentUpdate = Prisma.WmsShipmentUncheckedUpdateInput;

/** Daily counter columns (W3.01 rollups). */
export type DailyField =
  | 'received'
  | 'released'
  | 'dispatched'
  | 'onTimeDispatch'
  | 'delivered'
  | 'onTimeDelivery'
  | 'fulfilled'
  | 'cancelled'
  | 'qcFirst'
  | 'qcTotal'
  | 'exceptionsOpened'
  | 'pickToPackCount'
  | 'onTimeInFull'
  | 'dockToStockCount'
  | 'autoAllocated'
  | 'itemsPicked'
  | 'itemsPacked'
  | 'scansOk'
  | 'scansBad';

/** Only place that writes the fulfilment tables (orders read model, shipments, floor, saga). */
const PICK_STATUS: StatusMap = {
  OPEN: ['OPEN'],
  IN_PROGRESS: ['IN_PROGRESS'],
  NEEDS_REVIEW: [],
  DONE: ['DONE'],
  CANCELLED: ['CANCELLED'],
};

export class FulfilmentRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── orders read model ──

  order(orderId: string, tx?: Tx): Promise<OrderRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsFulfilmentOrder.findUnique({
        where: { orderId },
        include: { lines: { orderBy: { lineNo: 'asc' } } },
      }),
    );
  }

  /** Headers of many orders (lists); no lines. */
  /** Full order rows (with lines) for many orders in one read. */
  ordersByIds(orderIds: readonly string[]): Promise<OrderRow[]> {
    if (orderIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsFulfilmentOrder.findMany({
        where: { orderId: { in: [...new Set(orderIds)] } },
        include: { lines: { orderBy: { lineNo: 'asc' } } },
      }),
    );
  }

  orderHeaders(orderIds: readonly string[]) {
    if (orderIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsFulfilmentOrder.findMany({
        where: { orderId: { in: [...new Set(orderIds)] } },
        select: {
          orderId: true,
          orderNo: true,
          farmName: true,
          customerName: true,
          factsLoaded: true,
        },
      }),
    );
  }

  /** Which warehouses ship which orders (visibility of many orders at once). */
  warehousesOfOrders(orderIds: readonly string[]) {
    if (orderIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsShipment.findMany({
        where: { orderId: { in: [...new Set(orderIds)] } },
        select: { orderId: true, warehouseId: true },
        distinct: ['orderId', 'warehouseId'],
      }),
    );
  }

  async lockOrder(tx: Tx, orderId: string): Promise<OrderRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_orders" WHERE "orderId" = ${orderId}::uuid FOR UPDATE`;
    return this.order(orderId, tx);
  }

  async upsertOrder(
    tx: Tx,
    orderId: string,
    create: Omit<Prisma.WmsFulfilmentOrderUncheckedCreateInput, 'orderId'>,
    update: Prisma.WmsFulfilmentOrderUncheckedUpdateInput,
  ): Promise<void> {
    await tx.wmsFulfilmentOrder.upsert({
      where: { orderId },
      create: { orderId, ...create },
      update: { ...update, version: { increment: 1 } },
      select: { orderId: true },
    });
  }

  async updateOrder(tx: Tx, orderId: string, data: Prisma.WmsFulfilmentOrderUncheckedUpdateInput) {
    await tx.wmsFulfilmentOrder.update({
      where: { orderId },
      data: { ...data, version: { increment: 1 } },
      select: { orderId: true },
    });
  }

  async replaceOrderLines(
    tx: Tx,
    orderId: string,
    lines: Omit<Prisma.WmsFulfilmentOrderLineCreateManyInput, 'orderId'>[],
  ): Promise<void> {
    await tx.wmsFulfilmentOrderLine.deleteMany({ where: { orderId } });
    if (lines.length > 0)
      await tx.wmsFulfilmentOrderLine.createMany({ data: lines.map((l) => ({ ...l, orderId })) });
  }

  ordersNeedingFacts(limit: number) {
    return withPrismaErrors(() =>
      this.db.wmsFulfilmentOrder.findMany({
        where: { factsLoaded: false },
        select: { orderId: true },
        orderBy: { placedAt: 'asc' },
        take: limit,
      }),
    );
  }

  // ── shipments ──

  shipment(id: string, tx?: Tx): Promise<ShipmentRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsShipment.findUnique({ where: { id }, include: SHIPMENT }),
    );
  }

  shipmentByNo(shipmentNo: string): Promise<ShipmentRow | null> {
    return withPrismaErrors(() =>
      this.db.wmsShipment.findUnique({ where: { shipmentNo }, include: SHIPMENT }),
    );
  }

  shipmentsOfOrder(orderId: string, tx?: Tx): Promise<ShipmentRow[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsShipment.findMany({
        where: { orderId },
        include: SHIPMENT,
        orderBy: { createdAt: 'asc' },
      }),
    );
  }

  shipmentsByIds(ids: readonly string[]): Promise<ShipmentRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsShipment.findMany({ where: { id: { in: [...new Set(ids)] } }, include: SHIPMENT }),
    );
  }

  async lockShipment(tx: Tx, id: string): Promise<ShipmentRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_shipments" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.shipment(id, tx);
  }

  /** Locks these shipment rows (id order: no deadlocks). */
  async lockShipmentIds(tx: Tx, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await tx.$queryRaw`SELECT 1 FROM "warehouse_shipments" WHERE "id" = ANY(${[...ids]}::uuid[]) ORDER BY "id" FOR UPDATE`;
  }

  /** Locks every shipment of an order (id order: no deadlocks). */
  async lockOrderShipments(tx: Tx, orderId: string): Promise<ShipmentRow[]> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_shipments" WHERE "orderId" = ${orderId}::uuid ORDER BY "id" FOR UPDATE`;
    return this.shipmentsOfOrder(orderId, tx);
  }

  async createShipment(
    tx: Tx,
    data: Prisma.WmsShipmentUncheckedCreateInput,
    lines: Omit<Prisma.WmsShipmentLineCreateManyInput, 'shipmentId'>[],
  ): Promise<ShipmentRow> {
    const s = await tx.wmsShipment.create({ data, select: { id: true } });
    if (lines.length > 0)
      await tx.wmsShipmentLine.createMany({ data: lines.map((l) => ({ ...l, shipmentId: s.id })) });
    const row = await this.shipment(s.id, tx);
    if (row === null) throw new Error('shipment vanished');
    return row;
  }

  async updateShipment(tx: Tx, id: string, data: Prisma.WmsShipmentUncheckedUpdateInput) {
    await tx.wmsShipment.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: { id: true },
    });
  }

  async updateLine(
    tx: Tx,
    shipmentId: string,
    lineNo: number,
    data: Prisma.WmsShipmentLineUncheckedUpdateInput,
  ) {
    if ('qty' in data || 'cancelledQty' in data || 'orderLineNo' in data)
      await this.markInvoiceDirty(tx, shipmentId);
    await tx.wmsShipmentLine.update({
      where: { shipmentId_lineNo: { shipmentId, lineNo } },
      data,
      select: { shipmentId: true },
    });
  }

  async addLine(tx: Tx, data: Prisma.WmsShipmentLineUncheckedCreateInput) {
    await this.markInvoiceDirty(tx, data.shipmentId);
    await tx.wmsShipmentLine.create({ data, select: { shipmentId: true } });
  }

  /**
   * D-75: the planned lines changed, so the confirmation invoice is re-checked (sweep / job key on
   * the flag; the first dirty time is kept). Shipment row before its line rows (lock order).
   * The time is a JS Date, not now(): the column is timestamp without zone, stored as UTC like Prisma.
   */
  async markInvoiceDirty(tx: Tx, shipmentId: string): Promise<void> {
    await tx.$executeRaw`UPDATE "warehouse_shipments"
      SET "invoiceDirtyAt" = coalesce("invoiceDirtyAt", ${new Date()}), "invoiceError" = NULL, "invoiceErrorAt" = NULL
      WHERE "id" = ${shipmentId}::uuid AND "status"::text = ANY(${[...INVOICEABLE]}::text[])`;
  }

  /** Every shipment of the order, small (event snapshot). */
  orderSnapshot(orderId: string, tx: Tx) {
    return tx.wmsShipment.findMany({
      where: { orderId },
      select: {
        id: true,
        warehouseId: true,
        status: true,
        version: true,
        lines: { select: { orderLineNo: true, variantId: true, deliveredQty: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  // ── lot allocations ──

  allocations(shipmentId: string, tx?: Tx): Promise<AllocationRow[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsLotAllocation.findMany({
        where: { shipmentId },
        // Same order as the title events: it decides which vendor's units count as delivered.
        orderBy: [{ lineNo: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      }),
    );
  }

  allocation(id: string): Promise<AllocationRow | null> {
    return withPrismaErrors(() => this.db.wmsLotAllocation.findUnique({ where: { id } }));
  }

  async createAllocations(tx: Tx, rows: Prisma.WmsLotAllocationUncheckedCreateInput[]) {
    if (rows.length > 0) await tx.wmsLotAllocation.createMany({ data: rows });
  }

  async updateAllocation(tx: Tx, id: string, data: Prisma.WmsLotAllocationUncheckedUpdateInput) {
    await tx.wmsLotAllocation.update({ where: { id }, data, select: { id: true } });
  }

  /** Soft (held order) ALLOCATED rows of a SKU at a warehouse, oldest hold first (§2a.6). */
  softAllocations(tx: Tx, warehouseId: string, variantId: string) {
    return tx.wmsLotAllocation.findMany({
      where: { warehouseId, variantId, status: 'ALLOCATED', soft: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  async markSoft(tx: Tx, shipmentIds: readonly string[], soft: boolean) {
    await tx.wmsLotAllocation.updateMany({
      where: { shipmentId: { in: [...shipmentIds] }, status: 'ALLOCATED' },
      data: { soft },
    });
  }

  /** Σ soft-held qty of a SKU at a warehouse (hold cap). */
  async softHeldQty(tx: Tx, warehouseId: string, variantId: string): Promise<number> {
    const r = await tx.wmsLotAllocation.aggregate({
      where: { warehouseId, variantId, status: 'ALLOCATED', soft: true },
      _sum: { qty: true },
    });
    return r._sum.qty ?? 0;
  }

  // ── timeline ──

  async addEvent(tx: Tx, row: Prisma.WmsShipmentEventUncheckedCreateInput) {
    await tx.wmsShipmentEvent.create({ data: row, select: { id: true } });
  }

  eventsOfOrder(orderId: string, after: string | null, limit: number) {
    return withPrismaErrors(() =>
      this.db.wmsShipmentEvent.findMany({
        where: { orderId, ...(after === null ? {} : { id: { lt: after } }) },
        orderBy: { id: 'desc' },
        take: limit + 1,
      }),
    );
  }

  // ── tasks + pick batches ──

  task(id: string, tx?: Tx): Promise<TaskRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsTask.findUnique({ where: { id } }));
  }

  async lockTask(tx: Tx, id: string): Promise<TaskRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_tasks" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.task(id, tx);
  }

  openTaskOf(tx: Tx, shipmentId: string): Promise<TaskRow | null> {
    return tx.wmsTask.findFirst({
      where: { shipmentId, status: { in: ['OPEN', 'IN_PROGRESS'] } },
      orderBy: { createdAt: 'desc' },
    });
  }

  tasksOfShipments(shipmentIds: readonly string[]): Promise<TaskRow[]> {
    if (shipmentIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsTask.findMany({
        where: { shipmentId: { in: [...new Set(shipmentIds)] }, status: { not: 'CANCELLED' } },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  createTask(tx: Tx, data: Prisma.WmsTaskUncheckedCreateInput): Promise<TaskRow> {
    return tx.wmsTask.create({ data });
  }

  updateTask(tx: Tx, id: string, data: Prisma.WmsTaskUncheckedUpdateInput): Promise<TaskRow> {
    return tx.wmsTask.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  async cancelTasks(tx: Tx, shipmentId: string) {
    await tx.wmsTask.updateMany({
      where: { shipmentId, status: { in: ['OPEN', 'IN_PROGRESS'] } },
      data: { status: 'CANCELLED', version: { increment: 1 } },
    });
    // D-75: the order leaves its wave slot: RELEASED, or BLOCKED (UNLOAD) when goods were picked
    // into it (a supervisor confirms it was emptied before another order can use it).
    await tx.$executeRaw`UPDATE "warehouse_pick_container_slots" SET
        "status" = CASE WHEN p.picked THEN 'BLOCKED'::"WmsContainerSlotStatus" ELSE 'RELEASED'::"WmsContainerSlotStatus" END,
        "blockReason" = CASE WHEN p.picked THEN 'UNLOAD'::"WmsSlotBlockReason" END,
        "releasedAt" = CASE WHEN p.picked THEN NULL::timestamp ELSE ${new Date()} END
      FROM (SELECT EXISTS (SELECT 1 FROM "warehouse_lot_allocations"
        WHERE "shipmentId" = ${shipmentId}::uuid AND "pickedQty" > 0) AS picked) p
      WHERE "shipmentId" = ${shipmentId}::uuid AND "status" IN ('OPEN', 'BLOCKED')`;
  }

  tasks(q: {
    warehouseIds: readonly string[] | 'ALL';
    assigneeUserId?: string;
    status?: string;
    pickBatchId?: string;
    cursor?: string;
    limit: number;
    /** D-78 C33 */
    band?: 'URGENT' | 'HIGH' | 'STANDARD';
    type?: string;
    search?: { q: string; shipmentIds: string[] };
    createdFrom?: Date;
  }) {
    const now = new Date();
    const notLate = { OR: [{ deadlineAt: null }, { deadlineAt: { gte: now } }] };
    const and: Prisma.WmsTaskWhereInput[] = [];
    if (q.band === 'URGENT') and.push({ deadlineAt: { lt: now } });
    if (q.band === 'HIGH') and.push({ priority: 'PRIORITY' }, notLate);
    if (q.band === 'STANDARD') and.push({ priority: 'STANDARD' }, notLate);
    if (q.search !== undefined)
      and.push({
        OR: [
          { taskNo: { contains: q.search.q, mode: 'insensitive' } },
          { shipmentId: { in: q.search.shipmentIds } },
        ],
      });
    if (q.createdFrom !== undefined)
      and.push({
        createdAt: { gte: q.createdFrom, lt: new Date(q.createdFrom.getTime() + 86_400_000) },
      });
    return withPrismaErrors(() =>
      this.db.wmsTask.findMany({
        where: {
          ...(q.warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...q.warehouseIds] } }),
          ...(q.assigneeUserId === undefined ? {} : { assigneeUserId: q.assigneeUserId }),
          ...(q.status === undefined
            ? { status: { in: ['OPEN', 'IN_PROGRESS'] } }
            : { status: q.status as TaskRow['status'] }),
          ...(q.pickBatchId === undefined ? {} : { pickBatchId: q.pickBatchId }),
          ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
          ...(q.type === undefined ? {} : { type: q.type as TaskRow['type'] }),
          ...(and.length === 0 ? {} : { AND: and }),
        },
        orderBy: { id: 'desc' },
        take: q.limit + 1,
      }),
    );
  }

  /** D-78 C05: pick tasks each user finished since `since`. */
  async doneTasks(warehouseId: string, since: Date): Promise<Map<string, number>> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsTask.groupBy({
        by: ['assigneeUserId'],
        where: { warehouseId, status: 'DONE', completedAt: { gte: since } },
        _count: { _all: true },
      }),
    );
    return new Map(
      rows.flatMap((r) =>
        r.assigneeUserId === null ? [] : [[r.assigneeUserId, r._count._all] as const],
      ),
    );
  }

  /** D-78 C33: shipments whose number or order number matches (task search). shortcut: first 200 matches. */
  async shipmentIdsLike(q: string): Promise<string[]> {
    const like = `%${q}%`;
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT s."id"::text AS id FROM "warehouse_shipments" s JOIN "warehouse_orders" o ON o."orderId" = s."orderId"
      WHERE s."shipmentNo" ILIKE ${like} OR o."orderNo" ILIKE ${like} LIMIT 200`;
    return rows.map((r) => r.id);
  }

  async orderNos(orderIds: readonly string[]): Promise<Map<string, string>> {
    if (orderIds.length === 0) return new Map();
    const rows = await withPrismaErrors(() =>
      this.db.wmsFulfilmentOrder.findMany({
        where: { orderId: { in: [...new Set(orderIds)] } },
        select: { orderId: true, orderNo: true },
      }),
    );
    return new Map(rows.map((r) => [r.orderId, r.orderNo]));
  }

  /** Open task count per assignee at a warehouse (operator load). */
  /** D-74 W8 my tasks: the caller's open pick tasks + those finished since `since`. */
  async binActivity(
    warehouseId: string,
    binIds: readonly string[],
  ): Promise<{ activePicks: number; openAllocations: number }> {
    if (binIds.length === 0) return { activePicks: 0, openAllocations: 0 };
    const rows = await this.db.wmsLotAllocation.findMany({
      where: { warehouseId, status: 'ALLOCATED', binId: { in: [...new Set(binIds)] } },
      select: { pickedQty: true },
      take: 5000,
    });
    return {
      activePicks: rows.filter((r) => r.pickedQty > 0).length,
      openAllocations: rows.length,
    };
  }

  myTasks(userId: string, warehouseIds: 'ALL' | readonly string[], since: Date) {
    return this.db.wmsTask.findMany({
      where: {
        assigneeUserId: userId,
        ...(warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...warehouseIds] } }),
        OR: [{ status: { in: ['OPEN', 'IN_PROGRESS'] } }, { completedAt: { gte: since } }],
      },
      select: {
        id: true,
        taskNo: true,
        shipmentId: true,
        warehouseId: true,
        type: true,
        priority: true,
        status: true,
        deadlineAt: true,
        startedAt: true,
        completedAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
  }

  async openTaskLoad(warehouseId: string): Promise<Map<string, number>> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsTask.groupBy({
        by: ['assigneeUserId'],
        where: { warehouseId, status: { in: ['OPEN', 'IN_PROGRESS'] } },
        _count: { _all: true },
      }),
    );
    return new Map(
      rows.flatMap((r) => (r.assigneeUserId === null ? [] : [[r.assigneeUserId, r._count._all]])),
    );
  }

  createPickBatch(tx: Tx, data: Prisma.WmsPickBatchUncheckedCreateInput) {
    return tx.wmsPickBatch.create({ data });
  }

  pickBatch(id: string) {
    return withPrismaErrors(() => this.db.wmsPickBatch.findUnique({ where: { id } }));
  }

  openPickBatch(warehouseIds: readonly string[] | 'ALL') {
    return withPrismaErrors(() =>
      this.db.wmsPickBatch.findFirst({
        where: {
          status: 'OPEN',
          ...(warehouseIds === 'ALL' ? {} : { warehouseId: { in: [...warehouseIds] } }),
        },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  async closePickBatchIfDone(tx: Tx, batchId: string) {
    const open = await tx.wmsTask.count({
      where: { pickBatchId: batchId, status: { in: ['OPEN', 'IN_PROGRESS'] } },
    });
    // D-75 waves (method set) close by their own rule (FulfilmentWaves), not here.
    if (open === 0)
      await tx.wmsPickBatch.updateMany({
        where: { id: batchId, method: null, status: 'OPEN' },
        data: { status: 'CLOSED', closedAt: new Date() },
      });
  }

  // ── packages + QC ──

  async replacePackages(
    tx: Tx,
    shipmentId: string,
    rows: Omit<Prisma.WmsPackageCreateManyInput, 'shipmentId'>[],
  ) {
    await tx.wmsPackage.deleteMany({ where: { shipmentId } });
    if (rows.length > 0)
      await tx.wmsPackage.createMany({ data: rows.map((r) => ({ ...r, shipmentId })) });
  }

  /** D-67 driver app: the boxes of many shipments (custody scans, cold-chain ranges). */
  packagesOf(shipmentIds: readonly string[]) {
    if (shipmentIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsPackage.findMany({
        where: { shipmentId: { in: [...new Set(shipmentIds)] } },
        orderBy: [{ shipmentId: 'asc' }, { boxNo: 'asc' }],
      }),
    );
  }

  /** D-67 driver app: who and where of many orders (no lines, no phone). */
  dropOrders(orderIds: readonly string[]) {
    if (orderIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsFulfilmentOrder.findMany({
        where: { orderId: { in: [...new Set(orderIds)] } },
        select: {
          orderId: true,
          orderNo: true,
          customerName: true,
          farmName: true,
          shipTo: true,
          district: true,
          pinCode: true,
          latitude: true,
          longitude: true,
        },
      }),
    );
  }

  packages(shipmentId: string) {
    return withPrismaErrors(() =>
      this.db.wmsPackage.findMany({ where: { shipmentId }, orderBy: { boxNo: 'asc' } }),
    );
  }

  qcChecks(shipmentId: string, tx?: Tx) {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsQcCheck.findMany({ where: { shipmentId }, orderBy: { attempt: 'asc' } }),
    );
  }

  async addQcCheck(tx: Tx, data: Prisma.WmsQcCheckUncheckedCreateInput) {
    await tx.wmsQcCheck.create({ data, select: { id: true } });
  }

  // ── holds ──

  openHold(orderId: string, tx?: Tx): Promise<HoldRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsHold.findFirst({ where: { orderId, releasedAt: null } }),
    );
  }

  holds(orderId: string): Promise<HoldRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsHold.findMany({ where: { orderId }, orderBy: { placedAt: 'desc' }, take: 20 }),
    );
  }

  createHold(tx: Tx, data: Prisma.WmsHoldUncheckedCreateInput): Promise<HoldRow> {
    return tx.wmsHold.create({ data });
  }

  updateHold(tx: Tx, id: string, data: Prisma.WmsHoldUncheckedUpdateInput): Promise<HoldRow> {
    return tx.wmsHold.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  dueAutoRelease(now: Date, limit: number) {
    return this.db.wmsHold.findMany({
      where: { releasedAt: null, autoReleaseAt: { lte: now } },
      select: { id: true, orderId: true },
      take: limit,
    });
  }

  dueKeepAllocation(now: Date, limit: number) {
    return this.db.wmsHold.findMany({
      where: { releasedAt: null, keepAllocationUntil: { lte: now } },
      select: { id: true, orderId: true },
      take: limit,
    });
  }

  // ── exceptions ──

  exception(id: string, tx?: Tx): Promise<ExceptionRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsException.findUnique({ where: { id } }));
  }

  async lockException(tx: Tx, id: string): Promise<ExceptionRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_exceptions" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.exception(id, tx);
  }

  async openBinIds(binIds: readonly string[], tx?: Tx): Promise<string[]> {
    const rows = await (tx ?? this.db).wmsException.findMany({
      where: {
        binId: { in: [...new Set(binIds)] },
        status: { in: ['OPEN', 'IN_REVIEW', 'PENDING_APPROVAL'] },
      },
      select: { binId: true },
      distinct: ['binId'],
    });
    return rows.flatMap((r) => (r.binId === null ? [] : [r.binId]));
  }

  /** D-77 W20: open COMPLIANCE exception linked to (refType, refId), if any. */
  async openComplianceFlag(refType: string, refId: string, tx?: Tx): Promise<string | null> {
    const [r] = await (tx ?? this.db).$queryRaw<{ exNo: string }[]>`
      SELECT e."exNo" FROM "warehouse_exception_links" l JOIN "warehouse_exceptions" e ON e."id" = l."exceptionId"
      WHERE l."refType" = ${refType} AND l."refId" = ${refId} AND e."type" = 'COMPLIANCE'
        AND e."status" IN ('OPEN', 'IN_REVIEW', 'PENDING_APPROVAL')
      LIMIT 1`;
    return r?.exNo ?? null;
  }

  openByDedupe(tx: Tx, dedupeKey: string) {
    return tx.wmsException.findFirst({
      where: { dedupeKey, status: { in: ['OPEN', 'IN_REVIEW', 'PENDING_APPROVAL'] } },
    });
  }

  /** Failed deliveries of a shipment still waiting for a decision (locked). */
  openDeliveryIssues(tx: Tx, shipmentId: string): Promise<{ id: string }[]> {
    return tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_exceptions"
      WHERE "shipmentId" = ${shipmentId}::uuid AND "type" = 'DELIVERY' AND "status" IN ('OPEN', 'IN_REVIEW')
      ORDER BY "id" FOR UPDATE`;
  }

  createException(tx: Tx, data: Prisma.WmsExceptionUncheckedCreateInput): Promise<ExceptionRow> {
    return tx.wmsException.create({ data });
  }

  updateException(tx: Tx, id: string, data: Prisma.WmsExceptionUncheckedUpdateInput) {
    return tx.wmsException.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  // ── D-77 W15 links + SLA rules ──

  exceptionRule(type: ExceptionRow['type'], severity: ExceptionRow['severity'], tx?: Tx) {
    return (tx ?? this.db).wmsExceptionRule.findUnique({
      where: { type_severity: { type, severity } },
    });
  }

  exceptionRules() {
    return withPrismaErrors(() =>
      this.db.wmsExceptionRule.findMany({ orderBy: [{ type: 'asc' }, { severity: 'asc' }] }),
    );
  }

  /** Insert when `expectedVersion` is absent, else update that version only; 0 = someone else won. */
  async putExceptionRule(
    tx: Tx,
    type: ExceptionRow['type'],
    severity: ExceptionRow['severity'],
    data: {
      ownerPermission: string;
      slaMinutes: number;
      escalationPermission: string;
      active: boolean;
      updatedBy: string;
    },
    expectedVersion: number | undefined,
  ): Promise<number> {
    if (expectedVersion === undefined)
      return (
        await tx.wmsExceptionRule.createMany({
          data: [{ type, severity, ...data }],
          skipDuplicates: true,
        })
      ).count;
    return (
      await tx.wmsExceptionRule.updateMany({
        where: { type, severity, version: expectedVersion },
        data: { ...data, version: { increment: 1 } },
      })
    ).count;
  }

  addExceptionLinks(
    tx: Tx,
    exceptionId: string,
    links: readonly { refType: string; refId: string; label?: string | null }[],
  ) {
    return tx.wmsExceptionLink.createMany({
      data: links.map((l) => ({
        exceptionId,
        refType: l.refType,
        refId: l.refId,
        label: l.label ?? null,
      })),
      skipDuplicates: true,
    });
  }

  exceptionLinks(exceptionId: string) {
    return this.db.wmsExceptionLink.findMany({
      where: { exceptionId },
      orderBy: [{ refType: 'asc' }, { refId: 'asc' }],
      select: { refType: true, refId: true, label: true },
    });
  }

  /** Open exceptions past their SLA and not escalated yet (escalation sweep). */
  overdueUnescalated(now: Date, limit: number) {
    return this.db.wmsException.findMany({
      where: {
        status: { in: ['OPEN', 'IN_REVIEW', 'PENDING_APPROVAL'] },
        slaDueAt: { lt: now },
        escalationLevel: 0,
      },
      select: { id: true },
      orderBy: { slaDueAt: 'asc' },
      take: limit,
    });
  }

  exceptionsOfOrder(orderId: string) {
    return withPrismaErrors(() =>
      this.db.wmsException.findMany({
        where: { orderId },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
    );
  }

  // ── reallocations (saga) ──

  reallocation(id: string, tx?: Tx): Promise<ReallocationRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsReallocation.findUnique({ where: { id } }));
  }

  async lockReallocation(tx: Tx, id: string): Promise<ReallocationRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_reallocations" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.reallocation(id, tx);
  }

  createReallocation(tx: Tx, data: Prisma.WmsReallocationUncheckedCreateInput) {
    return tx.wmsReallocation.create({ data });
  }

  async updateReallocation(
    tx: Tx | undefined,
    id: string,
    data: Prisma.WmsReallocationUncheckedUpdateInput,
  ) {
    await (tx ?? this.db).wmsReallocation.update({ where: { id }, data, select: { id: true } });
  }

  pendingReallocations(olderThan: Date, limit: number) {
    return this.db.wmsReallocation.findMany({
      where: { status: { in: ['PENDING', 'INVENTORY_DONE'] }, updatedAt: { lte: olderThan } },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
  }

  openReallocationOf(orderId: string, tx: Tx) {
    return tx.wmsReallocation.findFirst({
      where: { orderId, status: { in: ['PENDING', 'INVENTORY_DONE'] } },
    });
  }

  // ── daily counters ──

  async bumpDaily(
    tx: Tx,
    warehouseId: string,
    day: string,
    inc: Partial<Record<DailyField, number>> & {
      cycleMin?: number;
      pickToPackMin?: number;
      dockToStockMin?: number;
      value?: string;
    },
  ): Promise<void> {
    const d = new Date(`${day}T00:00:00.000Z`);
    await tx.$executeRaw`INSERT INTO "warehouse_fulfilment_daily" ("warehouseId", "day", "updatedAt")
      VALUES (${warehouseId}::uuid, ${d}::date, now()) ON CONFLICT DO NOTHING`;
    const sets: Prisma.Sql[] = [];
    for (const [k, v] of Object.entries(inc)) {
      if (
        v === 0 ||
        k === 'cycleMin' ||
        k === 'pickToPackMin' ||
        k === 'dockToStockMin' ||
        k === 'value'
      )
        continue;
      sets.push(Prisma.sql`${Prisma.raw(`"${k}"`)} = ${Prisma.raw(`"${k}"`)} + ${v}`);
    }
    if (inc.cycleMin !== undefined)
      sets.push(Prisma.sql`"cycleMinSum" = "cycleMinSum" + ${Math.round(inc.cycleMin)}`);
    if (inc.pickToPackMin !== undefined)
      sets.push(
        Prisma.sql`"pickToPackMinSum" = "pickToPackMinSum" + ${Math.round(inc.pickToPackMin)}`,
      );
    if (inc.dockToStockMin !== undefined)
      sets.push(
        Prisma.sql`"dockToStockMinSum" = "dockToStockMinSum" + ${Math.round(inc.dockToStockMin)}`,
      );
    if (inc.value !== undefined)
      sets.push(Prisma.sql`"valueFulfilled" = "valueFulfilled" + ${inc.value}::numeric`);
    if (sets.length === 0) return;
    await tx.$executeRaw`UPDATE "warehouse_fulfilment_daily" SET ${Prisma.join(sets, ', ')}, "updatedAt" = now()
      WHERE "warehouseId" = ${warehouseId}::uuid AND "day" = ${d}::date`;
  }

  // ── delivery (Phase 4b): OTP, POD, exports ──

  otp(shipmentId: string, tx?: Tx) {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsDeliveryOtp.findUnique({ where: { shipmentId } }),
    );
  }

  async lockOtp(tx: Tx, shipmentId: string) {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_delivery_otps" WHERE "shipmentId" = ${shipmentId}::uuid FOR UPDATE`;
    return this.otp(shipmentId, tx);
  }

  async saveOtp(
    tx: Tx,
    shipmentId: string,
    data: { otpHmac: string; otpEnc: string; expiresAt: Date; resend: boolean },
  ): Promise<void> {
    await tx.wmsDeliveryOtp.upsert({
      where: { shipmentId },
      create: { shipmentId, otpHmac: data.otpHmac, otpEnc: data.otpEnc, expiresAt: data.expiresAt },
      update: {
        otpHmac: data.otpHmac,
        otpEnc: data.otpEnc,
        expiresAt: data.expiresAt,
        attempts: 0,
        lockedAt: null,
        verifiedAt: null,
        lastSentAt: new Date(),
        ...(data.resend ? { resendCount: { increment: 1 } } : {}),
      },
      select: { shipmentId: true },
    });
  }

  async updateOtp(tx: Tx, shipmentId: string, data: Prisma.WmsDeliveryOtpUncheckedUpdateInput) {
    await tx.wmsDeliveryOtp.update({ where: { shipmentId }, data, select: { shipmentId: true } });
  }

  pod(shipmentId: string, tx?: Tx) {
    return withPrismaErrors(() => (tx ?? this.db).wmsPod.findUnique({ where: { shipmentId } }));
  }

  /** D-67: the POD a driver-app stop visit created (confirm saga replay). */
  podBySource(sourceRef: string, tx?: Tx) {
    return withPrismaErrors(() => (tx ?? this.db).wmsPod.findUnique({ where: { sourceRef } }));
  }

  async createPod(tx: Tx, data: Prisma.WmsPodUncheckedCreateInput) {
    await tx.wmsPod.create({ data, select: { shipmentId: true } });
  }

  async updatePod(tx: Tx, shipmentId: string, data: Prisma.WmsPodUncheckedUpdateInput) {
    await tx.wmsPod.update({ where: { shipmentId }, data, select: { shipmentId: true } });
  }

  podsOf(shipmentIds: readonly string[]) {
    if (shipmentIds.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.wmsPod.findMany({ where: { shipmentId: { in: [...new Set(shipmentIds)] } } }),
    );
  }

  createExport(tx: Tx, data: Prisma.WmsExportUncheckedCreateInput) {
    return tx.wmsExport.create({ data });
  }

  export(id: string) {
    return withPrismaErrors(() => this.db.wmsExport.findUnique({ where: { id } }));
  }

  exports(requestedBy: string, cursor: string | undefined, limit: number) {
    return withPrismaErrors(() =>
      this.db.wmsExport.findMany({
        where: { requestedBy, ...(cursor === undefined ? {} : { id: { lt: cursor } }) },
        select: {
          id: true,
          type: true,
          status: true,
          rowCount: true,
          error: true,
          createdAt: true,
          completedAt: true,
          filters: true,
        },
        orderBy: { id: 'desc' },
        take: limit + 1,
      }),
    );
  }

  queuedExports(limit: number) {
    return this.db.wmsExport.findMany({
      where: { status: 'QUEUED' },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
  }

  async updateExport(id: string, data: Prisma.WmsExportUncheckedUpdateInput) {
    await this.db.wmsExport.update({ where: { id }, data, select: { id: true } });
  }

  // ── shelf-life rules ──

  shelfLifeRules(tx?: Tx): Promise<ShelfLifeRuleRow[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsShelfLifeRule.findMany({
        orderBy: [{ isActive: 'desc' }, { createdAt: 'asc' }],
      }),
    );
  }

  shelfLifeRule(id: string) {
    return withPrismaErrors(() => this.db.wmsShelfLifeRule.findUnique({ where: { id } }));
  }

  createShelfLifeRule(tx: Tx, data: Prisma.WmsShelfLifeRuleUncheckedCreateInput) {
    return tx.wmsShelfLifeRule.create({ data });
  }

  updateShelfLifeRule(tx: Tx, id: string, data: Prisma.WmsShelfLifeRuleUncheckedUpdateInput) {
    return tx.wmsShelfLifeRule.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  async deleteShelfLifeRule(tx: Tx, id: string) {
    await tx.wmsShelfLifeRule.delete({ where: { id } });
  }

  /** Statuses of many shipments (used by reconcile). */
  statusesOf(ids: readonly string[]): Promise<{ id: string; status: ShipmentStatus }[]> {
    return withPrismaErrors(() =>
      this.db.wmsShipment.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, status: true },
      }),
    );
  }

  // ── D-78 N01 / N02: pick & pack tasks in the team task list ──
  private teamTaskInner(f: TeamTaskFilter): Prisma.Sql {
    return Prisma.sql`SELECT t."id"::text AS "taskId", t."taskNo", 'PICK'::text AS type,
        ('Pick & pack ' || s."shipmentNo") AS title, s."shipmentNo" AS "refNo", t."assigneeUserId"::text AS "assigneeId",
        (CASE WHEN t."priority"::text = 'PRIORITY' THEN 'HIGH' ELSE 'STANDARD' END) AS priority,
        (CASE t."status"::text WHEN 'IN_PROGRESS' THEN 'IN_PROGRESS' WHEN 'DONE' THEN 'DONE' WHEN 'CANCELLED' THEN 'CANCELLED' ELSE 'OPEN' END) AS status,
        t."deadlineAt" AS "dueAt", t."completedAt" AS "doneAt", t."createdAt", t."version", ('fulfilment/tasks/' || t."id") AS "deepLink"
      FROM "warehouse_tasks" t JOIN "warehouse_shipments" s ON s."id" = t."shipmentId"
      WHERE t."warehouseId" = ${f.warehouseId}::uuid AND t."type"::text = 'PICK_PACK'
        AND t."status"::text = ANY(${rawOf(PICK_STATUS, f.statuses)}::text[])`;
  }
  teamTasks(f: TeamTaskFilter, take: number): Promise<TeamTaskRow[]> {
    return this.db.$queryRaw<TeamTaskRow[]>(teamTaskSql(this.teamTaskInner(f), f, take));
  }
  teamTaskCounts(f: TeamTaskFilter & { doneSince: Date }, soon: Date): Promise<TeamTaskCount[]> {
    return this.db.$queryRaw<TeamTaskCount[]>(
      teamTaskCountSql(this.teamTaskInner(f), f.doneSince, soon),
    );
  }
}
