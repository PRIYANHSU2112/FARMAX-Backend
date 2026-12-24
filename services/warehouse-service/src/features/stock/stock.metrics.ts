import {
  type MetricValue,
  PLATFORM_KPIS,
  changePct,
  istMonth,
  kpiState,
  metric,
  pct,
  unavailable,
  shiftMonth,
} from '@farmx/common/metrics';
import { type StatsRange, istRange, istToday, previousRange } from '@farmx/common/stats';
import { warehouseKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import type { NodeLoss } from '../../adapters/vendor-client.js';

import type {
  PositionRisk,
  SellBand,
  VendorFactRow,
  VendorFirstRow,
  WriteOffGroup,
} from './stock.metrics.repository.js';

const LIVE_TTL_S = 60;
const PAST_TTL_S = 3600;
/** Vendor facts: months re-read each night (late dispatch changes). */
const VENDOR_REBUILD_DAYS = 35;
const DAY_MS = 86_400_000;

/** Decimal text (rupees) → paise, exact for 2 decimals. */
const paise = (s: string): number => {
  const [w = '0', f = ''] = s.split('.');
  const sign = w.startsWith('-') ? -1 : 1;
  return sign * (Math.abs(Number(w)) * 100 + Number(f.padEnd(2, '0').slice(0, 2)));
};
const rupees = (p: number) => Math.round(p) / 100;
const inr = (s: string) => rupees(paise(s));
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
/** YYYY-MM → months since year 0 (month arithmetic without dates). */
const monthIndex = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7));

// ── #52–58 stock risk ──

export const SELL_BANDS = ['D0_30', 'D31_60', 'D61_90', 'D91_180', 'D181_PLUS'] as const;

export interface StockRiskInput {
  positions: PositionRisk;
  sold: { units: number; value: string };
  bands: readonly SellBand[];
  k14: { sold: number; left: number; remaining: number };
  k14Prev: { sold: number; left: number; remaining: number };
  expiryWriteOffs: { units: number; value: string };
  expiryWriteOffsPrev: { units: number; value: string };
  stockouts: readonly { warehouseId: string; skuDays: number; skus: number }[];
  stockoutsPrev: readonly { warehouseId: string; skuDays: number; skus: number }[];
}

export interface StockRiskReport {
  from: string;
  to: string;
  /**
   * k14 (near-expiry sold), sellThrough60, nearExpiryValue (T1–T3), consignmentFlagged (SOR ₹), deadStockValue, deadStockSkus,
   * dueForReturnValue, expiryWriteOffs (units), expiryWriteOffValue, stockoutSkuDays.
   */
  metrics: MetricValue[];
  /** #52 SOR stock (₹ at selling price, else MRP). Settled vs pending waits for vendor settlement. */
  consignment: { slice: 'UNSOLD' | 'FLAGGED' | 'SOLD'; units: number; value: number }[];
  /** #53 SOR sell-through by age of the receipt. */
  sellThrough: {
    band: (typeof SELL_BANDS)[number];
    received: number;
    issued: number;
    pct: number | null;
  }[];
  /** #54 T1 = 61–90, T2 = 31–60, T3 = 0–30 days to expiry. */
  ladder: { tier: 'T1' | 'T2' | 'T3'; units: number; value: number }[];
  /** #56 */
  dead: { units: number; value: number; skus: number };
  dueForReturn: { units: number; value: number; skus: number };
  /** #58 SKU-days with nothing available, per node. */
  stockouts: { warehouseId: string; skuDays: number; skus: number }[];
  unpricedUnits: number;
  asOf: string;
}

const k14Metric = (cur: StockRiskInput['k14'], prev: StockRiskInput['k14']): MetricValue => {
  const d = cur.sold + cur.left + cur.remaining;
  const pd = prev.sold + prev.left + prev.remaining;
  const value = pct(cur.sold, d);
  const previous = pct(prev.sold, pd);
  return {
    key: 'k14',
    kpi: 'K14',
    unit: 'PCT',
    value,
    previous,
    changePct: changePct(value, previous),
    numerator: cur.sold,
    denominator: d,
    target: PLATFORM_KPIS.K14.target,
    state: kpiState('K14', value),
    available: true,
  };
};

