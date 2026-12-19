import type { Tx } from '@farmx/database';
import type { Database } from '@farmx/database/client';
import type { DeliveryRates } from '@farmx/infra/delivery';
import type { LogisticsDeliveryLanesChangedV1 } from '@farmx/infra/events';

export interface NearestLane {
  warehouseId: string;
  km: number;
  deliveryDays: number;
  outOfRoutePaise: number;
  estimated: boolean;
}

export type LaneChunkOutcome = 'STALE' | 'DUPLICATE' | 'APPLIED' | 'COMPLETED';

/** `order_delivery_rates`, `order_delivery_lanes`, `order_delivery_lane_chunks` (D-80 read models). */
export class DeliveryRepository {
  constructor(private readonly deps: { db: Database }) {}

  /** Every version is kept (partial-cancel refunds reprice with the order's own version). */
  async applyRates(tx: Tx, version: number, publishedAt: Date, rates: DeliveryRates) {
    const n = await tx.$executeRaw`
      INSERT INTO "order_delivery_rates" ("version", "snapshot", "publishedAt")
      VALUES (${version}, ${JSON.stringify(rates)}::jsonb, ${publishedAt})
      ON CONFLICT ("version") DO NOTHING`;
    return n > 0;
  }

  async latestRates(): Promise<DeliveryRates | null> {
    const row = await this.deps.db.orderDeliveryRates.findFirst({
      orderBy: { version: 'desc' },
      select: { snapshot: true },
    });
    return (row?.snapshot as DeliveryRates | undefined) ?? null;
  }

  async ratesAt(version: number): Promise<DeliveryRates | null> {
    const row = await this.deps.db.orderDeliveryRates.findUnique({
      where: { version },
      select: { snapshot: true },
    });
    return (row?.snapshot as DeliveryRates | undefined) ?? null;
  }

  /**
   * One lane chunk. The warehouse row is locked so chunks of one warehouse serialise (the count
   * that completes a version is exact). Older-version rows go only when every chunk is in.
   */
  async applyLaneChunk(tx: Tx, e: LogisticsDeliveryLanesChangedV1): Promise<LaneChunkOutcome> {
    const rows = await tx.$queryRaw<{ complete: number }[]>`
      SELECT "completeLaneVersion" AS "complete" FROM "order_warehouses"
      WHERE "warehouseId" = ${e.warehouseId}::uuid FOR UPDATE`;
    const w = rows[0];
    // warehouse.upserted.v1 comes first; a chunk that overtakes it is retried by the inbox.
    if (w === undefined) throw new Error(`warehouse ${e.warehouseId} not projected yet; retry`);
    if (e.laneVersion <= w.complete) return 'STALE';
    const receipt = await tx.$executeRaw`
      INSERT INTO "order_delivery_lane_chunks" ("warehouseId", "laneVersion", "chunk", "of")
      VALUES (${e.warehouseId}::uuid, ${e.laneVersion}, ${e.chunk}, ${e.of})
      ON CONFLICT DO NOTHING`;
    if (receipt === 0) return 'DUPLICATE';
    if (e.lanes.length > 0)
      await tx.$executeRaw`
        INSERT INTO "order_delivery_lanes"
          ("warehouseId", "pinCode", "roadKm", "deliveryDays", "outOfRoutePaise", "estimated", "laneVersion")
        SELECT ${e.warehouseId}::uuid, r."pinCode", r."roadKm"::numeric, r."deliveryDays",
               r."outOfRoutePaise", r."estimated", ${e.laneVersion}
        FROM jsonb_to_recordset(${JSON.stringify(e.lanes)}::jsonb)
          AS r("pinCode" text, "roadKm" float8, "deliveryDays" int, "outOfRoutePaise" int, "estimated" boolean)
        ON CONFLICT ("warehouseId", "pinCode") DO UPDATE SET
          "roadKm" = EXCLUDED."roadKm", "deliveryDays" = EXCLUDED."deliveryDays",
          "outOfRoutePaise" = EXCLUDED."outOfRoutePaise", "estimated" = EXCLUDED."estimated",
          "laneVersion" = EXCLUDED."laneVersion"
        WHERE "order_delivery_lanes"."laneVersion" < EXCLUDED."laneVersion"`;
    const got = await tx.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS "n" FROM "order_delivery_lane_chunks"
      WHERE "warehouseId" = ${e.warehouseId}::uuid AND "laneVersion" = ${e.laneVersion}`;
    if ((got[0]?.n ?? 0) < e.of) return 'APPLIED';
    await tx.$executeRaw`
      DELETE FROM "order_delivery_lanes"
      WHERE "warehouseId" = ${e.warehouseId}::uuid AND "laneVersion" < ${e.laneVersion}`;
    await tx.$executeRaw`
      UPDATE "order_warehouses" SET "completeLaneVersion" = ${e.laneVersion}
      WHERE "warehouseId" = ${e.warehouseId}::uuid`;
    await tx.$executeRaw`
      DELETE FROM "order_delivery_lane_chunks"
      WHERE "warehouseId" = ${e.warehouseId}::uuid AND "laneVersion" <= ${e.laneVersion}`;
    return 'COMPLETED';
  }

  /**
   * The fee warehouse: the nearest ACTIVE warehouse in the seller state with a lane to the PIN,
   * stocked or not (pause and daily caps only steer sourcing, so the fee stays steady).
   */
  async nearestLane(pinCode: string, sellerStateCode: string): Promise<NearestLane | null> {
    const rows = await this.deps.db.$queryRaw<NearestLane[]>`
      SELECT l."warehouseId", l."roadKm"::float8 AS "km", l."deliveryDays", l."outOfRoutePaise", l."estimated"
      FROM "order_delivery_lanes" l
      JOIN "order_warehouses" w ON w."warehouseId" = l."warehouseId"
      WHERE l."pinCode" = ${pinCode} AND w."status" = 'ACTIVE' AND w."stateCode" = ${sellerStateCode}
      ORDER BY l."roadKm", l."warehouseId"
      LIMIT 1`;
    return rows[0] ?? null;
  }
}
