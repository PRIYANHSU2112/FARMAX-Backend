import { ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import type { VendorCaller } from '../../middleware/guards.js';
import { conflict, found } from '../../shared/helpers.js';
import type { SuggestionInput, SuggestionRow } from './insights.repository.js';
import {
  HISTORY_WEEKS,
  MIN_WEEKS,
  REPLENISH_WEEKS,
  ZERO_NODE,
  addDays,
  addMonths,
  cell,
  confidenceOf,
  mondayOf,
  seasonalIndex,
  seasonalNaive,
  weeklySeries,
  weeksOfCover,
} from './insights.rules.js';

const STOCK_TIMEOUT_MS = 800;
const PROCUREMENT = 'vendor_portal.procurement';
const BASIS =
  'Seasonal-naive: each week is expected to sell what the same week sold last year (your own FarmX sales, returns netted). ' +
  'The 80% band is the spread of last year’s weekly errors; accuracy = 100 − weighted absolute error of the last 13 weeks.';
const NOT_ENOUGH = `Not enough sales history yet: a forecast needs ${String(MIN_WEEKS)} weeks of sales of this pack.`;

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p, new Promise<null>((resolve) => setTimeout(() => { resolve(null); }, ms))]).catch(() => null);

const suggestionView = (s: SuggestionRow) => ({
  suggestionId: s.id,
  nodeId: s.warehouseId,
  node: s.node,
  sku: s.variantId,
  item: s.item,
  suggestedQty: s.suggestedQty,
  forecastQty: s.forecastQty,
  stockQty: s.stockQty,
  reason: s.reason,
  status: s.status,
  quotationId: s.quotationId,
  createdAt: s.createdAt,
});

/**
 * D-79 P10 demand (#91–97) from the vendor's own FarmX sales (settlement sales rollups): SKU list
 * with confidence, seasonal-naive forecast with an 80 % band, territory off-take (cells under 25
 * farms hidden), seasonal index, and nightly replenishment suggestions per node. Accepting one makes
 * a DRAFT quotation the vendor still edits and submits; nothing is sent automatically.
 */
