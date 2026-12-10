import { type Tx, withPrismaErrors } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { CategoryRow, CurrentRow, DailyRow, DaySums, StockDailyRow } from './stats.types.js';

const ymd = (d: Date): string => d.toISOString().slice(0, 10);

/** Only place that touches `warehouse_stock_current`, `_by_category` and `warehouse_daily_stats`. */
export class StatsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** Replace the snapshot of the given warehouses (current + categories) in one transaction. */
  async replace(
    tx: Tx,
    ids: readonly string[],
    current: readonly CurrentRow[],
    categories: readonly CategoryRow[],
  ): Promise<void> {
    await withPrismaErrors(async () => {
      await tx.wmsStockCurrent.deleteMany({ where: { warehouseId: { in: [...ids] } } });
      await tx.wmsStockByCategory.deleteMany({ where: { warehouseId: { in: [...ids] } } });
      if (current.length > 0) await tx.wmsStockCurrent.createMany({ data: [...current] });
      if (categories.length > 0) await tx.wmsStockByCategory.createMany({ data: [...categories] });
    });
  }

  /** Today's row per warehouse; the last refresh of the day wins. */
  async upsertDaily(tx: Tx, rows: readonly DailyRow[]): Promise<void> {
    for (const r of rows) {
      const day = new Date(`${r.day}T00:00:00Z`);
      const data = {
        onHand: r.onHand,
        available: r.available,
        reserved: r.reserved,
        openOrders: r.openOrders,
      };
      await withPrismaErrors(() =>
        tx.wmsDailyStats.upsert({
          where: { warehouseId_day: { warehouseId: r.warehouseId, day } },
          create: { warehouseId: r.warehouseId, day, ...data },
          update: data,
        }),
      );
    }
  }

  async current(ids: readonly string[]): Promise<Map<string, CurrentRow>> {
    if (ids.length === 0) return new Map();
    const rows = await withPrismaErrors(() =>
      this.db.wmsStockCurrent.findMany({ where: { warehouseId: { in: [...ids] } } }),
    );
    return new Map(
      rows.map((r) => [
        r.warehouseId,
        { ...r, usedKg: r.usedKg.toFixed(2), weightKnownPct: r.weightKnownPct.toFixed(1) },
      ]),
    );
  }

  categories(warehouseId: string): Promise<CategoryRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsStockByCategory.findMany({ where: { warehouseId }, orderBy: { onHand: 'desc' } }),
    );
  }

  /** D-74: only the WMS columns of today's row (the inventory pull keeps its own columns). */
  async upsertStockDaily(tx: Tx, rows: readonly StockDailyRow[]): Promise<void> {
    for (const { warehouseId, day: d, ...data } of rows) {
      const day = new Date(`${d}T00:00:00Z`);
      await withPrismaErrors(() =>
        tx.wmsDailyStats.upsert({ where: { warehouseId_day: { warehouseId, day } }, create: { warehouseId, day, ...data }, update: data }),
      );
    }
  }

  /** D-74 dashboards: per-day sums over the scope (≤ 92 days, PK range scan). */
  async daySums(ids: 'ALL' | readonly string[], from: string, to: string): Promise<DaySums[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsDailyStats.groupBy({
        by: ['day'],
        where: { day: { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) }, ...(ids === 'ALL' ? {} : { warehouseId: { in: [...ids] } }) },
        _sum: { openOrders: true, available: true, qcHold: true, physical: true, accounting: true, inbound: true, outbound: true, stockValue: true, nearExpiryBatches: true },
        orderBy: { day: 'asc' },
      }),
    );
    return rows.map((r) => ({
      day: ymd(r.day),
      openOrders: r._sum.openOrders ?? 0,
      available: r._sum.available ?? 0,
      qcHold: r._sum.qcHold ?? 0,
      physical: r._sum.physical ?? 0,
      accounting: r._sum.accounting ?? 0,
      inbound: r._sum.inbound ?? 0,
      outbound: r._sum.outbound ?? 0,
      stockValue: r._sum.stockValue?.toFixed(2) ?? '0.00',
      nearExpiryBatches: r._sum.nearExpiryBatches ?? 0,
    }));
  }

  /** Rows of one warehouse on the given local days (YYYY-MM-DD). */
  async daily(warehouseId: string, days: readonly string[]): Promise<Map<string, DailyRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsDailyStats.findMany({
        where: { warehouseId, day: { in: days.map((d) => new Date(`${d}T00:00:00Z`)) } },
      }),
    );
    return new Map(rows.map((r) => [ymd(r.day), { ...r, day: ymd(r.day) }]));
  }
}
