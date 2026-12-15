import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';

export type AssetRow = Prisma.WmsAssetGetPayload<object>;
export type AssetStatus = AssetRow['status'];
export type MovementInput = Prisma.WmsAssetMovementCreateManyInput;

/** Only place that touches the asset tables (D-67 Phase 3). */
export class AssetsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  list(
    scope: WarehouseScope,
    q: { warehouseId?: string; kind?: string; status?: string; q?: string },
    cursor: string | undefined,
    take: number,
  ): Promise<AssetRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsAsset.findMany({
        where: {
          ...(q.warehouseId !== undefined
            ? { warehouseId: q.warehouseId }
            : scope === 'ALL'
              ? {}
              : { warehouseId: { in: [...scope] } }),
          ...(q.kind === undefined ? {} : { kind: q.kind as AssetRow['kind'] }),
          ...(q.status === undefined ? {} : { status: q.status as AssetStatus }),
          ...(q.q === undefined ? {} : { tag: { contains: q.q.toUpperCase() } }),
        },
        orderBy: { id: 'desc' },
        take,
        ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
      }),
    );
  }

  find(id: string, tx?: Tx): Promise<AssetRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsAsset.findUnique({ where: { id } }));
  }

  movements(assetId: string, take: number) {
    return withPrismaErrors(() =>
      this.db.wmsAssetMovement.findMany({ where: { assetId }, orderBy: { at: 'desc' }, take }),
    );
  }

  calibrations(assetId: string) {
    return withPrismaErrors(() =>
      this.db.wmsAssetCalibration.findMany({
        where: { assetId },
        orderBy: { validUntil: 'desc' },
        take: 20,
      }),
    );
  }

  createMany(tx: Tx, rows: Prisma.WmsAssetCreateManyInput[]) {
    return tx.wmsAsset.createManyAndReturn({ data: rows });
  }

  /** Row locks in id order (no deadlocks between two packers), then the rows. */
  private async lockIds(tx: Tx, where: Prisma.Sql): Promise<AssetRow[]> {
    const ids = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "warehouse_assets" WHERE ${where} ORDER BY "id" FOR UPDATE`;
    if (ids.length === 0) return [];
    return tx.wmsAsset.findMany({
      where: { id: { in: ids.map((r) => r.id) } },
      orderBy: { id: 'asc' },
    });
  }

  lockByTags(tx: Tx, tags: readonly string[]): Promise<AssetRow[]> {
    if (tags.length === 0) return Promise.resolve([]);
    return this.lockIds(tx, Prisma.sql`"tag" = ANY(${[...tags]})`);
  }

  lockByIds(tx: Tx, ids: readonly string[]): Promise<AssetRow[]> {
    if (ids.length === 0) return Promise.resolve([]);
    return this.lockIds(tx, Prisma.sql`"id" = ANY(${[...ids]}::uuid[])`);
  }

  lockPackedOf(
    tx: Tx,
    shipmentIds: readonly string[],
    transferIds: readonly string[] = [],
  ): Promise<AssetRow[]> {
    if (shipmentIds.length === 0 && transferIds.length === 0) return Promise.resolve([]);
    return this.lockIds(
      tx,
      Prisma.sql`("currentShipmentId" = ANY(${[...shipmentIds]}::uuid[]) OR "currentTransferId" = ANY(${[...transferIds]}::uuid[])) AND "status" = 'PACKED'`,
    );
  }

  /** D-67 Phase 7: assets travelling with a transfer (packed or issued to its trip). */
  lockOnTransfer(tx: Tx, transferId: string): Promise<AssetRow[]> {
    return this.lockIds(
      tx,
      Prisma.sql`"currentTransferId" = ${transferId}::uuid AND "status" IN ('PACKED', 'ISSUED')`,
    );
  }

  /** Assets handed to a trip (issued, returned or lost on it). */
  ofTrip(tripId: string): Promise<AssetRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsAsset.findMany({ where: { currentTripId: tripId }, orderBy: { tag: 'asc' } }),
    );
  }

  lockIssuedOnTrip(tx: Tx, tripId: string): Promise<AssetRow[]> {
    return this.lockIds(tx, Prisma.sql`"currentTripId" = ${tripId}::uuid AND "status" = 'ISSUED'`);
  }

  async update(tx: Tx, id: string, data: Prisma.WmsAssetUncheckedUpdateInput): Promise<AssetRow> {
    return tx.wmsAsset.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  /** Append-only; a repeated ISSUE of the same custody is skipped (partial unique). */
  async addMovements(tx: Tx, rows: readonly MovementInput[]): Promise<number> {
    if (rows.length === 0) return 0;
    return (await tx.wmsAssetMovement.createMany({ data: [...rows], skipDuplicates: true })).count;
  }

  addCalibration(tx: Tx, data: Prisma.WmsAssetCalibrationUncheckedCreateInput) {
    return tx.wmsAssetCalibration.create({ data });
  }

  // ── D-77 W10.10 / W10.11 cold-chain reads ──

  /** Kind × status counts of a warehouse. */
  countsOf(warehouseId: string) {
    return this.db.wmsAsset.groupBy({ by: ['kind', 'status'], where: { warehouseId }, _count: { _all: true } });
  }

  /** In-service loggers whose calibration ends on or before `to` (expired ones too when from is null). */
  loggersDue(scope: WarehouseScope, from: Date | null, to: Date, warehouseId?: string) {
    return this.db.wmsAsset.findMany({
      where: {
        ...(warehouseId !== undefined ? { warehouseId } : scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } }),
        kind: 'LOGGER',
        status: { notIn: ['RETIRED', 'LOST'] },
        calibratedUntil: from === null ? { lte: to } : { gte: from, lte: to },
      },
      select: { id: true, warehouseId: true, tag: true, model: true, calibratedUntil: true },
      orderBy: { calibratedUntil: 'asc' },
      take: 500,
    });
  }

  /** In-service loggers of a warehouse (calibration register). */
  loggers(warehouseId: string) {
    return this.db.wmsAsset.findMany({
      where: { warehouseId, kind: 'LOGGER', status: { notIn: ['RETIRED', 'LOST'] } },
      select: { id: true, tag: true, model: true, status: true, calibratedUntil: true },
      orderBy: { tag: 'asc' },
      take: 5000,
    });
  }

  /** Available coolant packs: conditioned since `fresh` vs not. */
  async coolantReady(warehouseId: string, fresh: Date) {
    const where = { warehouseId, kind: 'COOLANT' as const, status: 'AVAILABLE' as const };
    const [ready, total] = await Promise.all([
      this.db.wmsAsset.count({ where: { ...where, conditionedAt: { gte: fresh } } }),
      this.db.wmsAsset.count({ where }),
    ]);
    return { ready, notReady: total - ready };
  }

  /** D-78 C46: assets that came back from one shipment. */
  returnedOfShipment(shipmentId: string) {
    return this.db.$queryRaw<{ assetId: string; tag: string; kind: string; at: Date }[]>`
      SELECT a."id"::text AS "assetId", a."tag", a."kind"::text AS kind, m."at"
      FROM "warehouse_asset_movements" m JOIN "warehouse_assets" a ON a."id" = m."assetId"
      WHERE m."shipmentId" = ${shipmentId}::uuid AND m."kind" = 'RETURN' ORDER BY m."at"`;
  }
}
