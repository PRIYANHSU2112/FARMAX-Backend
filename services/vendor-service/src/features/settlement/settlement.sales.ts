import type { Cradle } from '@fastify/awilix';

import { istAt, istDay } from '../../adapters/clock.js';
import type { MonthRow, SkuSales, WeekRow } from './settlement.sales.repository.js';

const DAY_MS = 86_400_000;
const GEO_BATCH = 500;
/** Nightly budget for the order lookups (a first run after deploy can be large: it resumes next night). */
const GEO_BUDGET_MS = 4 * 60_000;
const FULL_WEEKS = 156;

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const mondayOf = (day: string) => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
const monthsBack = (day: string, n: number) => {
  const i = Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1 - n;
  return `${String(Math.floor(i / 12))}-${String((i % 12) + 1).padStart(2, '0')}-01`;
};

/**
 * D-79 P10 own-sales read models (demand forecast, territory off-take, home off-take, reports).
 * Nightly: buyer geo of new orders (order-service), then the weekly / monthly rollups. Sundays
 * (and the first run) rebuild three years, so late payables are picked up within a week.
 */
export class SettlementSales {
  constructor(private readonly deps: Pick<Cradle, 'settlementSalesRepository' | 'upstreams' | 'logger'>) {}

  private get repo() {
    return this.deps.settlementSalesRepository;
  }

  async nightly(now: Date = new Date()): Promise<{ full: boolean; geo: number; weeks: number; months: number }> {
    const today = istDay(now);
    const full = new Date(`${today}T00:00:00Z`).getUTCDay() === 0 || !(await this.repo.hasRollups());
    const fromMonday = mondayOf(addDays(today, full ? -7 * FULL_WEEKS : -21));
    const fromMonth = full ? monthsBack(fromMonday, 0) : monthsBack(today, 2);
    const monthsSince = istAt(fromMonth, '00:00');
    const geo = await this.fillGeo(monthsSince);
    const done = await this.repo.rebuild(fromMonday, fromMonth, istAt(fromMonday, '00:00'), monthsSince);
    this.deps.logger.info({ full, geo, ...done }, 'vendor sales rollups rebuilt');
    return { full, geo, ...done };
  }

  /** Buyer farm + district of orders not looked up yet; an order order-service does not know is stored empty. */
  private async fillGeo(since: Date): Promise<number> {
    const started = Date.now();
    let total = 0;
    while (Date.now() - started < GEO_BUDGET_MS) {
      const ids = await this.repo.geoPending(since, GEO_BATCH);
      if (ids.length === 0) break;
      let found: { orderId: string; farmId: string; district: string | null }[];
      try {
        found = await this.deps.upstreams.call('order', 'POST', '/internal/orders/geo', { ids });
      } catch (err) {
        this.deps.logger.warn({ err }, 'order geo unavailable; territory off-take waits for the next run');
        break;
      }
      const byId = new Map(found.map((g) => [g.orderId, g]));
      await this.repo.saveGeo(ids.map((orderId) => ({ orderId, farmId: byId.get(orderId)?.farmId ?? null, district: byId.get(orderId)?.district ?? null })));
      total += ids.length;
      if (ids.length < GEO_BATCH) break;
    }
    return total;
  }

  weeks(vendorId: string, since: string, variantId?: string): Promise<WeekRow[]> {
    return this.repo.weeks(vendorId, since, variantId);
  }

  skuSummary(vendorId: string, yearAgo: string): Promise<{ variantId: string; firstWeek: Date; units: number }[]> {
    return this.repo.skuSummary(vendorId, yearAgo);
  }

  months(vendorId: string, fromMonth: string, variantId?: string): Promise<MonthRow[]> {
    return this.repo.months(vendorId, fromMonth, variantId);
  }

  monthTotals(vendorId: string, fromMonth: string): Promise<{ month: Date; qty: number }[]> {
    return this.repo.monthTotals(vendorId, fromMonth);
  }

  salesBySku(vendorId: string, from: Date, to: Date): Promise<SkuSales[]> {
    return this.repo.salesBySku(vendorId, from, to);
  }
}
