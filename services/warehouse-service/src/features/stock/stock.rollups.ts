import type { Cradle } from '@fastify/awilix';

import type { AlertCandidate, AlertSource } from '../dashboard/index.js';
import { istToday } from '../../middleware/range.js';
import type { SnapshotRow } from './stock.rollups.repository.js';

const DAY = 86_400_000;
const IST = 330 * 60_000;
const WINDOW_MS = 60_000;
const ALERT_LIMIT = 2_000;
/** Velocity classes (issued units per 30 days); DEAD = nothing issued for deadDays. */
export const VELOCITY = { fast: 100, moderate: 20, deadDays: 90 } as const;

/** IST calendar day of an instant: `day` (DATE value) + its [from, to) instants. */
export const istDayOf = (now = new Date()) => {
  const from = istToday(now);
  return { day: new Date(from.getTime() + IST), from, to: new Date(from.getTime() + DAY) };
};

export type Snapshot = SnapshotRow & {
  accounting: number;
  stockValue: { amount: string; basis: 'SELLING' | 'MRP' | 'MIXED'; sellingPricedPct: number };
  nearExpiryBatches: number;
};

const pct = (part: number, whole: number) =>
  whole <= 0 ? 0 : Math.round((part / whole) * 1000) / 10;
export const valueBasis = (selling: number, priced: number) =>
  ({
    basis: selling === 0 ? 'MRP' : selling >= priced ? 'SELLING' : 'MIXED',
    sellingPricedPct: pct(selling, priced),
  }) as const;

/**
 * D-74 W1 read models from the stock ledger / summary: movement-daily (debounced job, full SET of
 * today + yesterday), the per-warehouse snapshot for the daily stats, and nightly velocity + ABC.
 */
export class StockRollups {
  private readonly noted = new Map<string, number>();

  constructor(
    private readonly deps: Pick<
      Cradle,
      'stockRollupsRepository' | 'runInTransaction' | 'jobsRuntime' | 'logger' | 'stockSettings'
    >,
  ) {}

  private get repo() {
    return this.deps.stockRollupsRepository;
  }

  /** Engine hook: one debounced `movement-daily` rebuild per warehouse per minute. */
  noteMovement(warehouseId: string): void {
    const now = Date.now();
    if ((this.noted.get(warehouseId) ?? 0) > now - WINDOW_MS) return;
    this.noted.set(warehouseId, now);
    void this.deps.jobsRuntime
      .enqueue(
        'movement-daily',
        { warehouseId },
        `md-${warehouseId}-${String(Math.floor(now / WINDOW_MS))}`,
        WINDOW_MS,
      )
      .catch((e: unknown) => {
        this.deps.logger.warn({ err: e, warehouseId }, 'movement-daily enqueue failed');
      });
  }

  /** Today + yesterday (late commits of yesterday land on the next run), one tx. */
  async rebuildMovements(warehouseId: string, now = new Date()): Promise<void> {
    const today = istDayOf(now);
    const yesterday = istDayOf(new Date(now.getTime() - DAY));
    await this.deps.runInTransaction(async (tx) => {
      for (const d of [yesterday, today])
        await this.repo.rebuildMovementDay(tx, warehouseId, d.day, d.from, d.to);
    });
  }

  /** Nightly: movement-daily of every warehouse + velocity / ABC. */
  async nightly(now = new Date()): Promise<{ warehouses: number }> {
    const ids = await this.repo.warehouses();
    for (const id of ids) {
      await this.rebuildMovements(id, now);
      await this.repo.refreshVelocity(id, VELOCITY, now);
    }
    return { warehouses: ids.length };
  }

  async snapshot(ids: readonly string[]): Promise<Map<string, Snapshot>> {
    const days = await this.deps.stockSettings.get('stock.nearExpiryDays');
    const [rows, near] = await Promise.all([
      this.repo.snapshot(ids),
      this.repo.nearExpiryBatches(ids, new Date(Date.now() + days * DAY)),
    ]);
    return new Map(
      rows.map((r) => [
        r.warehouseId,
        {
          ...r,
          accounting: r.physical - r.pendingGrn - r.rejected,
          stockValue: { amount: r.valueAmount, ...valueBasis(r.sellingPricedUnits, r.pricedUnits) },
          nearExpiryBatches: near.get(r.warehouseId) ?? 0,
        },
      ]),
    );
  }