export const toStockRisk = (
  range: StatsRange,
  i: StockRiskInput,
  asOf: string,
): StockRiskReport => {
  const p = i.positions;
  const at = new Map(i.bands.map((b) => [b.band, b]));
  const bands = SELL_BANDS.map((band) => {
    const b = at.get(band);
    const received = b?.received ?? 0;
    const issued = b?.issued ?? 0;
    return { band, received, issued, pct: pct(issued, received) };
  });
  const old = bands.filter((b) => b.band !== 'D0_30' && b.band !== 'D31_60');
  // 60-day check: receipts at least 60 days old (D61_90 onwards; D31_60 also holds day 60 itself).
  const oldReceived = old.reduce((a, b) => a + b.received, 0);
  const oldIssued = old.reduce((a, b) => a + b.issued, 0);
  const ladderValue = paise(p.t1Value) + paise(p.t2Value) + paise(p.t3Value);
  const skuDays = (rows: StockRiskInput['stockouts']) => rows.reduce((a, r) => a + r.skuDays, 0);
  return {
    from: range.from,
    to: range.to,
    metrics: [
      k14Metric(i.k14, i.k14Prev),
      {
        ...metric('sellThrough60', 'PCT', pct(oldIssued, oldReceived)),
        numerator: oldIssued,
        denominator: oldReceived,
      },
      metric('nearExpiryValue', 'INR', rupees(ladderValue)),
      metric('consignmentFlagged', 'INR', inr(p.sorFlaggedValue)),
      metric('deadStockValue', 'INR', inr(p.deadValue)),
      metric('deadStockSkus', 'COUNT', p.deadSkus),
      metric('dueForReturnValue', 'INR', inr(p.dueValue)),
      metric('expiryWriteOffs', 'COUNT', i.expiryWriteOffs.units, i.expiryWriteOffsPrev.units),
      metric(
        'expiryWriteOffValue',
        'INR',
        inr(i.expiryWriteOffs.value),
        inr(i.expiryWriteOffsPrev.value),
      ),
      metric('stockoutSkuDays', 'COUNT', skuDays(i.stockouts), skuDays(i.stockoutsPrev)),
    ],
    consignment: [
      { slice: 'UNSOLD', units: p.sorUnsoldUnits, value: inr(p.sorUnsoldValue) },
      { slice: 'FLAGGED', units: p.sorFlaggedUnits, value: inr(p.sorFlaggedValue) },
      { slice: 'SOLD', units: i.sold.units, value: inr(i.sold.value) },
    ],
    sellThrough: bands,
    ladder: [
      { tier: 'T1', units: p.t1Units, value: inr(p.t1Value) },
      { tier: 'T2', units: p.t2Units, value: inr(p.t2Value) },
      { tier: 'T3', units: p.t3Units, value: inr(p.t3Value) },
    ],
    dead: { units: p.deadUnits, value: inr(p.deadValue), skus: p.deadSkus },
    dueForReturn: { units: p.dueUnits, value: inr(p.dueValue), skus: p.dueSkus },
    stockouts: [...i.stockouts].sort((a, b) => b.skuDays - a.skuDays),
    unpricedUnits: p.unpricedUnits,
    asOf,
  };
};

/** Live "today" stock-outs added to the nightly rows (today is never in the table yet). */
export const mergeStockouts = (
  rows: readonly { warehouseId: string; skuDays: number; skus: number }[],
  today: readonly { warehouseId: string; skus: number }[],
) => {
  const out = new Map(rows.map((r) => [r.warehouseId, { ...r }]));
  for (const t of today) {
    const r = out.get(t.warehouseId) ?? { warehouseId: t.warehouseId, skuDays: 0, skus: 0 };
    out.set(t.warehouseId, { ...r, skuDays: r.skuDays + t.skus, skus: Math.max(r.skus, t.skus) });
  }
  return [...out.values()];
};

// ── #50 K5 ──

export interface WriteOffReport {
  from: string;
  to: string;
  /**
   * k5 = ₹ at cost (valuation: latest WAC, else last PO rate) of write-offs FarmX pays for; its state counts the
   * write-offs, so any write-off is danger even when not valued. writeOffUnits, unvaluedUnits.
   */
  metrics: MetricValue[];
  byReason: {
    ownerType: string;
    fromStatus: string | null;
    units: number;
    value: number;
    unvaluedUnits: number;
  }[];
  byNode: { warehouseId: string; units: number; value: number; unvaluedUnits: number }[];
  asOf: string;
}