export class DemandService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'settlementSales' | 'catalogueService' | 'liquidationService' | 'quotationsService' | 'insightsRepository' | 'profilesRepository' | 'runInTransaction' | 'auditService' | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.insightsRepository;
  }

  private async items(vendorId: string): Promise<Map<string, { name: string; pack: string }>> {
    try {
      return new Map((await this.deps.catalogueService.suppliedItems(vendorId)).map((i) => [i.variantId, i]));
    } catch (err) {
      this.deps.logger.warn({ err }, 'supplied items unavailable for demand');
      return new Map();
    }
  }

  /** Sellable units of one vendor per SKU (and node), from the warehouse feed; null when it does not answer in time. */
  private async stock(vendorId: string, ms = STOCK_TIMEOUT_MS): Promise<{ bySku: Map<string, number>; byNode: Map<string, number>; nodes: Map<string, string> } | null> {
    const rows = await withTimeout(this.deps.liquidationService.stock(vendorId), ms);
    if (rows === null) return null;
    const bySku = new Map<string, number>();
    const byNode = new Map<string, number>();
    const nodes = new Map<string, string>();
    for (const b of rows) {
      if (b.daysToExpiry !== null && b.daysToExpiry < 0) continue;
      bySku.set(b.variantId, (bySku.get(b.variantId) ?? 0) + b.available);
      byNode.set(`${b.variantId}|${b.warehouseId}`, (byNode.get(`${b.variantId}|${b.warehouseId}`) ?? 0) + b.available);
      nodes.set(b.warehouseId, b.node);
    }
    return { bySku, byNode, nodes };
  }

  /** #91 packs supplied or sold, most sold first; `sku` = variant id. */
  async skus(vendorId: string, q: { q?: string; cursor?: string; limit: number }) {
    const thisMonday = mondayOf(istDay());
    const [sums, items] = await Promise.all([this.deps.settlementSales.skuSummary(vendorId, addDays(thisMonday, -364)), this.items(vendorId)]);
    const sold = new Map(sums.map((s) => [s.variantId, s]));
    const needle = q.q?.trim().toLowerCase() ?? '';
    const rows = [...new Set([...items.keys(), ...sold.keys()])]
      .map((sku) => {
        const s = sold.get(sku);
        const weeks = s === undefined ? 0 : Math.max(0, Math.floor((Date.parse(thisMonday) - s.firstWeek.getTime()) / (7 * 86_400_000)));
        const item = items.get(sku);
        return { sku, item: item?.name ?? 'Pack no longer listed', pack: item?.pack ?? '', monthsOfHistory: Math.floor((weeks * 12) / 52), weeksOfHistory: weeks, confidence: confidenceOf(weeks), unitsLast52Weeks: s?.units ?? 0 };
      })
      .filter((r) => needle === '' || r.item.toLowerCase().includes(needle) || r.pack.toLowerCase().includes(needle))
      .sort((a, b) => b.unitsLast52Weeks - a.unitsLast52Weeks || a.item.localeCompare(b.item) || a.sku.localeCompare(b.sku));
    const start = q.cursor === undefined ? 0 : rows.findIndex((r) => r.sku === q.cursor) + 1;
    const page = rows.slice(start, start + q.limit);
    return { items: page, nextCursor: start + q.limit < rows.length ? (page.at(-1)?.sku ?? null) : null, limit: q.limit };
  }

  /** A pack this vendor supplies or sold; anything else is another vendor's (404). */
  private async ownSku(vendorId: string, sku: string, rows: readonly unknown[]): Promise<void> {
    if (rows.length > 0) return;
    if (!(await this.items(vendorId)).has(sku)) throw new NotFoundError('SKU');
  }

  /** #92 last 26 weeks + 12 ahead; under 52 weeks of history → INSUFFICIENT_DATA (actuals only). */
  async forecast(vendorId: string, sku: string) {
    const thisMonday = mondayOf(istDay());
    const rows = await this.deps.settlementSales.weeks(vendorId, addDays(thisMonday, -7 * 156), sku);
    await this.ownSku(vendorId, sku, rows);
    const series = weeklySeries(rows.map((r) => ({ weekStart: fromDateColumn(r.weekStart), qty: r.qty })), thisMonday);
    const n = series.values.length;
    const math = seasonalNaive(series.values);
    const history = series.values.slice(-HISTORY_WEEKS).map((actual, i) => {
      const t = n - Math.min(n, HISTORY_WEEKS) + i;
      return { period: addDays(thisMonday, -7 * (n - t)), actual, forecast: math?.fitted[t] ?? null, low: null, high: null };
    });
    if (math === null) return { sku, status: 'INSUFFICIENT_DATA' as const, weeksAvailable: n, weeksNeeded: MIN_WEEKS, basis: NOT_ENOUGH, accuracyPct: null, weeksOfCover: null, points: history };
    const stock = await this.stock(vendorId);
    return {
      sku,
      status: 'OK' as const,
      weeksAvailable: n,
      weeksNeeded: MIN_WEEKS,
      basis: BASIS,
      accuracyPct: math.accuracyPct,
      weeksOfCover: weeksOfCover(stock === null ? null : (stock.bySku.get(sku) ?? 0), math.ahead),
      points: [
        ...history,
        ...math.ahead.map((f, h) => ({ period: addDays(thisMonday, 7 * h), actual: null, forecast: f, low: math.low[h] ?? null, high: math.high[h] ?? null })),
      ],
    };
  }

  /** #93 units by delivery district × month (last 12 months); a cell with under 25 buying farms is null. */
  async territoryOfftake(vendorId: string, sku: string) {
    const thisMonth = istDay().slice(0, 7);
    const months = Array.from({ length: 12 }, (_, i) => addMonths(thisMonth, i - 11));
    const rows = await this.deps.settlementSales.months(vendorId, `${months[0] ?? thisMonth}-01`, sku);
    await this.ownSku(vendorId, sku, rows);
    const byDistrict = new Map<string, Map<string, { qty: number; farms: number }>>();
    for (const r of rows) {
      if (r.district === '') continue;
      const m = byDistrict.get(r.district) ?? new Map<string, { qty: number; farms: number }>();
      m.set(fromDateColumn(r.month).slice(0, 7), { qty: r.qty, farms: r.farms });
      byDistrict.set(r.district, m);
    }
    return {
      months,
      minFarms: 25,
      // Alphabetical: ordering by hidden totals would leak the suppressed numbers.
      rows: [...byDistrict.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, 50)
        .map(([territory, m]) => ({ territory, values: months.map((mo) => { const c = m.get(mo); return c === undefined ? 0 : cell(c.qty, c.farms); }) })),
    };
  }

  /** #94 monthly index (100 = an average month) from complete months; under 12 → INSUFFICIENT_DATA. */
  async seasonalIndex(vendorId: string, sku: string) {
    const thisMonth = istDay().slice(0, 7);
    const rows = await this.deps.settlementSales.months(vendorId, `${addMonths(thisMonth, -36)}-01`, sku);
    await this.ownSku(vendorId, sku, rows);
    const monthly = rows.map((r) => ({ month: fromDateColumn(r.month).slice(0, 7), qty: r.qty }));
    const months = seasonalIndex(monthly, thisMonth);
    const available = new Set(monthly.filter((m) => m.month < thisMonth).map((m) => m.month)).size;
    return months === null ? { status: 'INSUFFICIENT_DATA' as const, monthsAvailable: available, months: [] } : { status: 'OK' as const, monthsAvailable: available, months };
  }

  /** #95 suggestions (OPEN by default), newest first. */
  async suggestions(vendorId: string, q: { status?: string; cursor?: string; limit: number }) {
    const rows = await this.repo.suggestions(vendorId, { status: q.status ?? 'OPEN', cursor: q.cursor, limit: q.limit });
    const page = rows.slice(0, q.limit);
    return { items: page.map(suggestionView), nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null, limit: q.limit };
  }

  /**
   * #96 accept → a DRAFT FORECAST quotation for the node with the suggested quantity at today's agreed
   * rate (the vendor edits and submits it; licence cover is checked there). One winner per suggestion.
   */
  async accept(vc: VendorCaller, id: string) {
    if (!vc.has(PROCUREMENT)) throw new ForbiddenError('Making a quotation needs the purchasing permission');
    const s = found(await this.repo.suggestion(vc.vendorId, id), 'Suggestion');
    if (s.status !== 'OPEN') throw conflict('ALREADY_DECIDED', 'This suggestion was already decided');
    const rate = (await this.deps.quotationsService.rateCard(vc.vendorId))
      .filter((r) => r.quotable && r.variantId === s.variantId)
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
    if (rate === undefined) throw conflict('NO_RATE', 'Your rate card has no rate you can quote today for this pack; ask FarmX to add one');
    const won = await this.deps.runInTransaction(async (tx) => {
      const ok = await this.repo.decide(tx, vc.vendorId, id, { status: 'ACCEPTED', decidedBy: vc.userId });
      if (ok) await this.deps.auditService.record(tx, { userId: vc.userId, ip: vc.ip, requestId: vc.requestId }, { action: 'demand.suggestion_accepted', targetType: 'replenishment', targetId: id, after: { vendorId: vc.vendorId, qty: s.suggestedQty } });
      return ok;
    });
    if (!won) throw conflict('ALREADY_DECIDED', 'This suggestion was already decided');
    try {
      const q = await this.deps.quotationsService.create(vc, {
        source: 'FORECAST',
        warehouseId: s.warehouseId,
        note: `From replenishment suggestion: ${s.reason}`.slice(0, 500),
        lines: [{ rateId: rate.rateId, quantity: s.suggestedQty }],
      });
      await this.repo.setQuotation(id, q.quotationId);
      return { suggestionId: id, status: 'ACCEPTED', quotationId: q.quotationId };
    } catch (err) {
      await this.repo.reopen(id);
      throw err;
    }
  }

  /** #97 reject with a reason (kept for the forecast review). */
  async reject(vc: VendorCaller, id: string, reason: string) {
    found(await this.repo.suggestion(vc.vendorId, id), 'Suggestion');
    const won = await this.deps.runInTransaction(async (tx) => {
      const ok = await this.repo.decide(tx, vc.vendorId, id, { status: 'REJECTED', decidedBy: vc.userId, rejectReason: reason });
      if (ok) await this.deps.auditService.record(tx, { userId: vc.userId, ip: vc.ip, requestId: vc.requestId }, { action: 'demand.suggestion_rejected', targetType: 'replenishment', targetId: id, after: { vendorId: vc.vendorId }, reason });
      return ok;
    });
    if (!won) throw conflict('ALREADY_DECIDED', 'This suggestion was already decided');
    return { suggestionId: id, status: 'REJECTED' };
  }

  // ── nightly ──

  /** Every ACTIVE vendor: one failure never stops the others. */
  async replenishAll(today: string = istDay()): Promise<number> {
    let after: string | undefined;
    let n = 0;
    for (;;) {
      const ids = await this.deps.profilesRepository.activeIds(after, 200);
      if (ids.length === 0) return n;
      for (const v of ids)
        try {
          n += await this.replenishOne(v.id, today);
        } catch (err) {
          this.deps.logger.error({ err, vendorId: v.id }, 'replenishment run failed for a vendor');
        }
      after = ids.at(-1)?.id;
    }
  }

  /**
   * One vendor: for each pack × node with a year of sales, next 4 weeks = the same 4 weeks last year;
   * suggest the shortfall against sellable stock at that node (at least 10 % of the forecast, ≥ 1).
   */
  async replenishOne(vendorId: string, today: string = istDay()): Promise<number> {
    const thisMonday = mondayOf(today);
    const from = addDays(thisMonday, -7 * 60);
    const [rows, sums] = await Promise.all([this.deps.settlementSales.weeks(vendorId, from), this.deps.settlementSales.skuSummary(vendorId, addDays(thisMonday, -364))]);
    const yearOld = new Set(sums.filter((s) => fromDateColumn(s.firstWeek) <= addDays(thisMonday, -7 * MIN_WEEKS)).map((s) => s.variantId));
    const groups = new Map<string, { weekStart: string; qty: number }[]>();
    for (const r of rows) {
      if (r.nodeId === ZERO_NODE || !yearOld.has(r.variantId)) continue;
      const k = `${r.variantId}|${r.nodeId}`;
      groups.set(k, [...(groups.get(k) ?? []), { weekStart: fromDateColumn(r.weekStart), qty: r.qty }]);
    }
    if (groups.size === 0) return 0;
    const [stock, items] = await Promise.all([this.stock(vendorId, 30_000), this.items(vendorId)]);
    if (stock === null) throw new Error('warehouse stock unavailable');
    const out: SuggestionInput[] = [];
    for (const [k, weeks] of groups) {
      const [variantId = '', nodeId = ''] = k.split('|');
      const { values } = weeklySeries(weeks, thisMonday, from);
      const forecast = values.slice(values.length - 52, values.length - 52 + REPLENISH_WEEKS).reduce((s, v) => s + v, 0);
      const onHand = stock.byNode.get(k) ?? 0;
      const short = forecast - onHand;
      if (forecast <= 0 || short < Math.max(1, Math.ceil(forecast * 0.1))) continue;
      const node = stock.nodes.get(nodeId) ?? 'FarmX node';
      const item = items.get(variantId);
      out.push({
        warehouseId: nodeId,
        node: node.slice(0, 120),
        variantId,
        item: (item === undefined ? 'Pack' : `${item.name} ${item.pack}`.trim()).slice(0, 200),
        suggestedQty: short,
        forecastQty: forecast,
        stockQty: onHand,
        reason: `Next ${String(REPLENISH_WEEKS)} weeks: about ${String(forecast)} units expected at ${node} (same weeks last year); ${String(onHand)} sellable there now.`.slice(0, 300),
      });
    }
    await this.repo.saveRun(vendorId, toDateColumn(today), out);
    return out.length;
  }
}
