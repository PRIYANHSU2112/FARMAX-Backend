import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import type { Tx } from '../transaction.js';

/** One chunk of a warehouse's lane set (`logistics.delivery_lanes_changed.v1`). */
export interface LaneChunk {
  warehouseId: string;
  laneVersion: number;
  chunk: number;
  of: number;
  lanes: readonly object[];
}

export type LaneChunkOutcome = 'STALE' | 'DUPLICATE' | 'APPLIED' | 'COMPLETED';

/** The service's table prefix and its own warehouse table (holds `completeLaneVersion`). */
const TABLES = {
  order: { warehouses: 'order_warehouses', id: 'warehouseId' },
  inventory: { warehouses: 'inventory_warehouses', id: 'id' },
  warehouse: { warehouses: 'warehouse_warehouses', id: 'id' },
} as const;

/**
 * D-80: one service's copy of the published delivery rates and lanes
 * (`<prefix>_delivery_rates`, `_delivery_lanes`, `_delivery_lane_chunks`). Writes run inside the
 * inbox transaction; a version never goes back.
 */
export class DeliveryReadModel<Rates> {
  private readonly rates: Prisma.Sql;
  private readonly lanes: Prisma.Sql;
  private readonly chunks: Prisma.Sql;
  private readonly warehouses: Prisma.Sql;
  private readonly warehouseKey: Prisma.Sql;

  constructor(
    private readonly db: Pick<PrismaClient, '$queryRaw'>,
    prefix: keyof typeof TABLES,
  ) {
    const id = (name: string) => Prisma.raw(`"${name}"`);
    this.rates = id(`${prefix}_delivery_rates`);
    this.lanes = id(`${prefix}_delivery_lanes`);
    this.chunks = id(`${prefix}_delivery_lane_chunks`);
    this.warehouses = id(TABLES[prefix].warehouses);
    this.warehouseKey = id(TABLES[prefix].id);
  }

  /** Every version is kept (partial-cancel refunds reprice with the order's own version). */
  async applyRates(tx: Tx, version: number, publishedAt: Date, rates: Rates): Promise<boolean> {
    const n = await tx.$executeRaw`
      INSERT INTO ${this.rates} ("version", "snapshot", "publishedAt")
      VALUES (${version}, ${JSON.stringify(rates)}::jsonb, ${publishedAt})
      ON CONFLICT ("version") DO NOTHING`;
    return n > 0;
  }

  /** Inside a transaction pass its `tx`: a second connection could starve the pool. */
  async latestRates(tx?: Tx): Promise<Rates | null> {
    const rows = await (tx ?? this.db).$queryRaw<{ snapshot: Rates }[]>`
      SELECT "snapshot" FROM ${this.rates} ORDER BY "version" DESC LIMIT 1`;
    return rows[0]?.snapshot ?? null;
  }

  async ratesAt(version: number): Promise<Rates | null> {
    const rows = await this.db.$queryRaw<{ snapshot: Rates }[]>`
      SELECT "snapshot" FROM ${this.rates} WHERE "version" = ${version}`;
    return rows[0]?.snapshot ?? null;
  }

  /** Lanes to one PIN (any warehouse). */
  lanesTo(
    pinCode: string,
    tx?: Tx,
  ): Promise<{ warehouseId: string; km: number; deliveryDays: number }[]> {
    return (tx ?? this.db).$queryRaw<{ warehouseId: string; km: number; deliveryDays: number }[]>`
      SELECT "warehouseId", "roadKm"::float8 AS "km", "deliveryDays"
      FROM ${this.lanes} WHERE "pinCode" = ${pinCode}`;
  }

  /**
   * One lane chunk. The warehouse row is locked so chunks of one warehouse serialise (the count
   * that completes a version is exact). Older-version rows go only when every chunk is in.
   */
  async applyLaneChunk(tx: Tx, e: LaneChunk): Promise<LaneChunkOutcome> {
    const rows = await tx.$queryRaw<{ complete: number }[]>`
      SELECT "completeLaneVersion" AS "complete" FROM ${this.warehouses}
      WHERE ${this.warehouseKey} = ${e.warehouseId}::uuid FOR UPDATE`;
    const w = rows[0];
    // warehouse.upserted.v1 comes first; a chunk that overtakes it is retried by the inbox.
    if (w === undefined) throw new Error(`warehouse ${e.warehouseId} not projected yet; retry`);
    if (e.laneVersion <= w.complete) return 'STALE';
    const receipt = await tx.$executeRaw`
      INSERT INTO ${this.chunks} ("warehouseId", "laneVersion", "chunk", "of")
      VALUES (${e.warehouseId}::uuid, ${e.laneVersion}, ${e.chunk}, ${e.of})
      ON CONFLICT DO NOTHING`;
    if (receipt === 0) return 'DUPLICATE';
    if (e.lanes.length > 0)
      await tx.$executeRaw`
        INSERT INTO ${this.lanes} AS cur
          ("warehouseId", "pinCode", "roadKm", "deliveryDays", "outOfRoutePaise", "estimated", "laneVersion")
        SELECT ${e.warehouseId}::uuid, r."pinCode", r."roadKm"::numeric, r."deliveryDays",
               r."outOfRoutePaise", r."estimated", ${e.laneVersion}
        FROM jsonb_to_recordset(${JSON.stringify(e.lanes)}::jsonb)
          AS r("pinCode" text, "roadKm" float8, "deliveryDays" int, "outOfRoutePaise" int, "estimated" boolean)
        ON CONFLICT ("warehouseId", "pinCode") DO UPDATE SET
          "roadKm" = EXCLUDED."roadKm", "deliveryDays" = EXCLUDED."deliveryDays",
          "outOfRoutePaise" = EXCLUDED."outOfRoutePaise", "estimated" = EXCLUDED."estimated",
          "laneVersion" = EXCLUDED."laneVersion"
        WHERE cur."laneVersion" < EXCLUDED."laneVersion"`;
    const got = await tx.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS "n" FROM ${this.chunks}
      WHERE "warehouseId" = ${e.warehouseId}::uuid AND "laneVersion" = ${e.laneVersion}`;
    if ((got[0]?.n ?? 0) < e.of) return 'APPLIED';
    await tx.$executeRaw`
      DELETE FROM ${this.lanes}
      WHERE "warehouseId" = ${e.warehouseId}::uuid AND "laneVersion" < ${e.laneVersion}`;
    await tx.$executeRaw`
      UPDATE ${this.warehouses} SET "completeLaneVersion" = ${e.laneVersion}
      WHERE ${this.warehouseKey} = ${e.warehouseId}::uuid`;
    await tx.$executeRaw`
      DELETE FROM ${this.chunks}
      WHERE "warehouseId" = ${e.warehouseId}::uuid AND "laneVersion" <= ${e.laneVersion}`;
    return 'COMPLETED';
  }
}