const valued = (rows: readonly WriteOffGroup[], costs: ReadonlyMap<string, string>) =>
  rows.map((r) => {
    const cost = r.ownerType === 'FARMX' ? costs.get(`${r.warehouseId}:${r.variantId}`) : undefined;
    return {
      ...r,
      paise: cost === undefined ? 0 : paise(cost) * r.units,
      // Units whose loss is booked cost nothing more when they are destroyed.
      unvalued: cost === undefined && r.ownerType !== 'LOSS_BOOKED' ? r.units : 0,
    };
  });

/** D-77: FarmX-borne SOR / JIT loss per node (vendor LOSS payables, D-84: and units it kept). null = vendor-service down. */
export interface LossTotals {
  cur: readonly NodeLoss[] | null;
  prev: readonly NodeLoss[] | null;
}

/**
 * SOR / JIT rows are valued at the vendor's LOSS payable ₹ (D-77: the vendor is paid for loss in
 * FarmX custody), per node; units it covers leave `unvaluedUnits`.
 */
const withLoss = (rows: ReturnType<typeof valued>, loss: readonly NodeLoss[] | null) => {
  const left = new Map(
    (loss ?? []).map((l) => [l.warehouseId ?? '', { paise: l.amountPaise, qty: l.qty }]),
  );
  const out = rows.map((r) => {
    const l = r.ownerType === 'FARMX' ? undefined : left.get(r.warehouseId);
    if (l === undefined) return r;
    const covered = Math.min(r.unvalued, l.qty);
    left.set(r.warehouseId, { paise: 0, qty: l.qty - covered });
    return { ...r, paise: r.paise + l.paise, unvalued: r.unvalued - covered };
  });
  // Loss of a node with no matching write-off row in the range (posted across the boundary): ₹ only.
  for (const [warehouseId, l] of left)
    if (l.paise !== 0)
      out.push({
        warehouseId,
        variantId: '',
        ownerType: 'SOR',
        fromStatus: null,
        units: 0,
        events: 0,
        paise: l.paise,
        unvalued: 0,
      });
  return out;
};

export const toWriteOff = (
  range: StatsRange,
  cur: readonly WriteOffGroup[],
  prev: readonly WriteOffGroup[],
  costs: ReadonlyMap<string, string>,
  asOf: string,
  loss: LossTotals = { cur: [], prev: [] },
): WriteOffReport => {
  const c = withLoss(valued(cur, costs), loss.cur);
  const pv = withLoss(valued(prev, costs), loss.prev);
  const sum = <T>(rows: readonly T[], f: (r: T) => number) => rows.reduce((a, r) => a + f(r), 0);
  const events = sum(c, (r) => r.events);
  const value = rupees(sum(c, (r) => r.paise));
  const previous = rupees(sum(pv, (r) => r.paise));
  const lossOf = (l: readonly NodeLoss[] | null) =>
    l === null ? null : rupees(l.reduce((a, x) => a + x.amountPaise, 0));
  const group = <K extends string>(key: (r: (typeof c)[number]) => K) => {
    const m = new Map<K, { units: number; paise: number; unvalued: number }>();
    for (const r of c) {
      const g = m.get(key(r)) ?? { units: 0, paise: 0, unvalued: 0 };
      m.set(key(r), {
        units: g.units + r.units,
        paise: g.paise + r.paise,
        unvalued: g.unvalued + r.unvalued,
      });
    }
    return m;
  };
  return {
    from: range.from,
    to: range.to,
    metrics: [
      {
        key: 'k5',
        kpi: 'K5',
        unit: 'INR',
        value,
        previous,
        changePct: changePct(value, previous),
        numerator: events,
        target: PLATFORM_KPIS.K5.target,
        state: kpiState('K5', events),
        available: true,
      },
      metric(
        'writeOffUnits',
        'COUNT',
        sum(c, (r) => r.units),
        sum(pv, (r) => r.units),
      ),
      metric(
        'unvaluedUnits',
        'COUNT',
        sum(c, (r) => r.unvalued),
      ),
      loss.cur === null
        ? unavailable('sorLossValue', 'INR', 'vendor-service unavailable')
        : metric('sorLossValue', 'INR', lossOf(loss.cur), lossOf(loss.prev)),
    ],
    byReason: [...group((r) => `${r.ownerType}|${r.fromStatus ?? ''}`)].map(([k, g]) => {
      const [ownerType = '', fromStatus = ''] = k.split('|');
      return {
        ownerType,
        fromStatus: fromStatus === '' ? null : fromStatus,
        units: g.units,
        value: rupees(g.paise),
        unvaluedUnits: g.unvalued,
      };
    }),
    byNode: [...group((r) => r.warehouseId)].map(([warehouseId, g]) => ({
      warehouseId,
      units: g.units,
      value: rupees(g.paise),
      unvaluedUnits: g.unvalued,
    })),
    asOf,
  };
};