  /** D-74 01.09 alert sources: stock levels (LOW / OUT) and near-expiry batches (EXPIRY). */
  alertSources(): AlertSource[] {
    return [
      {
        types: ['LOW_STOCK', 'OUT_OF_STOCK'],
        candidates: async () =>
          (await this.repo.stockLevelAlerts(ALERT_LIMIT)).map((r): AlertCandidate => {
            const out = r.available <= 0;
            return {
              warehouseId: r.warehouseId,
              type: out ? 'OUT_OF_STOCK' : 'LOW_STOCK',
              severity: out ? 'HIGH' : 'MEDIUM',
              dedupeKey: `${out ? 'OUT_OF_STOCK' : 'LOW_STOCK'}:${r.warehouseId}:${r.variantId}`,
              subject: { kind: 'SKU', id: r.variantId, label: r.name ?? r.sku ?? 'SKU' },
              detail: out
                ? `Out of stock (reorder level ${String(r.reorderLevel)})`
                : `${String(r.available)} available, reorder level ${String(r.reorderLevel)}`,
              action: { label: 'Create restock', kind: 'RESTOCK_PREFILL', refId: r.variantId },
            };
          }),
      },
      {
        types: ['EXPIRY'],
        candidates: async () => {
          const days = await this.deps.stockSettings.get('stock.nearExpiryDays');
          const now = Date.now();
          return (await this.repo.expiryAlerts(new Date(now + days * DAY), ALERT_LIMIT)).map(
            (r): AlertCandidate => {
              const left = Math.ceil((r.expiryDate.getTime() - now) / DAY);
              return {
                warehouseId: r.warehouseId,
                type: 'EXPIRY',
                severity: left <= 0 ? 'CRITICAL' : left <= 30 ? 'HIGH' : 'MEDIUM',
                dedupeKey: `EXPIRY:${r.warehouseId}:${r.batchId}`,
                subject: {
                  kind: 'BATCH',
                  id: r.batchId,
                  label: `${r.name ?? 'Batch'} · ${r.batchNo}`,
                },
                detail:
                  left <= 0
                    ? `${String(r.units)} units past expiry`
                    : `${String(r.units)} units expire in ${String(left)} days`,
                action: { label: 'Prioritise FEFO', kind: 'FEFO_ALLOCATE', refId: r.batchId },
              };
            },
          );
        },
      },
    ];
  }

  trend(ids: 'ALL' | readonly string[], from: Date, to: Date) {
    return this.repo.trend(ids, from, to);
  }
  trendOfVariant(ids: 'ALL' | readonly string[], variantId: string, from: Date, to: Date) {
    return this.repo.trendOfVariant(ids, variantId, from, to);
  }
  byCategory(ids: 'ALL' | readonly string[], from: Date, to: Date) {
    return this.repo.byCategory(ids, from, to);
  }
  dayByWarehouse(ids: 'ALL' | readonly string[], day: Date) {
    return this.repo.dayByWarehouse(ids, day);
  }
  async nearExpiryBatchCount(ids: 'ALL' | readonly string[]): Promise<number> {
    const days = await this.deps.stockSettings.get('stock.nearExpiryDays');
    return [
      ...(await this.repo.nearExpiryBatches(ids, new Date(Date.now() + days * DAY))).values(),
    ].reduce((a, b) => a + b, 0);
  }

  occupiedBins(ids: 'ALL' | readonly string[]) {
    return this.repo.occupiedBins(ids);
  }
  docsSince(ids: 'ALL' | readonly string[], from: Date) {
    return this.repo.docsSince(ids, from);
  }

  async velocity(ids: 'ALL' | readonly string[]) {
    const m = await this.repo.velocityCounts(ids);
    return {
      fast: m.get('FAST') ?? 0,
      moderate: m.get('MODERATE') ?? 0,
      slow: m.get('SLOW') ?? 0,
      dead: m.get('DEAD') ?? 0,
      unclassified: m.get(null) ?? 0,
      thresholds: {
        fastPer30d: VELOCITY.fast,
        moderatePer30d: VELOCITY.moderate,
        deadAfterDays: VELOCITY.deadDays,
      },
    };
  }

  async abc(ids: 'ALL' | readonly string[]) {
    const m = await this.repo.abcCounts(ids);
    return {
      a: m.get('A') ?? 0,
      b: m.get('B') ?? 0,
      c: m.get('C') ?? 0,
      unclassified: m.get(null) ?? 0,
    };
  }

  topMovers(ids: 'ALL' | readonly string[], limit: number) {
    return this.repo.topMovers(ids, limit);
  }
  slowMoving(ids: 'ALL' | readonly string[], days: number, limit: number) {
    return this.repo.slowMoving(ids, days, limit);
  }

  sorReturnDue(ids: 'ALL' | readonly string[]) {
    return this.repo.sorReturnDue(ids);
  }

  titlePending(ids: 'ALL' | readonly string[]) {
    return this.repo.titlePending(ids);
  }

  /** Units per age bucket: edges [30, 60, 90] → 0–30, 31–60, 61–90, > 90 days. */
  async ageing(ids: 'ALL' | readonly string[], edges: readonly number[], ownerType?: string) {
    const m = await this.repo.ageing(ids, edges, ownerType);
    const total = [...m.values()].reduce((a, b) => a + b.units, 0);
    return {
      totalUnits: total,
      buckets: [...edges, null].map((to, i) => {
        const v = m.get(i) ?? { units: 0, skus: 0, value: '0' };
        const from = i === 0 ? 0 : (edges[i - 1] ?? 0) + 1;
        return {
          key: to === null ? `>${String(edges.at(-1) ?? 0)}` : `${String(from)}-${String(to)}`,
          fromDays: from,
          toDays: to,
          units: v.units,
          skus: v.skus,
          value: v.value,
          sharePct: pct(v.units, total),
        };
      }),
    };
  }
}
