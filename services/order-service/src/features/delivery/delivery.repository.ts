import { type Database, DeliveryReadModel } from '@farmx/database/client';
import type { DeliveryRates } from '@farmx/infra/delivery';

export interface NearestLane {
  warehouseId: string;
  stateCode: string;
  km: number;
  deliveryDays: number;
  outOfRoutePaise: number;
  estimated: boolean;
}

/** `order_delivery_rates`, `order_delivery_lanes`, `order_delivery_lane_chunks` (D-80 read models). */
export class DeliveryRepository extends DeliveryReadModel<DeliveryRates> {
  private readonly orderDb: Database;

  constructor({ db }: { db: Database }) {
    super(db, 'order');
    this.orderDb = db;
  }

  /**
   * The fee warehouse: the nearest ACTIVE warehouse with a lane to the PIN, stocked or not (pause
   * and daily caps only steer sourcing, so the fee stays steady). It must be able to invoice: an own
   * GSTIN, or the state of SELLER_GSTIN (same rule as inventory sourcing).
   */
  async nearestLane(pinCode: string, sellerStateCode: string): Promise<NearestLane | null> {
    const rows = await this.orderDb.$queryRaw<NearestLane[]>`
      SELECT l."warehouseId", w."stateCode", l."roadKm"::float8 AS "km", l."deliveryDays", l."outOfRoutePaise", l."estimated"
      FROM "order_delivery_lanes" l
      JOIN "order_warehouses" w ON w."warehouseId" = l."warehouseId"
      WHERE l."pinCode" = ${pinCode} AND w."status" = 'ACTIVE'
        AND (w."stateCode" = ${sellerStateCode} OR w."gstin" IS NOT NULL)
      ORDER BY l."roadKm", l."warehouseId"
      LIMIT 1`;
    return rows[0] ?? null;
  }
}