// ── #14–19 vendors ──

export interface VendorReport {
  month: string;
  /**
   * activeVendors (≥ 1 unit issued in the month, vs the month before), newVendors, existingVendors,
   * churnedVendors (active the month before, not now), retentionM1 (cohort of the month before
   * still active), retentionM12 (cohort that started 11 months before, active in its 12th month),
   * gmvRetention (that cohort's GMV now ÷ in its first month), concentration (% of the month's
   * vendor GMV from its top 20 % of vendors), daysToFirstSale (median, vendor created → first
   * dispatch, vendors whose first sale was in the 12 months ending with `month`).
   */
  metrics: MetricValue[];
  /** 13 months ending with `month`. */
  byMonth: { month: string; active: number; new: number; churned: number; gmv: number }[];
  /** Cohorts of the last 13 months × months since the first sale (0 = first month). */
  cohorts: {
    cohort: string;
    size: number;
    cells: { age: number; vendors: number; retainedPct: number | null; gmvPct: number | null }[];
  }[];
  /** Top 10 vendors by the month's GMV. */
  top: { vendorId: string; name: string; gmv: number; sharePct: number | null }[];
  asOf: string;
}

const median = (xs: readonly number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1
    ? (s[m] ?? null)
    : Math.round((((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2) * 10) / 10;
};

export const toVendors = (
  month: string,
  facts: readonly VendorFactRow[],
  firsts: readonly VendorFirstRow[],
  asOf: string,
): VendorReport => {
  const byMonth = new Map<string, Map<string, number>>();
  for (const f of facts) {
    if (f.units <= 0) continue;
    const m = byMonth.get(f.month) ?? new Map<string, number>();
    m.set(f.vendorId, paise(f.gmv));
    byMonth.set(f.month, m);
  }
  const active = (m: string) => byMonth.get(m) ?? new Map<string, number>();
  const first = new Map(firsts.map((f) => [f.vendorId, f]));
  const counts = (m: string) => {
    const now = active(m);
    const before = active(shiftMonth(m, -1));
    const fresh = [...now.keys()].filter((v) => first.get(v)?.firstMonth === m).length;
    const churned = [...before.keys()].filter((v) => !now.has(v)).length;
    const gmv = [...now.values()].reduce((a, x) => a + x, 0);
    return { active: now.size, new: fresh, churned, gmv };
  };
  const share = (m: string) => {
    const g = [...active(m).values()].sort((a, b) => b - a);
    const top = g.slice(0, Math.ceil(g.length * 0.2)).reduce((a, x) => a + x, 0);
    return g.length === 0
      ? null
      : pct(
          top,
          g.reduce((a, x) => a + x, 0),
        );
  };
  const cohort = (c: string) =>
    [...first.values()].filter((f) => f.firstMonth === c).map((f) => f.vendorId);
  const cell = (members: readonly string[], c: string, age: number) => {
    const m = active(shiftMonth(c, age));
    const base = active(c);
    const kept = members.filter((v) => m.has(v));
    const gmv = (src: Map<string, number>) => members.reduce((a, v) => a + (src.get(v) ?? 0), 0);
    return {
      age,
      vendors: kept.length,
      retainedPct: pct(kept.length, members.length),
      gmvPct: pct(gmv(m), gmv(base)),
    };
  };
  const cur = counts(month);
  const prev = counts(shiftMonth(month, -1));
  const c1 = shiftMonth(month, -1);
  const c12 = shiftMonth(month, -11);
  const m1 = cohort(c1);
  const m12 = cohort(c12);
  const r12 = cell(m12, c12, 11);
  const r1 = cell(m1, c1, 1);
  const earliest = shiftMonth(month, -11);
  const days = firsts
    .filter((f) => f.firstMonth >= earliest && f.firstMonth <= month)
    .map((f) =>
      Math.max(0, Math.round(((f.firstAt.getTime() - f.createdAt.getTime()) / DAY_MS) * 10) / 10),
    );
  const total = cur.gmv;
  const names = new Map(firsts.map((f) => [f.vendorId, f.name]));
  return {
    month,
    metrics: [
      metric('activeVendors', 'COUNT', cur.active, prev.active),
      metric('newVendors', 'COUNT', cur.new, prev.new),
      metric('existingVendors', 'COUNT', cur.active - cur.new, prev.active - prev.new),
      metric('churnedVendors', 'COUNT', cur.churned, prev.churned),
      {
        ...metric('retentionM1', 'PCT', r1.retainedPct),
        numerator: r1.vendors,
        denominator: m1.length,
      },
      {
        ...metric('retentionM12', 'PCT', r12.retainedPct),
        numerator: r12.vendors,
        denominator: m12.length,
      },
      metric('gmvRetention', 'PCT', r12.gmvPct),
      metric('concentration', 'PCT', share(month), share(shiftMonth(month, -1))),
      metric('daysToFirstSale', 'DAYS', median(days)),
    ],
    byMonth: Array.from({ length: 13 }, (_, i) => shiftMonth(month, i - 12)).map((m) => {
      const k = counts(m);
      return { month: m, active: k.active, new: k.new, churned: k.churned, gmv: rupees(k.gmv) };
    }),
    cohorts: Array.from({ length: 13 }, (_, i) => shiftMonth(month, i - 12)).map((c) => {
      const members = cohort(c);
      const ages = monthIndex(month) - monthIndex(c);
      return {
        cohort: c,
        size: members.length,
        cells: Array.from({ length: ages + 1 }, (_, age) => cell(members, c, age)),
      };
    }),
    top: [...active(month)]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([vendorId, g]) => ({
        vendorId,
        name: names.get(vendorId) ?? vendorId,
        gmv: rupees(g),
        sharePct: pct(g, total),
      })),
    asOf,
  };
};

// ── #13 market depth ──

export interface DepthReport {
  /**
   * pinsServed, emptyCells (% of PIN × root-category cells with no SKU in stock at any serving
   * node), medianSkus (in-stock SKUs per PIN × category, weighted by PINs).
   */
  metrics: MetricValue[];
  /** Thinnest first (at most 200): PINs sharing the same serving nodes, per root category. */
  rows: {
    nodes: string[];
    pins: number;
    samplePins: string[];
    rootCategoryId: string;
    skus: number;
  }[];
  asOf: string;
}

export const toDepth = (
  sets: readonly { nodes: string[]; pins: number; samplePins: string[] }[],
  inStock: readonly { warehouseId: string; rootCategoryId: string; variantIds: string[] }[],
  roots: readonly string[],
  asOf: string,
): DepthReport => {
  const at = new Map<string, string[]>();
  for (const r of inStock) at.set(`${r.warehouseId}:${r.rootCategoryId}`, r.variantIds);
  const rows = sets.flatMap((s) =>
    roots.map((root) => {
      const ids = new Set(s.nodes.flatMap((n) => at.get(`${n}:${root}`) ?? []));
      return {
        nodes: s.nodes,
        pins: s.pins,
        samplePins: s.samplePins,
        rootCategoryId: root,
        skus: ids.size,
      };
    }),
  );
  rows.sort((a, b) => a.skus - b.skus || b.pins - a.pins);
  const cells = rows.reduce((a, r) => a + r.pins, 0);
  const empty = rows.filter((r) => r.skus === 0).reduce((a, r) => a + r.pins, 0);
  // Weighted median: walk the sorted rows until half the PIN-cells are covered.
  let seen = 0;
  const mid = rows.find((r) => (seen += r.pins) * 2 >= cells)?.skus ?? null;
  return {
    metrics: [
      metric(
        'pinsServed',
        'COUNT',
        sets.reduce((a, s) => a + s.pins, 0),
      ),
      { ...metric('emptyCells', 'PCT', pct(empty, cells)), numerator: empty, denominator: cells },
      metric('medianSkus', 'COUNT', mid),
    ],
    rows: rows.slice(0, 200),
    asOf,
  };
};

/**
 * D-76 stock metrics (farmX-matrix #13, #14–19, #50, #52–58). Ledger + positions read live
 * (cached 60 s, 1 h for past ranges); vendor and stock-out facts from the stock nightly job.
 */
export class StockMetrics {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'stockMetricsRepository'
      | 'fulfilmentMetrics'
      | 'valuationService'
      | 'vendorClient'
      | 'serviceAreasService'
      | 'runInTransaction'
      | 'cache'
    >,
  ) {}

  private get repo() {
    return this.deps.stockMetricsRepository;
  }

  stockRisk(range: StatsRange): Promise<StockRiskReport> {
    return this.cached(['stock-risk', range.from, range.to], range.to, async () => {
      const r = this.repo;
      const now = new Date();
      const today = istToday();
      const before = previousRange(range);
      const cur = istRange(range);
      const was = istRange(before);
      // K14 cohorts must be finished: their 30-days-left day is at most today.
      const k14To = range.to > today ? today : range.to;
      const [positions, sold, bands, k14, k14Prev, wo, woPrev, outs, outsPrev, outsNow] =
        await Promise.all([
          r.positions(today, now),
          r.sorIssued(cur.gte, cur.lt),
          r.sellThrough(now),
          r.nearExpirySold(range.from, k14To),
          r.nearExpirySold(before.from, before.to),
          r.expiryWriteOffs(cur.gte, cur.lt),
          r.expiryWriteOffs(was.gte, was.lt),
          r.stockouts(range.from, range.to),
          r.stockouts(before.from, before.to),
          range.to >= today ? r.stockoutsNow(now) : Promise.resolve([]),
        ]);
      return toStockRisk(
        range,
        {
          positions,
          sold,
          bands,
          k14,
          k14Prev,
          expiryWriteOffs: wo,
          expiryWriteOffsPrev: woPrev,
          stockouts: mergeStockouts(outs, outsNow),
          stockoutsPrev: outsPrev,
        },
        now.toISOString(),
      );
    });
  }

  writeOff(range: StatsRange): Promise<WriteOffReport> {
    return this.cached(['write-off', range.from, range.to], range.to, async () => {
      const cur = istRange(range);
      const was = istRange(previousRange(range));
      const [now, prev] = await Promise.all([
        this.repo.writeOffs(cur.gte, cur.lt),
        this.repo.writeOffs(was.gte, was.lt),
      ]);
      const farmx = [...now, ...prev].filter((r) => r.ownerType === 'FARMX');
      const costs = await this.deps.valuationService.unitCostMap(
        [...new Set(farmx.map((r) => r.warehouseId))],
        [...new Set(farmx.map((r) => r.variantId))],
      );
      const [lossNow, lossPrev] = await Promise.all([
        this.deps.vendorClient.lossTotals(cur.gte, cur.lt),
        this.deps.vendorClient.lossTotals(was.gte, was.lt),
      ]);
      return toWriteOff(range, now, prev, costs, new Date().toISOString(), {
        cur: lossNow,
        prev: lossPrev,
      });
    });
  }

  vendors(month: string): Promise<VendorReport> {
    return this.cached(
      ['vendors', month],
      month >= istMonth() ? istToday() : `${month}-01`,
      async () => {
        const [facts, firsts] = await Promise.all([
          this.repo.vendorFacts(`${shiftMonth(month, -13)}-01`),
          this.repo.vendorFirsts(),
        ]);
        return toVendors(month, facts, firsts, new Date().toISOString());
      },
    );
  }

  depth(): Promise<DepthReport> {
    return this.cached(['depth', String(Math.floor(Date.now() / 3_600_000))], '', async () => {
      const [sets, inStock, roots] = await Promise.all([
        this.deps.serviceAreasService.pinNodeSets(),
        this.repo.inStock(),
        this.repo.rootCategories(),
      ]);
      return toDepth(sets, inStock, roots, new Date().toISOString());
    });
  }

  /**
   * Stock nightly job (01:00 IST): stock-out snapshot of the day that just ended, and vendor
   * facts for the months touched in the last 35 days (all history while the table is empty).
   */
  async rollup(now = new Date()): Promise<{ stockouts: number; vendorFacts: number }> {
    const today = istToday(now.getTime());
    const yesterday = addDays(today, -1);
    const fromMonth = (await this.repo.vendorFactsEmpty())
      ? '2000-01-01'
      : `${addDays(today, -VENDOR_REBUILD_DAYS).slice(0, 7)}-01`;
    const rows = await this.deps.fulfilmentMetrics.issuedByBatch(fromMonth);
    const [stockouts, vendorFacts] = await this.deps.runInTransaction(async (tx) => [
      await this.repo.snapshotStockouts(tx, yesterday, now),
      await this.repo.rebuildVendorFacts(tx, fromMonth, rows),
    ]);
    return { stockouts, vendorFacts };
  }

  private cached<T>(parts: string[], lastDay: string, load: () => Promise<T>): Promise<T> {
    const ttl = lastDay >= istToday() ? LIVE_TTL_S : PAST_TTL_S;
    return this.deps.cache.getOrSet(warehouseKeys.metrics(...parts), ttl, load);
  }
}
