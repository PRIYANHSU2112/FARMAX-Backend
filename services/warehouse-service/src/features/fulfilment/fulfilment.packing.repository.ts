import { type Tx, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';

const whIn = (scope: WarehouseScope, warehouseId?: string) =>
  warehouseId !== undefined
    ? { warehouseId }
    : scope === 'ALL'
      ? {}
      : { warehouseId: { in: [...scope] } };

export type PackageRow = Prisma.WmsPackageGetPayload<object>;
export type StationRow = Prisma.WmsPackStationGetPayload<object>;
export type MaterialRow = Prisma.WmsPackMaterialGetPayload<object>;
export type MaterialStockRow = Prisma.WmsPackMaterialStockGetPayload<object>;
export type MaterialRequestRow = Prisma.WmsPackMaterialRequestGetPayload<object>;
export type PackageInsert = Omit<Prisma.WmsPackageCreateManyInput, 'shipmentId'>;

/** D-75 P3 packing: packages, pack scans, stations, materials, material stock / ledger / requests. */
export class FulfilmentPackingRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  // ── packages ──

  packages(shipmentId: string, tx?: Tx): Promise<PackageRow[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsPackage.findMany({ where: { shipmentId }, orderBy: { boxNo: 'asc' } }),
    );
  }

  async lockPackage(tx: Tx, id: string): Promise<PackageRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_packages" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsPackage.findUnique({ where: { id } });
  }

  /** Replaces the shipment's OPEN packages (verified ones stay). */
  async replaceOpen(tx: Tx, shipmentId: string, rows: readonly PackageInsert[]) {
    await tx.wmsPackage.deleteMany({ where: { shipmentId, status: 'OPEN' } });
    if (rows.length > 0)
      await tx.wmsPackage.createMany({ data: rows.map((r) => ({ ...r, shipmentId })) });
  }

  updatePackage(tx: Tx, id: string, data: Prisma.WmsPackageUpdateInput): Promise<PackageRow> {
    return tx.wmsPackage.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  async markConsumed(tx: Tx, ids: readonly string[], at: Date) {
    if (ids.length > 0)
      await tx.wmsPackage.updateMany({ where: { id: { in: [...ids] } }, data: { consumedAt: at } });
  }

  /** 06.36 verification history: the shipment's package verify / issue notes, newest first. */
  verifications(shipmentId: string) {
    return withPrismaErrors(() =>
      this.db.wmsShipmentEvent.findMany({
        where: { shipmentId, action: { in: ['PACKAGE_VERIFIED', 'PACKAGE_ISSUE'] } },
        orderBy: { at: 'desc' },
        take: 100,
        select: { at: true, action: true, note: true, actorId: true },
      }),
    );
  }

  // ── pack scans ──

  /** The shipment's picked allocations, locked in id order. */
  async lockPicked(tx: Tx, shipmentId: string) {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_lot_allocations" WHERE "shipmentId" = ${shipmentId}::uuid AND "status" = 'PICKED' ORDER BY "id" FOR UPDATE`;
    return tx.wmsLotAllocation.findMany({
      where: { shipmentId, status: 'PICKED' },
      orderBy: [{ lineNo: 'asc' }, { id: 'asc' }],
    });
  }

  async addPackScanned(tx: Tx, id: string, qty: number) {
    await tx.wmsLotAllocation.update({
      where: { id },
      data: { packScannedQty: { increment: qty } },
    });
  }

  /** Unit / label codes already confirmed by an OK pack scan of this shipment. */
  async packScannedCodes(tx: Tx, shipmentId: string, codes: readonly string[]): Promise<string[]> {
    if (codes.length === 0) return [];
    const rows = await tx.$queryRaw<{ code: string }[]>`
      SELECT DISTINCT c AS code
      FROM (SELECT "code", "detail" FROM "warehouse_scan_logs"
            WHERE "shipmentId" = ${shipmentId}::uuid AND "stage" = 'PACK' AND "result" = 'OK') l,
        LATERAL unnest(ARRAY[l."code"] || ARRAY(SELECT jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(l."detail"->'units') = 'array' THEN l."detail"->'units' ELSE '[]'::jsonb END))) c
      WHERE c = ANY(${[...codes]}::text[])`;
    return rows.map((r) => r.code);
  }

  // ── stations ──

  stations(
    scope: WarehouseScope,
    f: { warehouseId?: string; active?: boolean },
  ): Promise<StationRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsPackStation.findMany({
        where: {
          ...whIn(scope, f.warehouseId),
          ...(f.active === undefined ? {} : { active: f.active }),
        },
        orderBy: [{ warehouseId: 'asc' }, { code: 'asc' }],
        take: 200,
      }),
    );
  }

  station(id: string, tx?: Tx): Promise<StationRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsPackStation.findUnique({ where: { id } }));
  }

  async lockStation(tx: Tx, id: string): Promise<StationRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_pack_stations" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.station(id, tx);
  }

  createStation(tx: Tx, data: Prisma.WmsPackStationUncheckedCreateInput): Promise<StationRow> {
    return withPrismaErrors(() => tx.wmsPackStation.create({ data }));
  }

  updateStation(tx: Tx, id: string, data: Prisma.WmsPackStationUpdateInput): Promise<StationRow> {
    return withPrismaErrors(() =>
      tx.wmsPackStation.update({ where: { id }, data: { ...data, version: { increment: 1 } } }),
    );
  }

  /** Shipments packing at each station now. */
  async stationLoad(ids: readonly string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.wmsShipment.groupBy({
      by: ['packStationId'],
      where: { packStationId: { in: [...ids] }, status: 'PACKING' },
      _count: { _all: true },
    });
    return new Map(
      rows.flatMap((r) =>
        r.packStationId === null ? [] : [[r.packStationId, r._count._all] as const],
      ),
    );
  }

  /** D-78 C37: who boxed last at each station's shipments now in PACKING. */
  async stationPackers(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db.$queryRaw<{ stationId: string; userId: string }[]>`
      SELECT DISTINCT ON (s."packStationId") s."packStationId"::text AS "stationId", p."createdBy"::text AS "userId"
      FROM "warehouse_shipments" s JOIN "warehouse_packages" p ON p."shipmentId" = s."id"
      WHERE s."packStationId" = ANY(${[...ids]}::uuid[]) AND s."status" = 'PACKING' AND p."createdBy" IS NOT NULL
      ORDER BY s."packStationId", p."createdAt" DESC`;
    return new Map(rows.map((r) => [r.stationId, r.userId]));
  }

  // ── materials ──

  materials(
    f: { kind?: 'CONTAINER' | 'CONSUMABLE'; active?: boolean },
    tx?: Tx,
  ): Promise<MaterialRow[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsPackMaterial.findMany({
        where: {
          ...(f.kind === undefined ? {} : { kind: f.kind }),
          ...(f.active === undefined ? {} : { active: f.active }),
        },
        orderBy: { code: 'asc' },
        take: 500,
      }),
    );
  }

  materialsByIds(ids: readonly string[], tx?: Tx): Promise<MaterialRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsPackMaterial.findMany({ where: { id: { in: [...new Set(ids)] } } }),
    );
  }

  async lockMaterial(tx: Tx, id: string): Promise<MaterialRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_pack_materials" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsPackMaterial.findUnique({ where: { id } });
  }

  createMaterial(tx: Tx, data: Prisma.WmsPackMaterialUncheckedCreateInput): Promise<MaterialRow> {
    return withPrismaErrors(() => tx.wmsPackMaterial.create({ data }));
  }

  updateMaterial(
    tx: Tx,
    id: string,
    data: Prisma.WmsPackMaterialUpdateInput,
  ): Promise<MaterialRow> {
    return withPrismaErrors(() =>
      tx.wmsPackMaterial.update({ where: { id }, data: { ...data, version: { increment: 1 } } }),
    );
  }

  // ── material stock + ledger ──

  stock(
    warehouseId: string,
    materialIds?: readonly string[],
    tx?: Tx,
  ): Promise<MaterialStockRow[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsPackMaterialStock.findMany({
        where: {
          warehouseId,
          ...(materialIds === undefined ? {} : { materialId: { in: [...materialIds] } }),
        },
      }),
    );
  }

  /** Stock rows of some materials at one warehouse (created at 0 when missing), locked in id order. */
  async lockStock(
    tx: Tx,
    warehouseId: string,
    materialIds: readonly string[],
  ): Promise<Map<string, MaterialStockRow>> {
    const ids = [...new Set(materialIds)].sort();
    if (ids.length === 0) return new Map();
    await tx.$executeRaw`
      INSERT INTO "warehouse_pack_material_stock" ("materialId", "warehouseId", "updatedAt")
      SELECT m, ${warehouseId}::uuid, ${new Date()} FROM unnest(${ids}::uuid[]) m
      ON CONFLICT ("materialId", "warehouseId") DO NOTHING`;
    await tx.$queryRaw`SELECT 1 FROM "warehouse_pack_material_stock" WHERE "warehouseId" = ${warehouseId}::uuid AND "materialId" = ANY(${ids}::uuid[]) ORDER BY "materialId" FOR UPDATE`;
    return new Map((await this.stock(warehouseId, ids, tx)).map((r) => [r.materialId, r]));
  }

  async setOnHand(tx: Tx, warehouseId: string, materialId: string, onHand: number) {
    await tx.wmsPackMaterialStock.update({
      where: { materialId_warehouseId: { materialId, warehouseId } },
      data: { onHand },
    });
  }

  setLimits(
    warehouseId: string,
    materialId: string,
    l: { minStock?: number; reorderQty?: number },
  ): Promise<MaterialStockRow> {
    return withPrismaErrors(() =>
      this.db.wmsPackMaterialStock.upsert({
        where: { materialId_warehouseId: { materialId, warehouseId } },
        create: {
          materialId,
          warehouseId,
          minStock: l.minStock ?? 0,
          reorderQty: l.reorderQty ?? 0,
        },
        update: {
          ...(l.minStock === undefined ? {} : { minStock: l.minStock }),
          ...(l.reorderQty === undefined ? {} : { reorderQty: l.reorderQty }),
        },
      }),
    );
  }

  async addMoves(tx: Tx, rows: readonly Prisma.WmsPackMaterialMoveCreateManyInput[]) {
    if (rows.length > 0) await tx.wmsPackMaterialMove.createMany({ data: [...rows] });
  }

  /** Alerts: active materials at or below their minimum, or below zero (bounded). */
  lowStock(limit: number) {
    return this.db.$queryRaw<
      {
        materialId: string;
        warehouseId: string;
        code: string;
        name: string;
        onHand: number;
        minStock: number;
      }[]
    >`
      SELECT s."materialId"::text AS "materialId", s."warehouseId"::text AS "warehouseId", m."code", m."name", s."onHand", s."minStock"
      FROM "warehouse_pack_material_stock" s JOIN "warehouse_pack_materials" m ON m."id" = s."materialId"
      WHERE m."active" AND (s."onHand" < 0 OR (s."minStock" > 0 AND s."onHand" <= s."minStock"))
      ORDER BY s."warehouseId", m."code" LIMIT ${limit}`;
  }

  // ── restock requests ──

  createRequest(
    tx: Tx,
    data: Prisma.WmsPackMaterialRequestUncheckedCreateInput,
  ): Promise<MaterialRequestRow> {
    return withPrismaErrors(() => tx.wmsPackMaterialRequest.create({ data }));
  }

  request(id: string, tx?: Tx): Promise<MaterialRequestRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsPackMaterialRequest.findUnique({ where: { id } }),
    );
  }

  async lockRequest(tx: Tx, id: string): Promise<MaterialRequestRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_pack_material_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.request(id, tx);
  }

  updateRequest(
    tx: Tx,
    id: string,
    data: Prisma.WmsPackMaterialRequestUpdateInput,
  ): Promise<MaterialRequestRow> {
    return tx.wmsPackMaterialRequest.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  liveRequest(tx: Tx, warehouseId: string, materialId: string): Promise<MaterialRequestRow | null> {
    return tx.wmsPackMaterialRequest.findFirst({
      where: { warehouseId, materialId, status: { in: ['OPEN', 'APPROVED'] } },
    });
  }

  liveRequests(warehouseId: string): Promise<MaterialRequestRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsPackMaterialRequest.findMany({
        where: { warehouseId, status: { in: ['OPEN', 'APPROVED'] } },
      }),
    );
  }

  requests(
    scope: WarehouseScope,
    f: {
      warehouseId?: string;
      status?: string;
      materialId?: string;
      after: [string, string] | null;
      limit: number;
    },
  ): Promise<MaterialRequestRow[]> {
    const after = f.after;
    return withPrismaErrors(() =>
      this.db.wmsPackMaterialRequest.findMany({
        where: {
          ...whIn(scope, f.warehouseId),
          ...(f.status === undefined || f.status === 'all'
            ? {}
            : { status: f.status as MaterialRequestRow['status'] }),
          ...(f.materialId === undefined ? {} : { materialId: f.materialId }),
          ...(after === null
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(after[0]) } },
                  { createdAt: new Date(after[0]), id: { lt: after[1] } },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: f.limit + 1,
      }),
    );
  }
}
