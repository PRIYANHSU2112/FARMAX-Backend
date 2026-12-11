import {
  type MetricValue,
  istMonth,
  istMonthRange,
  kpiMetric,
  metric,
  pct,
  shiftMonth,
} from '@farmx/common/metrics';
import { type StatsRange, istRange, istToday, previousRange } from '@farmx/common/stats';
import { orderKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import { toPaise } from '../pricing/index.js';
import type {
  CohortCell,
  FarmMonthRow,
  FirstsRow,
  PharmaRow,
  SelfServiceRow,
  TerritoryRow,
} from './orders.metrics.repository.js';
import type { GmvDay } from './orders.types.js';

/**
 * D-76 marketplace metrics (farmX-matrix.pdf #1 GMV, #2 growth, #3 orders and AOV, #46 K1), all
 * from one query: GMV orders per India day × channel (`OrdersRepository.gmvDays`).
 */

/** Real-time metrics: 60 s. A period wholly in the past: 1 h (late cancellations still land). */
const LIVE_TTL_S = 60;
const PAST_TTL_S = 3_600;
const DAY_MS = 86_400_000;
const shiftDay = (day: string, by: number) =>
  new Date(Date.parse(day) + by * DAY_MS).toISOString().slice(0, 10);

interface Slice {
  orders: number;
  paise: number;
  priceChecked: number;
  priceOk: number;
}

/** Orders and GMV (rupees) of one bucket. */
export interface GmvPoint {
  orders: number;
  gmv: number;
}

const blank = (): Slice => ({ orders: 0, paise: 0, priceChecked: 0, priceOk: 0 });

const total = (rows: readonly GmvDay[]): Slice => {
  const s = blank();
  for (const r of rows) {
    s.orders += r.orders;
    s.paise += toPaise(r.gmv);
    s.priceChecked += r.priceChecked;
    s.priceOk += r.priceOk;
  }
  return s;
};

/** Rows per key; `seed` keys come first and stay even when empty (days or months without orders). */
const bucket = (
  rows: readonly GmvDay[],
  keyOf: (r: GmvDay) => string,
  seed: readonly string[] = [],
): [string, Slice][] => {
  const groups = new Map<string, GmvDay[]>(seed.map((k) => [k, []]));
  for (const r of rows) {
    const g = groups.get(keyOf(r));
    if (g === undefined) groups.set(keyOf(r), [r]);
    else g.push(r);
  }
  return [...groups].map(([k, g]) => [k, total(g)]);
};

const rupees = (paise: number): number => paise / 100;
const point = (s: Slice): GmvPoint => ({ orders: s.orders, gmv: rupees(s.paise) });
const aov = (s: Slice): number | null =>
  s.orders === 0 ? null : Math.round(s.paise / s.orders) / 100;

export interface MarketplaceMetrics extends StatsRange {
  /** The period of the same length just before, for `previous` / `changePct`. */
  previous: StatsRange;
  /** gmv, orders, aov, k1 (orders at published price). */
  metrics: MetricValue[];
  byDay: ({ date: string } & GmvPoint)[];
  byChannel: ({ channel: string } & GmvPoint)[];
  /** When the numbers were computed (ISO). */
  asOf: string;
}

/** `rows` cover `previousRange(range).from` … `range.to`. */
export const toMarketplace = (
  range: StatsRange,
  rows: readonly GmvDay[],
  asOf: string,
): MarketplaceMetrics => {
  const now = rows.filter((r) => r.date >= range.from);
  const cur = total(now);
  const before = total(rows.filter((r) => r.date < range.from));
  const days: string[] = [];
  for (let t = Date.parse(range.from); t <= Date.parse(range.to); t += DAY_MS)
    days.push(new Date(t).toISOString().slice(0, 10));
  return {
    from: range.from,
    to: range.to,
    previous: previousRange(range),
    metrics: [
      metric('gmv', 'INR', rupees(cur.paise), rupees(before.paise)),
      metric('orders', 'COUNT', cur.orders, before.orders),
      metric('aov', 'INR', aov(cur), aov(before)),
      // Unchecked orders (written before the check existed) are left out, not counted as failures.
      {
        ...kpiMetric('k1', 'K1', cur.priceOk, cur.priceChecked),
        previous: pct(before.priceOk, before.priceChecked),
      },
    ],
    byDay: bucket(now, (r) => r.date, days).map(([date, s]) => ({ date, ...point(s) })),
    byChannel: bucket(now, (r) => r.channel).map(([channel, s]) => ({ channel, ...point(s) })),
    asOf,
  };
};

export interface GrowthMetrics {
  month: string;
  /** This month: compared up to this day of each month (month to date); null = whole months. */
  throughDay: number | null;
  /** gmv (vs the month before = MoM), gmvYoy (vs the month a year before), orders, aov. */
  metrics: MetricValue[];
  /** The 13 months ending with `month` (oldest first), for the bar chart. */
  byMonth: ({ month: string } & GmvPoint)[];
  /** Channel mix of `month`; `sharePct` of its GMV. */
  byChannel: ({ channel: string; sharePct: number | null } & GmvPoint)[];
  asOf: string;
}

/** `rows` cover the 13 months `month − 12` … `month`; `today` is the India day (YYYY-MM-DD). */
export const toGrowth = (
  month: string,
  rows: readonly GmvDay[],
  today: string,
  asOf: string,
): GrowthMetrics => {
  const throughDay = month === today.slice(0, 7) ? Number(today.slice(8, 10)) : null;
  const upTo = (m: string) =>
    rows.filter(
      (r) => r.date.startsWith(m) && (throughDay === null || Number(r.date.slice(8)) <= throughDay),
    );
  const cur = total(upTo(month));
  const monthBefore = total(upTo(shiftMonth(month, -1)));
  const yearBefore = total(upTo(shiftMonth(month, -12)));
  const months = Array.from({ length: 13 }, (_, i) => shiftMonth(month, i - 12));
  return {
    month,
    throughDay,
    metrics: [
      metric('gmv', 'INR', rupees(cur.paise), rupees(monthBefore.paise)),
      metric('gmvYoy', 'INR', rupees(cur.paise), rupees(yearBefore.paise)),
      metric('orders', 'COUNT', cur.orders, monthBefore.orders),
      metric('aov', 'INR', aov(cur), aov(monthBefore)),
    ],
    byMonth: bucket(rows, (r) => r.date.slice(0, 7), months).map(([m, s]) => ({
      month: m,
      ...point(s),
    })),
    byChannel: bucket(upTo(month), (r) => r.channel).map(([channel, s]) => ({
      channel,
      ...point(s),
      sharePct: pct(s.paise, cur.paise),
    })),
    asOf,
  };
};

// ── Phase 3: farms, cohorts, liquidity, K4, K9 ──

const num = (v: string | number): number => Number(v);
const monthDay = (month: string) => `${month}-01`;
/** Number of cohorts in the retention grid (cohort × months since first order). */
export const COHORTS = 12;

/**
 * Primary node of an order (D-76): the warehouse holding most of its lines at reservation commit;
 * a tie goes to the larger quantity, then the lower id. null = not known.
 */
export const primaryNode = (
  lines: readonly { warehouseId: string; qty: number }[],
): string | null => {
  const by = new Map<string, { lines: number; qty: number }>();
  for (const l of lines) {
    const n = by.get(l.warehouseId) ?? { lines: 0, qty: 0 };
    by.set(l.warehouseId, { lines: n.lines + 1, qty: n.qty + l.qty });
  }
  let best: [string, { lines: number; qty: number }] | undefined;
  for (const e of by) {
    if (
      best === undefined ||
      e[1].lines > best[1].lines ||
      (e[1].lines === best[1].lines &&
        (e[1].qty > best[1].qty || (e[1].qty === best[1].qty && e[0] < best[0])))
    )
      best = e;
  }
  return best?.[0] ?? null;
};

export interface FarmMetrics {
  month: string;
  /**
   * activeFarms (GMV order in the last 30 days, live), spendPerFarm, ordersPerFarm (vs the month
   * before), repeatRate, daysToSecond, crossCategory (all farms, as of the nightly rollup),
   * gmvRetention (month-12 GMV ÷ month-1 GMV of the cohort that started 11 months before),
   * concentration (% of the month's GMV from its top 20 % of farms).
   */
  metrics: MetricValue[];
  /** 13 months ending with `month`: farms with an order, orders, GMV, spend per farm. */
  byMonth: {
    month: string;
    farms: number;
    orders: number;
    gmv: number;
    spendPerFarm: number | null;
  }[];
  asOf: string;
}

export const toFarms = (
  month: string,
  activeFarms: number,
  months: readonly FarmMonthRow[],
  firsts: FirstsRow,
  retention: readonly CohortCell[],
  asOf: string,
): FarmMetrics => {
  const at = new Map(months.map((r) => [r.month, r]));
  const perFarm = (r: FarmMonthRow | undefined, v: (r: FarmMonthRow) => number) =>
    r === undefined || r.farms === 0 ? null : Math.round((v(r) * 100) / r.farms) / 100;
  const cur = at.get(month);
  const prev = at.get(shiftMonth(month, -1));
  const share = (r: FarmMonthRow | undefined) =>
    r === undefined ? null : pct(num(r.topGmv), num(r.gmv));
  const m1 = retention.find((c) => c.age === 0);
  const m12 = retention.find((c) => c.age === 11);
  return {
    month,
    metrics: [
      metric('activeFarms', 'COUNT', activeFarms),
      metric(
        'spendPerFarm',
        'INR',
        perFarm(cur, (r) => num(r.gmv)),
        perFarm(prev, (r) => num(r.gmv)),
      ),
      metric(
        'ordersPerFarm',
        'COUNT',
        perFarm(cur, (r) => r.orders),
        perFarm(prev, (r) => r.orders),
      ),
      metric('repeatRate', 'PCT', pct(firsts.repeat, firsts.farms)),
      metric('daysToSecond', 'DAYS', firsts.medianDays),
      metric('crossCategory', 'PCT', pct(firsts.crossCategory, firsts.repeat)),
      metric(
        'gmvRetention',
        'PCT',
        m1 === undefined ? null : pct(m12 === undefined ? 0 : num(m12.gmv), num(m1.gmv)),
      ),
      metric('concentration', 'PCT', share(cur), share(prev)),
    ],
    byMonth: Array.from({ length: 13 }, (_, i) => shiftMonth(month, i - 12)).map((m) => {
      const r = at.get(m);
      return {
        month: m,
        farms: r?.farms ?? 0,
        orders: r?.orders ?? 0,
        gmv: r === undefined ? 0 : num(r.gmv),
        spendPerFarm: perFarm(r, (x) => num(x.gmv)),
      };
    }),
    asOf,
  };
};

export interface CohortRow {
  cohort: string;
  /** Farms whose first GMV order was in this month. */
  size: number;
  /** Months since the first order (0 = the first month), up to `month`. */
  cells: {
    age: number;
    farms: number;
    /** #32: % of the cohort that ordered in this month. */
    retainedPct: number | null;
    /** #33: % that ordered in every month so far (core action, not logins). */
    everyMonthPct: number | null;
    gmv: number;
    /** #34: this month's GMV as % of the cohort's first-month GMV. */
    gmvPct: number | null;
  }[];
}

export interface TerritoryRetention {
  kind: 'district' | 'node';
  /** District name or node (warehouse) id; null = not known. */
  key: string | null;
  /** M1 retention (ordered again the month after) of the oldest and the newest cohort seen. */
  oldest: { cohort: string; size: number; retainedPct: number | null } | null;
  newest: { cohort: string; size: number; retainedPct: number | null } | null;
}

export interface CohortMetrics {
  month: string;
  cohorts: CohortRow[];
  /** #35, cohorts of the 12 months before `month` (their M1 month has started). */
  territory: TerritoryRetention[];
  asOf: string;
}

export const toCohorts = (
  month: string,
  cells: readonly CohortCell[],
  territory: readonly TerritoryRow[],
  asOf: string,
): CohortMetrics => {
  const cohorts = Array.from({ length: COHORTS }, (_, i) => shiftMonth(month, i - COHORTS + 1)).map(
    (cohort): CohortRow => {
      const mine = cells.filter((c) => c.cohort === cohort);
      const first = mine.find((c) => c.age === 0);
      const size = first?.farms ?? 0;
      const gmv0 = first === undefined ? 0 : num(first.gmv);
      return {
        cohort,
        size,
        cells: mine.map((c) => ({
          age: c.age,
          farms: c.farms,
          retainedPct: pct(c.farms, size),
          everyMonthPct: pct(c.streak, size),
          gmv: num(c.gmv),
          gmvPct: pct(num(c.gmv), gmv0),
        })),
      };
    },
  );
  const groups = new Map<string, TerritoryRow[]>();
  for (const r of territory) {
    const k = `${r.kind}|${r.key ?? ''}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const side = (r: TerritoryRow | undefined) =>
    r === undefined ? null : { cohort: r.cohort, size: r.size, retainedPct: pct(r.active, r.size) };
  return {
    month,
    cohorts,
    territory: [...groups.values()].map((rows) => {
      const sorted = [...rows].sort((a, b) => a.cohort.localeCompare(b.cohort));
      return {
        kind: sorted[0]?.kind ?? 'district',
        key: sorted[0]?.key ?? null,
        oldest: side(sorted[0]),
        newest: side(sorted.length > 1 ? sorted[sorted.length - 1] : undefined),
      };
    }),
    asOf,
  };
};

export interface LiquidityMetrics {
  /**
   * liquidity: % of active SKUs (variants) with a unit sold in the last 30 days.
   * daysToFirstSale (#14): median days from listing to the first order, for SKUs listed since
   * 2026-12-10 whose first order was in the last 365 days (`numerator` = SKUs counted).
   */
  metrics: MetricValue[];
  /** Per root category (catalog id; the panel shows its name). */
  byCategory: { categoryId: string | null; active: number; sold: number; pct: number | null }[];
  asOf: string;
}

/** #14: listing → first order in days, first orders within the last 365 days only. */
export const firstSaleDays = (
  listed: readonly { variantId: string; listedAt: Date }[],
  firsts: ReadonlyMap<string, Date>,
  now: Date,
): number[] =>
  listed.flatMap((l) => {
    const at = firsts.get(l.variantId);
    if (at === undefined || at.getTime() < now.getTime() - 365 * DAY_MS) return [];
    return [Math.max(0, Math.round(((at.getTime() - l.listedAt.getTime()) / DAY_MS) * 10) / 10)];
  });

const medianOf = (xs: readonly number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1
    ? (s[mid] ?? null)
    : Math.round((((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2) * 10) / 10;
};

export const toLiquidity = (
  rows: readonly { categoryId: string | null; active: number; sold: number }[],
  asOf: string,
  firstSale: readonly number[] = [],
): LiquidityMetrics => {
  const active = rows.reduce((n, r) => n + r.active, 0);
  const sold = rows.reduce((n, r) => n + r.sold, 0);
  return {
    metrics: [
      metric('liquidity', 'PCT', pct(sold, active)),
      { ...metric('daysToFirstSale', 'DAYS', medianOf(firstSale)), numerator: firstSale.length },
    ],
    byCategory: rows.map((r) => ({ ...r, pct: pct(r.sold, r.active) })),
    asOf,
  };
};

export interface RxMetrics extends StatsRange {
  previous: StatsRange;
  /** k4 (Rx GMV ÷ pharma GMV, ₹), pharmaGmv, rxGmv, rxBlocked (#64 count), rxRouted (#64 %). */
  metrics: MetricValue[];
  asOf: string;
}

export const toRx = (
  range: StatsRange,
  cur: PharmaRow,
  before: PharmaRow,
  blocks: { blocked: number; routed: number },
  asOf: string,
): RxMetrics => ({
  from: range.from,
  to: range.to,
  previous: previousRange(range),
  metrics: [
    {
      ...kpiMetric('k4', 'K4', num(cur.rxGmv), num(cur.pharmaGmv)),
      previous: pct(num(before.rxGmv), num(before.pharmaGmv)),
    },
    metric('pharmaGmv', 'INR', num(cur.pharmaGmv), num(before.pharmaGmv)),
    metric('rxGmv', 'INR', num(cur.rxGmv), num(before.rxGmv)),
    metric('rxBlocked', 'COUNT', blocks.blocked),
    metric('rxRouted', 'PCT', pct(blocks.routed, blocks.blocked)),
  ],
  asOf,
});

export interface SelfServiceMetrics extends StatsRange {
  previous: StatsRange;
  /** k9 (orders not ASSISTED and with no ticket within 7 days), assisted, ticketed. */
  metrics: MetricValue[];
  asOf: string;
}

const selfServed = (r: SelfServiceRow) => r.orders - r.assisted - r.ticketed;

export const toSelfService = (
  range: StatsRange,
  cur: SelfServiceRow,
  before: SelfServiceRow,
  asOf: string,
): SelfServiceMetrics => ({
  from: range.from,
  to: range.to,
  previous: previousRange(range),
  metrics: [
    {
      ...kpiMetric('k9', 'K9', selfServed(cur), cur.orders),
      previous: pct(selfServed(before), before.orders),
    },
    metric('assisted', 'COUNT', cur.assisted, before.assisted),
    metric('ticketed', 'COUNT', cur.ticketed, before.ticketed),
  ],
  asOf,
});

export interface FarmRowsPage {
  limit: number;
  items: {
    farmId: string;
    farmCode: string | null;
    name: string | null;
    persona: string | null;
    territoryCode: string | null;
    orders: number;
    gmv: string;
  }[];
  nextCursor: string | null;
}

type Deps = Pick<
  Cradle,
  | 'ordersRepository'
  | 'ordersMetricsRepository'
  | 'projectionsService'
  | 'cartService'
  | 'settingsService'
  | 'runInTransaction'
  | 'cache'
  | 'logger'
>;

/** GET /admin/orders/metrics/* (reports.view). Cached; Redis down = computed directly. */
export class OrdersMetricsService {
  constructor(private readonly deps: Deps) {}

  marketplace(range: StatsRange): Promise<MarketplaceMetrics> {
    return this.cached(['marketplace', range.from, range.to], range.to, async () => {
      const rows = await this.deps.ordersRepository.gmvDays(
        istRange({ from: previousRange(range).from, to: range.to }),
      );
      return toMarketplace(range, rows, new Date().toISOString());
    });
  }

  growth(month = istMonth()): Promise<GrowthMetrics> {
    return this.cached(['growth', month], `${month}-31`, async () => {
      const rows = await this.deps.ordersRepository.gmvDays({
        gte: istMonthRange(shiftMonth(month, -12)).gte,
        lt: istMonthRange(month).lt,
      });
      return toGrowth(month, rows, istToday(), new Date().toISOString());
    });
  }

  /** #23 active, #25–#29 (nightly rollup + live active farms). */
  farms(month = istMonth()): Promise<FarmMetrics> {
    return this.cached(['farms', month], '', async () => {
      const r = this.deps.ordersMetricsRepository;
      const cohort = monthDay(shiftMonth(month, -11));
      const [active, months, firsts, retention] = await Promise.all([
        r.activeFarms(istRange({ from: shiftDay(istToday(), -29), to: istToday() }).gte),
        r.farmMonths(Array.from({ length: 13 }, (_, i) => monthDay(shiftMonth(month, i - 12)))),
        r.firsts(),
        r.cohortCells(cohort, cohort),
      ]);
      return toFarms(month, active, months, firsts, retention, new Date().toISOString());
    });
  }

  /** #32–#35: the 12 cohorts ending with `month`. */
  cohorts(month = istMonth()): Promise<CohortMetrics> {
    return this.cached(['cohorts', month], '', async () => {
      const from = monthDay(shiftMonth(month, 1 - COHORTS));
      const r = this.deps.ordersMetricsRepository;
      const [cells, territory] = await Promise.all([
        r.cohortCells(from, monthDay(month)),
        r.territory(monthDay(shiftMonth(month, -COHORTS)), monthDay(shiftMonth(month, -1))),
      ]);
      return toCohorts(month, cells, territory, new Date().toISOString());
    });
  }

  /** #9 supply liquidity: active variants with a unit sold in the last 30 days. */
  liquidity(): Promise<LiquidityMetrics> {
    return this.cached(['liquidity', istToday()], '', async () => {
      const [sold, listed] = await Promise.all([
        this.deps.ordersMetricsRepository.soldVariants(
          istRange({ from: shiftDay(istToday(), -29), to: istToday() }).gte,
        ),
        this.deps.projectionsService.listed(),
      ]);
      const [rows, firsts] = await Promise.all([
        this.deps.projectionsService.liquidity(sold),
        this.deps.ordersMetricsRepository.firstSales(listed.map((l) => l.variantId)),
      ]);
      const now = new Date();
      return toLiquidity(rows, now.toISOString(), firstSaleDays(listed, firsts, now));
    });
  }

  /** K4 + #64 over a day range. */
  rx(range: StatsRange): Promise<RxMetrics> {
    return this.cached(['rx', range.from, range.to], range.to, async () => {
      const { pharmaCategoryIds } = await this.deps.settingsService.current();
      const cur = istRange(range);
      const prev = istRange(previousRange(range));
      const r = this.deps.ordersMetricsRepository;
      const [now, before, blocks] = await Promise.all([
        r.pharma(cur.gte, cur.lt, pharmaCategoryIds),
        r.pharma(prev.gte, prev.lt, pharmaCategoryIds),
        this.deps.cartService.rxBlockStats(cur.gte, cur.lt),
      ]);
      return toRx(range, now, before, blocks, new Date().toISOString());
    });
  }

  /** K9 over a day range. */
  selfService(range: StatsRange): Promise<SelfServiceMetrics> {
    return this.cached(['self-service', range.from, range.to], range.to, async () => {
      const cur = istRange(range);
      const prev = istRange(previousRange(range));
      const r = this.deps.ordersMetricsRepository;
      const [now, before] = await Promise.all([
        r.selfService(cur.gte, cur.lt),
        r.selfService(prev.gte, prev.lt),
      ]);
      return toSelfService(range, now, before, new Date().toISOString());
    });
  }

  /** Drill rows behind the farm tiles and cohort cells: farms of `month` by GMV (keyset). */
  async farmRows(q: {
    month: string;
    cohort?: string;
    /** `<gmv>_<farmId>` of the last row of the previous page. */
    cursor?: string;
    limit: number;
  }): Promise<FarmRowsPage> {
    const [gmv, farmId] = q.cursor?.split('_') ?? [];
    const rows = await this.deps.ordersMetricsRepository.farmRows(
      monthDay(q.month),
      q.cohort === undefined ? undefined : monthDay(q.cohort),
      gmv === undefined || farmId === undefined ? undefined : { gmv, farmId },
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    const labels = new Map(
      (await this.deps.projectionsService.farmLabels(page.map((r) => r.farmId))).map((f) => [
        f.farmId,
        f,
      ]),
    );
    const last = page[page.length - 1];
    return {
      limit: q.limit,
      items: page.map((r) => {
        const f = labels.get(r.farmId);
        return {
          farmId: r.farmId,
          farmCode: f?.farmCode ?? null,
          name: f?.name ?? null,
          persona: f?.category ?? null,
          territoryCode: f?.territoryCode ?? null,
          orders: r.orders,
          gmv: r.gmv,
        };
      }),
      nextCursor: rows.length > q.limit && last !== undefined ? `${last.gmv}_${last.farmId}` : null,
    };
  }

  /** support-service load denominator (internal). */
  orderCount(range: StatsRange): Promise<number> {
    const r = istRange(range);
    return this.deps.ordersMetricsRepository.orderCount(r.gte, r.lt);
  }

  /** metrics-rollup job (01:30 IST + on boot): rebuilds the farm rollups. */
  async rollup(): Promise<void> {
    const started = Date.now();
    const n = await this.deps.runInTransaction((tx) =>
      this.deps.ordersMetricsRepository.rebuildFarmRollups(tx),
    );
    this.deps.logger.info({ ...n, ms: Date.now() - started }, 'order metrics rollup done');
  }

  /** '' = a rollup-backed read: 1 h. */
  private cached<T>(parts: string[], lastDay: string, load: () => Promise<T>): Promise<T> {
    const ttl = lastDay >= istToday() ? LIVE_TTL_S : PAST_TTL_S;
    return this.deps.cache.getOrSet(orderKeys.adminMetrics(...parts), ttl, load);
  }
}
