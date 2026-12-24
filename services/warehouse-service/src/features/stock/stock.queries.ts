import { NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';
import type { Caller } from '../../middleware/guards.js';
import { MAX_RANGE_DAYS, istRange, istToday } from '../../middleware/range.js';
import type { UnpostedTotals } from './stock.inbound.repository.js';
import {
  type PageResult,
  type Paging,
  csvCell,
  decodeCursor,
  encodeCursor,
  offsetOf,
  toPageResult,
} from '../../middleware/paging.js';
import type {
  AlertRow,
  BatchListFilter,
  MovementFilter,
  MovementRow,
  RecordFilter,
  Totals,
} from './stock.read.repository.js';
import { OWNER_LABEL, type OwnerType, qualityStatus, zeroQty } from './stock.rules.js';
import { istDayOf, type Snapshot } from './stock.rollups.js';
import { ADJUSTMENT_REASONS, QUALITY_REVIEW_REASONS } from './stock.validation.js';
import { RELABEL_REASONS } from '../labels/index.js';
import { RESOLUTIONS } from '../receiving/index.js';

/** BL-09 default SOR return window (an active ownership rule overrides it per vendor × SKU). */
const SOR_RETURN_DAYS = 180;
const toLabel = (code: string) => code.charAt(0) + code.slice(1).toLowerCase().replaceAll('_', ' ');
const codes = (list: readonly string[]) => list.map((code) => ({ code, label: toLabel(code) }));

const KEY = 'inventory.view';
const KPI_TTL_SECONDS = 20;

const MOVEMENT_LABEL: Record<string, string> = {
  RECEIPT: 'Receipt',
  OPENING: 'Opening balance',
  QC_RELEASE: 'Quality release',
  QC_HOLD: 'Quality hold',
  ALLOCATE: 'Allocation',
  DEALLOCATE: 'Allocation released',
  PICK: 'Pick',
  PACK: 'Pack',
  ISSUE: 'Issue',
  TRANSFER_OUT: 'Transfer out',
  TRANSFER_IN: 'Transfer in',
  RETURN: 'Return',
  RESTOCK: 'Restock',
  ADJUSTMENT: 'Adjustment',
  DAMAGE: 'Damage',
  QUARANTINE: 'Quarantine',
  EXPIRE: 'Expired',
  WRITE_OFF: 'Write-off',
  BIN_MOVE: 'Bin move',
  OWNER_FIX: 'Ownership change',
  RELABEL: 'Relabel',
  ROLLBACK_REPLAY: 'Cutover replay',
  STATUS_CHANGE: 'Status change',
};
const IN_WAREHOUSE = new Set([
  'QC_HOLD',
  'AVAILABLE',
  'RESERVED',
  'PICKED',
  'PACKED',
  'QUARANTINED',
  'DAMAGED',
  'EXPIRED',
  'RETURNED',
]);
/** D-78 C25: where the units came from and went. A side outside the warehouse is named by the movement type. */
const EXTERNAL_END: Record<string, string> = {
  RECEIPT: 'Supplier',
  OPENING: 'Opening balance',
  TRANSFER_IN: 'Transfer from another warehouse',
  TRANSFER_OUT: 'Transfer to another warehouse',
  RETURN: 'Customer return',
  ISSUE: 'Customer order',
  WRITE_OFF: 'Written off',
};
function movementEnds(
  m: {
    type: string;
    fromStatus: string | null;
    toStatus: string | null;
    binId?: string | null;
    fromBinId?: string | null;
  },
  bins: ReadonlyMap<string, { binCode: string }>,
) {
  const end = (status: string | null, binId: string | null) => {
    if (status === null || !IN_WAREHOUSE.has(status))
      return { binId: null, label: EXTERNAL_END[m.type] ?? MOVEMENT_LABEL[m.type] ?? m.type };
    return { binId, label: binId === null ? 'Not in a bin' : (bins.get(binId)?.binCode ?? null) };
  };
  const inside = (s: string | null) => s !== null && IN_WAREHOUSE.has(s);
  // binId is the destination; an outbound move's only bin is its source. Old internal moves have no source bin.
  const source = inside(m.fromStatus)
    ? (m.fromBinId ?? (inside(m.toStatus) ? null : (m.binId ?? null)))
    : null;
  return { source: end(m.fromStatus, source), destination: end(m.toStatus, m.binId ?? null) };
}
/** Whole months from today to the expiry date (negative once expired). */
function monthsUntil(d: Date | null): number | null {
  if (d === null) return null;
  const now = istToday();
  const months =
    (d.getUTCFullYear() - now.getUTCFullYear()) * 12 + d.getUTCMonth() - now.getUTCMonth();
  return d.getUTCDate() < now.getUTCDate() ? months - 1 : months;
}
const QUALITY_LABEL = {
  RELEASED: 'Released',
  PARTIALLY_HOLD: 'Partially held',
  ON_HOLD: 'On hold',
  EMPTY: 'No stock',
} as const;
const QUALITY_REVIEW = {
  RELEASED: 'All units released',
  PARTIALLY_HOLD: 'Some units on hold',
  ON_HOLD: 'All units on hold',
  EMPTY: 'No units in stock',
} as const;
const CERT_LABEL: Record<string, string> = {
  NONE: 'No certificate',
  SAMPLE_REFERENCE: 'Sample reference only',
  VALID: 'Valid',
  EXPIRED: 'Expired',
  REJECTED: 'Rejected',
};
/** Value block: basis SELLING when every priced unit has a selling price, MRP when none, else MIXED. */
const stockValue = (t: UnpostedTotals) => ({
  amount: t.valueAmount,
  basis:
    t.sellingPricedUnits === 0
      ? 'MRP'
      : t.sellingPricedUnits >= t.pricedUnits
        ? 'SELLING'
        : 'MIXED',
  sellingPricedPct: pct(t.sellingPricedUnits, t.pricedUnits),
});
/** D-78: change against yesterday's snapshot; null when there is none. */
const delta = (now: number, previous: number | undefined) =>
  previous === undefined
    ? null
    : {
        previous,
        changePct: previous === 0 ? null : Math.round(((now - previous) / previous) * 1000) / 10,
        basis: 'YESTERDAY',
      };
const ymd = (d: Date | null): string | null => (d === null ? null : d.toISOString().slice(0, 10));
const pct = (part: number, whole: number): number =>
  whole <= 0 ? 0 : Math.round((part / whole) * 1000) / 10;

/** Physical / reserved / blocked of a totals row. */
const shape = (t: Totals) => {
  const onHand =
    t.qcHold +
    t.available +
    t.reserved +
    t.picked +
    t.packed +
    t.quarantined +
    t.damaged +
    t.expired +
    t.returned;
  return {
    onHand,
    available: t.available,
    reserved: t.reserved + t.picked + t.packed,
    qcHold: t.qcHold,
    damaged: t.damaged,
    quarantined: t.quarantined,
    expired: t.expired,
    returned: t.returned,
    blocked: t.damaged + t.quarantined + t.expired,
    onHold: t.qcHold + t.quarantined + t.damaged + t.expired + t.returned,
  };
};

/**
 * W4 screen reads (D-57a Phase 2). Every widget has its own call; KPI-type answers are cached
 * 20 s in Redis (`fresh=1` bypasses). Lists are keyset paged (numbered pages ≤ 2,000 rows deep).
 */
export class StockQueries {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'stockReadRepository'
      | 'stockRepository'
      | 'countsService'
      | 'warehousesService'
      | 'storageService'
      | 'catalogClient'
      | 'authClient'
      | 'mediaClient'
      | 'redis'
      | 'logger'
      | 'fulfilmentQueries'
      | 'stockInboundRepository'
      | 'labelsService'
      | 'stockRollups'
      | 'statsService'
      | 'receivingService'
    >,
  ) {}

  private get read() {
    return this.deps.stockReadRepository;
  }

  /** Scope of `inventory.view` (+ check one warehouse when given: 404 outside). */
  scope(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require(KEY, warehouseId);
    return caller.access.scope(KEY);
  }

  private async cached<T>(key: string, fresh: boolean, fn: () => Promise<T>): Promise<T> {
    const k = `warehouse:stock:q:${key}`;
    if (!fresh)
      try {
        const hit = await this.deps.redis.get(k);
        if (hit !== null) return JSON.parse(hit) as T;
      } catch {
        /* cache down → compute */
      }
    const value = await fn();
    try {
      await this.deps.redis.set(k, JSON.stringify(value), 'EX', KPI_TTL_SECONDS);
    } catch {
      /* best effort */
    }
    return value;
  }

  private scopeKey(caller: Caller, warehouseId?: string) {
    const s = this.scope(caller, warehouseId);
    return warehouseId ?? (s === 'ALL' ? 'ALL' : [...s].sort().join(','));
  }

  private async warehouseNames(ids: readonly string[]) {
    const rows = await this.deps.warehousesService.findMany([...new Set(ids)]);
    return new Map(rows.map((w) => [w.id, { id: w.id, code: w.code, name: w.name, type: w.type }]));
  }

  private async vendorNames(ids: readonly (string | null)[]) {
    const rows = await this.deps.stockRepository.vendorsByIds(
      ids.filter((x): x is string => x !== null),
    );
    return new Map(rows.map((v) => [v.id, { id: v.id, code: v.code, name: v.name }]));
  }

  private async binCodes(ids: readonly (string | null)[]) {
    const m = await this.deps.storageService.binLocations(
      ids.filter((x): x is string => x !== null),
    );
    return m;
  }

  private async categoryNames(): Promise<Map<string, string>> {
    return (await this.deps.catalogClient.categories()) ?? new Map();
  }

  // ── W4.00 landing ──

  landingKpis(caller: Caller, warehouseId: string | undefined, fresh: boolean) {
    return this.cached(`landing-kpis:${this.scopeKey(caller, warehouseId)}`, fresh, async () => {
      const t = shape(await this.read.totals(this.scope(caller, warehouseId), { warehouseId }));
      return {
        totalStock: t.onHand,
        available: t.available,
        reserved: t.reserved,
        onHold: t.onHold,
        unit: 'Qty',
        asOf: new Date().toISOString(),
      };
    });
  }

  landingByCategory(
    caller: Caller,
    warehouseId: string | undefined,
    top: number,
    fresh: boolean,
    groupBy: 'category' | 'brand' = 'category',
    level: 'root' | 'sub' = 'root',
  ) {
    const brand = groupBy === 'brand';
    const sub = !brand && level === 'sub';
    return this.cached(
      `landing-cat:${this.scopeKey(caller, warehouseId)}:${String(top)}:${groupBy}:${level}`,
      fresh,
      async () => {
        const scope = this.scope(caller, warehouseId);
        const [groups, binRows, names, mover] = await Promise.all([
          this.read.groupTotals(scope, warehouseId, sub ? 'sub' : groupBy),
          this.read.categoryBins(scope, warehouseId),
          this.categoryNames(),
          this.read.topMover(scope, 7, warehouseId),
        ]);
        const group = new Map(groups.map((g) => [g.key ?? 'none', g]));
        const byCat = new Map(groups.map((g) => [g.key ?? 'none', g.physical]));
        const total = [...byCat.values()].reduce((s, n) => s + n, 0);
        const sorted = [...byCat].filter(([, q]) => q > 0).sort((a, b) => b[1] - a[1]);
        const locs = await this.binCodes(binRows.map((b) => b.binId));
        const locationOf = (cat: string) => {
          const zones = new Map<string, string[]>();
          for (const b of binRows.filter((x) => (x.rootCategoryId ?? 'none') === cat)) {
            const l = locs.get(b.binId);
            if (l === undefined) continue;
            const racks = zones.get(l.zoneName) ?? [];
            racks.push(l.rackCode);
            zones.set(l.zoneName, racks);
          }
          return [...zones]
            .map(([zone, racks]) => {
              const r = [...new Set(racks)].sort();
              return r.length === 1
                ? `Rack ${r[0] ?? ''} · ${zone}`
                : `Racks ${r[0] ?? ''}–${r.at(-1) ?? ''} · ${zone}`;
            })
            .join('; ');
        };
        const seg = (cat: string, qty: number) => ({
          ...(brand
            ? { brandId: cat, name: group.get(cat)?.name ?? 'Brand' }
            : {
                rootCategoryId: cat === 'none' ? null : cat,
                name: cat === 'none' ? 'Uncategorised' : (names.get(cat) ?? 'Category'),
                // D-78 C03: with level=sub, `rootCategoryId` carries the sub-category id.
                ...(sub ? { parentCategoryId: group.get(cat)?.parentKey ?? null } : {}),
              }),
          qty,
          skuCount: group.get(cat)?.skus ?? 0,
          sharePct: pct(qty, total),
          locationSummary: brand || sub ? null : locationOf(cat) || null,
        });
        const head = sorted.slice(0, top).map(([c, q]) => seg(c, q));
        const rest = sorted.slice(top);
        const othersQty = rest.reduce((s, [, q]) => s + q, 0);
        let topMover = null;
        if (mover !== null) {
          const [v] = await this.deps.stockRepository.variants([mover.variantId]);
          topMover = {
            variantId: mover.variantId,
            name: v?.name ?? null,
            packLabel: v?.packLabel ?? null,
            issuedUnits7d: mover.units,
          };
        }
        return {
          total,
          activeSegments: sorted.length,
          segments: head,
          others:
            othersQty > 0
              ? {
                  name: 'Others',
                  qty: othersQty,
                  sharePct: pct(othersQty, total),
                  categories: rest.length,
                }
              : null,
          topMover,
          asOf: new Date().toISOString(),
        };
      },
    );
  }

  landingStatusMix(caller: Caller, warehouseId: string | undefined, fresh: boolean) {
    return this.cached(`landing-mix:${this.scopeKey(caller, warehouseId)}`, fresh, async () => {
      const scope = this.scope(caller, warehouseId);
      const [totals, readiness] = await Promise.all([
        this.read.totals(scope, { warehouseId }),
        this.deps.fulfilmentQueries.readiness(scope, warehouseId),
      ]);
      const t = shape(totals);
      return {
        total: t.onHand,
        available: { qty: t.available, pct: pct(t.available, t.onHand) },
        reserved: { qty: t.reserved, pct: pct(t.reserved, t.onHand) },
        onHold: { qty: t.onHold, pct: pct(t.onHold, t.onHand) },
        /** % of open released demand coverable now from binned, unexpired AVAILABLE stock. */
        readiness,
        modules: { fulfilment: true },
        asOf: new Date().toISOString(),
      };
    });
  }

  async categoryMatrix(
    caller: Caller,
    fresh: boolean,
    groupBy: 'category' | 'brandCategory' = 'category',
  ) {
    if (groupBy === 'brandCategory') return this.brandCategoryMatrix(caller, fresh);
    return this.cached(`matrix:${this.scopeKey(caller)}`, fresh, async () => {
      const rows = await this.read.byCategory(this.scope(caller));
      const [names, whs] = await Promise.all([
        this.categoryNames(),
        this.warehouseNames(rows.map((r) => r.warehouseId)),
      ]);
      const cats = new Map<string, Record<string, number>>();
      for (const r of rows) {
        const c = r.rootCategoryId ?? 'none';
        const cell = cats.get(c) ?? {};
        cell[r.warehouseId] = r.physical;
        cats.set(c, cell);
      }
      return {
        warehouses: [...whs.values()],
        rows: [...cats].map(([c, cells]) => ({
          rootCategoryId: c === 'none' ? null : c,
          name: c === 'none' ? 'Uncategorised' : (names.get(c) ?? 'Category'),
          cells,
          total: Object.values(cells).reduce((s, n) => s + n, 0),
        })),
        asOf: new Date().toISOString(),
      };
    });
  }

  /** 03.01 brand × category explorer: one row per brand × root category, cells per warehouse. */
  private brandCategoryMatrix(caller: Caller, fresh: boolean) {
    return this.cached(`matrix-bc:${this.scopeKey(caller)}`, fresh, async () => {
      const rows = await this.read.brandCategoryCells(this.scope(caller));
      const [names, whs] = await Promise.all([
        this.categoryNames(),
        this.warehouseNames(rows.map((r) => r.warehouseId)),
      ]);
      interface Row {
        brand: { id: string; name: string | null };
        rootCategoryId: string | null;
        name: string;
        cells: Record<string, number>;
        total: number;
      }
      const out = new Map<string, Row>();
      for (const r of rows) {
        const k = `${r.brandId}:${r.rootCategoryId ?? 'none'}`;
        const row = out.get(k) ?? {
          brand: { id: r.brandId, name: r.brandName },
          rootCategoryId: r.rootCategoryId,
          name:
            r.rootCategoryId === null
              ? 'Uncategorised'
              : (names.get(r.rootCategoryId) ?? 'Category'),
          cells: {},
          total: 0,
        };
        row.cells[r.warehouseId] = r.physical;
        row.total += r.physical;
        out.set(k, row);
      }
      return {
        warehouses: [...whs.values()],
        rows: [...out.values()].sort((a, b) => b.total - a.total),
        asOf: new Date().toISOString(),
      };
    });
  }

  async products(
    caller: Caller,
    f: {
      q?: string;
      categoryId?: string;
      brandId?: string;
      vendorId?: string;
      stockState?: string;
      tab?: string;
      warehouseId?: string;
      sort?: string;
      velocityClass?: string;
      ownerType?: string;
    },
    p: Paging,
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const stockState = f.tab === undefined ? f.stockState : f.tab === 'in' ? 'ok' : f.tab;
    const rows = await this.read.products(
      scope,
      { ...f, ...(stockState === undefined ? {} : { stockState }) },
      {
        limit: p.limit,
        offset: offsetOf(p),
        after: decodeCursor(p.cursor),
      },
    );
    const [names, binRows] = await Promise.all([
      this.categoryNames(),
      this.read.productBins(
        rows.map((r) => r.variantId),
        scope,
        f.warehouseId,
      ),
    ]);
    const binsOf = new Map<string, { count: number; top: { binId: string; qty: number } }>();
    for (const b of binRows) {
      const cur = binsOf.get(b.variantId);
      binsOf.set(b.variantId, {
        count: (cur?.count ?? 0) + 1,
        top: cur === undefined || b.qty > cur.top.qty ? b : cur.top,
      });
    }
    const bins = await this.binCodes([...binsOf.values()].map((x) => x.top.binId));
    const target = (r: (typeof rows)[number]) =>
      r.targetStock > 0 ? r.targetStock : r.reorderLevel;
    const sortVal = (r: (typeof rows)[number]) =>
      f.sort === 'available' ? r.available : f.sort === 'onHand' ? r.physical : r.name;
    return toPageResult(
      rows.map((r) => ({
        ...r,
        category:
          r.rootCategoryId === null
            ? null
            : { id: r.rootCategoryId, name: names.get(r.rootCategoryId) ?? null },
        stockState: r.available === 0 ? 'OUT' : r.available <= r.reorderLevel ? 'LOW' : 'OK',
        /** D-78 C01: days the available stock lasts at the last 30 days' issue rate; null when nothing was issued. */
        daysOfCover: r.issued30d > 0 ? Math.round(r.available / (r.issued30d / 30)) : null,
        /** On hand vs target (else minimum); null when neither is set. */
        levelPct: target(r) > 0 ? pct(r.physical, target(r)) : null,
        primaryBin: (() => {
          const t = binsOf.get(r.variantId)?.top;
          return t === undefined
            ? null
            : { id: t.binId, code: bins.get(t.binId)?.binCode ?? null, qty: t.qty };
        })(),
        binCount: binsOf.get(r.variantId)?.count ?? 0,
      })),
      p,
      (r) => [sortVal(r), r.variantId],
    );
  }

  /** 03.49 export (same filters), streamed in pages of 1,000, at most 50,000 rows. */
  async *productsCsv(caller: Caller, f: Parameters<StockQueries['products']>[1]) {
    yield 'Product,SKU,Brand,On hand,Available,Reserved,QC hold,Blocked,Minimum,Target,Level %,Primary bin,Bins,Value,State\n';
    let cursor: string | undefined;
    for (let i = 0; i < 50; i += 1) {
      const page = await this.products(caller, f, {
        limit: 1000,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const r of page.items)
        yield `${[r.name, r.sku, r.brandName, r.physical, r.available, r.reserved, r.qcHold, r.blocked, r.reorderLevel, r.targetStock, r.levelPct, r.primaryBin?.code, r.binCount, r.value, r.stockState].map(csvCell).join(',')}\n`;
      if (page.nextCursor === null) return;
      cursor = page.nextCursor;
    }
  }

  /** 03.49 product KPIs + health donut (shares of all SKUs; non-moving = no issue in 90 days). */
  productsKpis(caller: Caller, warehouseId: string | undefined, fresh: boolean) {
    return this.cached(`prod-kpis:${this.scopeKey(caller, warehouseId)}`, fresh, async () => {
      const [h, t] = await Promise.all([
        this.read.skuHealth(this.scope(caller, warehouseId), warehouseId),
        this.deps.stockInboundRepository.totals(this.ids(caller, warehouseId)),
      ]);
      return {
        totalSkus: h.total,
        inStock: h.inStock,
        lowStock: h.low,
        outOfStock: h.out,
        nonMoving: h.nonMoving,
        stockValue: stockValue(t),
        health: {
          inStockPct: pct(h.inStock, h.total),
          lowPct: pct(h.low, h.total),
          outPct: pct(h.out, h.total),
          nonMovingPct: pct(h.nonMoving, h.total),
        },
        asOf: new Date().toISOString(),
      };
    });
  }

  /** 03.49 slow moving: in stock, nothing issued for `days` (never issued first). */
  async slowMoving(caller: Caller, warehouseId: string | undefined, days: number, limit: number) {
    const rows = await this.deps.stockRollups.slowMoving(
      this.ids(caller, warehouseId),
      days,
      limit,
    );
    const now = Date.now();
    return rows.map((r) => ({
      variant: { variantId: r.variantId, sku: r.sku, name: r.name, imageUrl: r.imageUrl },
      warehouseId: r.warehouseId,
      onHand: r.onHand,
      lastIssuedAt: r.lastIssuedAt,
      daysSinceLastIssue:
        r.lastIssuedAt === null ? null : Math.floor((now - r.lastIssuedAt.getTime()) / 86_400_000),
      velocityClass: r.velocityClass,
    }));
  }

  /** 03.01 / 01.05 units per age bucket (position receipt date); SOR adds the return-due units. */
  ageing(
    caller: Caller,
    warehouseId: string | undefined,
    edges: readonly number[],
    fresh: boolean,
    owner?: string,
  ) {
    const key = `ageing:${this.scopeKey(caller, warehouseId)}:${edges.join(',')}:${owner ?? ''}`;
    return this.cached(key, fresh, async () => {
      const ids = this.ids(caller, warehouseId);
      const [a, due] = await Promise.all([
        this.deps.stockRollups.ageing(ids, edges, owner),
        owner === 'SOR' ? this.deps.stockRollups.sorReturnDue(ids) : null,
      ]);
      return {
        ...a,
        ownerType: owner ?? null,
        returnDue:
          due === null
            ? null
            : {
                afterDays: SOR_RETURN_DAYS,
                basis: 'Return window of the active ownership rule',
                ...due,
              },
        asOf: new Date().toISOString(),
      };
    });
  }

  /** Reason codes and status labels for pickers (codes stay enums; labels are display only). */
  lookups() {
    return {
      adjustmentReasons: codes(ADJUSTMENT_REASONS),
      qualityReviewReasons: codes(QUALITY_REVIEW_REASONS),
      relabelReasons: codes(RELABEL_REASONS),
      varianceResolutions: codes(RESOLUTIONS),
      movementTypes: Object.entries(MOVEMENT_LABEL).map(([code, label]) => ({ code, label })),
      qualityStatuses: Object.entries(QUALITY_LABEL).map(([code, label]) => ({ code, label })),
      ownership: Object.entries(OWNER_LABEL).map(([code, label]) => ({ code, label })),
    };
  }

  // ── D-74 §9 physical vs accounting stock ──

  private ids(caller: Caller, warehouseId?: string): 'ALL' | readonly string[] {
    const s = this.scope(caller, warehouseId);
    return warehouseId === undefined ? s : [warehouseId];
  }

  /** Physical, book (accounting) and unposted units + stock value (selling price, else MRP). */
  accountingKpis(caller: Caller, warehouseId: string | undefined, fresh: boolean) {
    return this.cached(`acc-kpis:${this.scopeKey(caller, warehouseId)}`, fresh, async () => {
      const ids = this.ids(caller, warehouseId);
      const [t, pendingCountDelta, prev, figures] = await Promise.all([
        this.deps.stockInboundRepository.totals(ids),
        this.deps.stockInboundRepository.pendingAdjustmentUnits(ids),
        this.yesterday(ids),
        this.read.batchFigures(
          this.scope(caller, warehouseId),
          warehouseId === undefined ? {} : { warehouseId },
        ),
      ]);
      return {
        traceabilityPct: figures.units === 0 ? null : pct(figures.traceableUnits, figures.units),
        delta: {
          physical: delta(t.physical, prev?.physical),
          accounting: delta(t.physical - t.pendingGrn - t.rejected, prev?.accounting),
        },
        physical: t.physical,
        accounting: t.physical - t.pendingGrn - t.rejected,
        unposted: { pendingGrn: t.pendingGrn, rejected: t.rejected },
        pendingCountDelta,
        stockValue: stockValue(t),
        asOf: new Date().toISOString(),
      };
    });
  }

  /**
   * 01.01 end-of-day card. Today: live physical / book / unposted. Past days (≤ 92): ledger flows
   * only; the closing snapshot comes from the daily stats job (null until it records one).
   */
  reconciliation(
    caller: Caller,
    warehouseId: string | undefined,
    date: string | undefined,
    fresh: boolean,
  ) {
    const today = istToday();
    const day = date === undefined ? today : (istRange(date, date, true) as { from: Date }).from;
    if (day > today || today.getTime() - day.getTime() > MAX_RANGE_DAYS * 86_400_000)
      throw new ValidationError([
        { path: 'query.date', message: `must be today or within the last ${MAX_RANGE_DAYS} days` },
      ]);
    const isToday = day.getTime() === today.getTime();
    const key = `acc-rec:${this.scopeKey(caller, warehouseId)}:${day.toISOString().slice(0, 10)}`;
    return this.cached(key, fresh, async () => {
      const ids = this.ids(caller, warehouseId);
      const inb = this.deps.stockInboundRepository;
      const dayStr = new Date(day.getTime() + 330 * 60_000).toISOString().slice(0, 10);
      const [flows, t, pendingAdjustments, past] = await Promise.all([
        inb.dayFlows(ids, day, new Date(day.getTime() + 86_400_000)),
        isToday ? inb.totals(ids) : null,
        isToday ? inb.pendingAdjustmentUnits(ids) : null,
        isToday ? null : this.deps.statsService.daySums(ids, dayStr, dayStr),
      ]);
      // Past day: the last daily-stats snapshot of that day (rows from before D-74 hold zeros → not available).
      const snap = past?.find((r) => r.physical > 0 || r.accounting > 0);
      const unposted =
        t !== null
          ? t.pendingGrn + t.rejected
          : snap === undefined
            ? null
            : snap.physical - snap.accounting;
      const closing = t?.physical ?? snap?.physical ?? null;
      return {
        date: new Date(day.getTime() + 330 * 60_000).toISOString().slice(0, 10),
        opening:
          closing === null ? null : closing - flows.inbound + flows.outbound - flows.adjustments,
        ...flows,
        closing,
        physical: closing,
        accounting: closing === null || unposted === null ? null : closing - unposted,
        variance: unposted,
        unpostedReceivings: t === null ? null : { pendingGrn: t.pendingGrn, rejected: t.rejected },
        pendingAdjustments,
        status:
          unposted === null
            ? 'NOT_AVAILABLE'
            : unposted === 0 && (pendingAdjustments ?? 0) === 0
              ? 'MATCHED'
              : 'PENDING',
        asOf: new Date().toISOString(),
      };
    });
  }

  /** CNs whose stock is still unposted (GRN pending or rejected awaiting disposal), oldest first. */
  async unposted(caller: Caller, warehouseId: string | undefined, p: Paging) {
    const after = decodeCursor(p.cursor) as [string, string] | null;
    const rows = await this.deps.stockInboundRepository.unposted(this.ids(caller, warehouseId), {
      ...(after === null ? {} : { after }),
      limit: p.limit,
    });
    const page = rows.slice(0, p.limit);
    const [vendors, warehouses] = await Promise.all([
      this.vendorNames(page.map((r) => r.vendorId)),
      this.warehouseNames(page.map((r) => r.warehouseId)),
    ]);
    const now = Date.now();
    const last = page.at(-1);
    return {
      items: page.map((r) => ({
        receiptId: r.id,
        cnNo: r.cnNo,
        receivingId: r.receivingId,
        warehouse: warehouses.get(r.warehouseId) ?? {
          id: r.warehouseId,
          code: null,
          name: null,
          type: null,
        },
        vendor:
          r.vendorId === null
            ? null
            : (vendors.get(r.vendorId) ?? { id: r.vendorId, code: null, name: null }),
        receivedAt: r.receivedAt.toISOString(),
        ageHours: Math.floor((now - r.receivedAt.getTime()) / 3_600_000),
        pendingGrnQty: r.pending,
        rejectedUnpostedQty: r.rejected,
      })),
      nextCursor:
        rows.length > p.limit && last !== undefined
          ? encodeCursor([last.receivedAt.toISOString(), last.id])
          : null,
      limit: p.limit,
    };
  }

  /** D-78 C24: yesterday's stats snapshot (null before the daily job has recorded one). */
  private async yesterday(ids: 'ALL' | readonly string[]) {
    const day = new Date(istToday().getTime() - 86_400_000 + 330 * 60_000)
      .toISOString()
      .slice(0, 10);
    const rows = await this.deps.statsService.daySums(ids, day, day);
    return rows.find((r) => r.physical > 0 || r.accounting > 0) ?? null;
  }

  // ── D-78 batch list / KPIs, reorder rules, mismatches ──

  async batches(caller: Caller, f: BatchListFilter, p: { page: number; limit: number }) {
    const scope = this.scope(caller, f.warehouseId);
    const [rows, figures] = await Promise.all([
      this.read.batchList(scope, f, p.limit, (p.page - 1) * p.limit),
      this.read.batchFigures(scope, f),
    ]);
    const bins = await this.binCodes(rows.map((r) => r.primaryBinId));
    const today = istToday().getTime();
    return {
      items: rows.map((r) => ({
        batchId: r.batchId,
        batchNo: r.batchNo,
        product: { variantId: r.variantId, sku: r.sku, name: r.name },
        manufacturer: r.manufacturerName,
        onHand: r.onHand,
        uom: r.packLabel,
        primaryBin:
          r.primaryBinId === null
            ? null
            : { id: r.primaryBinId, code: bins.get(r.primaryBinId)?.binCode ?? null },
        binCount: r.binCount,
        mfgDate: ymd(r.mfgDate),
        expiryDate: ymd(r.expiryDate),
        daysToExpiry:
          r.expiryDate === null ? null : Math.floor((r.expiryDate.getTime() - today) / 86_400_000),
        coa: {
          status: r.certificateStatus === 'SAMPLE_REFERENCE' ? 'PENDING' : r.certificateStatus,
          coaId: r.coaRef,
        },
        ownerType: r.ownerType,
      })),
      nextCursor: null,
      limit: p.limit,
      page: p.page,
      total: figures.batches,
      totalIsEstimate: false,
    };
  }

  batchListKpis(caller: Caller, warehouseId: string | undefined, fresh: boolean) {
    return this.cached(`batch-kpis:${this.scopeKey(caller, warehouseId)}`, fresh, async () => {
      const x = await this.read.batchFigures(
        this.scope(caller, warehouseId),
        warehouseId === undefined ? {} : { warehouseId },
      );
      return {
        batches: x.batches,
        units: x.units,
        nearExpiry30d: x.nearExpiry30d,
        coaCompliantPct: x.batches === 0 ? null : pct(x.coaValid, x.batches),
        traceablePct: x.units === 0 ? null : pct(x.traceableUnits, x.units),
        asOf: new Date().toISOString(),
      };
    });
  }

  async reorderRules(
    caller: Caller,
    f: { warehouseId?: string; q?: string; state?: string },
    p: { page: number; limit: number },
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const [rows, total] = await Promise.all([
      this.read.rules(scope, f, p.limit, (p.page - 1) * p.limit),
      this.read.rulesCount(scope, f),
    ]);
    return {
      items: rows.map((r) => ({
        warehouseId: r.warehouseId,
        variantId: r.variantId,
        sku: r.sku,
        name: r.name,
        uom: r.packLabel,
        reorderLevel: r.reorderLevel,
        safetyStock: r.safetyStock,
        targetStock: r.targetStock,
        available: r.available,
        inbound: r.inbound,
        leadTimeDays: r.leadTimeDays,
        preferredVendor: r.vendorId === null ? null : { id: r.vendorId, name: r.vendorName },
        recommendedQty: r.recommendedQty,
        state: r.state,
      })),
      nextCursor: null,
      limit: p.limit,
      page: p.page,
      total,
      totalIsEstimate: false,
    };
  }

  /** N13: SKUs whose physical stock is ahead of the book stock (live figures only). */
  async mismatches(
    caller: Caller,
    f: { warehouseId?: string; status?: string; categoryId?: string },
    p: { page: number; limit: number },
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const [all, categories, inCategory] = await Promise.all([
      this.read.mismatchRows(scope, f.warehouseId),
      this.categoryNames(),
      f.categoryId === undefined
        ? null
        : this.deps.stockRepository.variantIdsInCategory(f.categoryId),
    ]);
    const within = inCategory === null ? null : new Set(inCategory);
    const rows = within === null ? all : all.filter((r) => within.has(r.variantId));
    const off = rows.filter((r) => r.difference > 0);
    const counts = await this.deps.countsService.openSkuCounts(
      off.map((r) => r.variantId),
      scope,
      f.warehouseId,
    );
    const sum = (list: readonly (typeof rows)[number][], k: 'physical' | 'difference') =>
      list.reduce((a, r) => a + r[k], 0);
    const physical = sum(rows, 'physical');
    const variance = sum(off, 'difference');
    const byRoot = new Map<string, { physical: number; units: number }>();
    for (const r of rows) {
      const key = r.rootCategoryId ?? '';
      const cur = byRoot.get(key) ?? { physical: 0, units: 0 };
      cur.physical += r.physical;
      cur.units += r.difference;
      byRoot.set(key, cur);
    }
    const listed = off
      .map((r) => ({
        variantId: r.variantId,
        sku: r.sku,
        name: r.name,
        category: r.rootCategoryId === null ? null : (categories.get(r.rootCategoryId) ?? null),
        physical: r.physical,
        accounting: r.physical - r.difference,
        difference: r.difference,
        variancePct: pct(r.difference, r.physical),
        status: counts.has(r.variantId) ? 'RECOUNT_REQUESTED' : 'PENDING',
        countId: counts.get(r.variantId) ?? null,
      }))
      .filter((r) => f.status === undefined || r.status === f.status)
      .sort((a, b) => b.difference - a.difference || a.variantId.localeCompare(b.variantId));
    return {
      summary: {
        physical,
        accounting: physical - variance,
        variance,
        variancePct: pct(variance, physical),
        pendingSkus: off.length,
        reconciledSkus: rows.length - off.length,
        totalSkus: rows.length,
        varianceValuePaise: Math.round(off.reduce((a, r) => a + r.difference * r.price, 0) * 100),
      },
      byCategory: [...byRoot]
        .filter(([, v]) => v.units > 0)
        .map(([id, v]) => ({
          rootCategoryId: id === '' ? null : id,
          name: categories.get(id) ?? null,
          varianceUnits: v.units,
          variancePct: pct(v.units, v.physical),
        }))
        .sort((a, b) => b.varianceUnits - a.varianceUnits),
      items: listed.slice((p.page - 1) * p.limit, p.page * p.limit),
      page: p.page,
      limit: p.limit,
      total: listed.length,
    };
  }

  // ── W4.01 overview ──

  overviewKpis(caller: Caller, warehouseId: string | undefined, fresh: boolean) {
    return this.cached(`ov-kpis:${this.scopeKey(caller, warehouseId)}`, fresh, async () => {
      const scope = this.scope(caller, warehouseId);
      const [t, own, issued30, nearExpiryBatches, prev, figures] = await Promise.all([
        this.read.totals(scope, { warehouseId }),
        this.read.ownershipTotals(scope, warehouseId),
        this.read.issued30(scope, warehouseId),
        this.deps.stockRollups.nearExpiryBatchCount(this.ids(caller, warehouseId)),
        this.yesterday(this.ids(caller, warehouseId)),
        this.read.batchFigures(scope, warehouseId === undefined ? {} : { warehouseId }),
      ]);
      const s = shape(t);
      // Units already booked as a loss are nobody's stock for sale.
      const ownTotal = own.reduce(
        (a, r) => (r.ownerType === 'LOSS_BOOKED' ? a : a + r.physical),
        0,
      );
      const of = (k: string) => own.find((r) => r.ownerType === k)?.physical ?? 0;
      return {
        ...s,
        nearExpiryBatches,
        /** On hand ÷ average daily issue of the last 30 days; null when nothing was issued. */
        daysOnHand: issued30 > 0 ? Math.round(s.onHand / (issued30 / 30)) : null,
        sorPct: pct(of('SOR'), ownTotal),
        outrightPct: pct(of('FARMX') + of('JIT'), ownTotal),
        traceabilityPct: figures.units === 0 ? null : pct(figures.traceableUnits, figures.units),
        delta: {
          onHand: delta(s.onHand, prev?.physical),
          available: delta(s.available, prev?.available),
          qcHold: delta(s.qcHold, prev?.qcHold),
          nearExpiryBatches: delta(nearExpiryBatches, prev?.nearExpiryBatches),
        },
        asOf: new Date().toISOString(),
      };
    });
  }

  overviewWarehouses(caller: Caller, fresh: boolean) {
    return this.cached(`ov-wh:${this.scopeKey(caller)}`, fresh, async () => {
      const rows = await this.read.byWarehouse(this.scope(caller));
      const ids = rows.map((r) => r.warehouseId);
      const ru = this.deps.stockRollups;
      const [names, snap, flows, util] = await Promise.all([
        this.warehouseNames(ids),
        ids.length === 0 ? new Map<string, Snapshot>() : ru.snapshot(ids),
        ru.dayByWarehouse(ids, istDayOf().day),
        Promise.all(
          ids.map(async (id) => {
            const [used, active] = await Promise.all([
              ru.occupiedBins([id]),
              this.deps.storageService.activeBinCount([id]),
            ]);
            return [id, active === 0 ? null : pct(used, active)] as const;
          }),
        ),
      ]);
      const utilOf = new Map(util);
      const shaped = rows.map((r) => ({ warehouseId: r.warehouseId, ...shape(r) }));
      const total = shaped.reduce((s, r) => s + r.onHand, 0);
      const items = shaped.map((r) => ({
        warehouse: names.get(r.warehouseId) ?? {
          id: r.warehouseId,
          code: null,
          name: null,
          type: null,
        },
        onHand: r.onHand,
        available: r.available,
        reserved: r.reserved,
        sharePct: pct(r.onHand, total),
        physical: r.onHand,
        accounting: snap.get(r.warehouseId)?.accounting ?? null,
        inToday: flows.get(r.warehouseId)?.inbound ?? 0,
        outToday: flows.get(r.warehouseId)?.outbound ?? 0,
        /** Bins holding stock ÷ active bins. */
        utilizationPct: utilOf.get(r.warehouseId) ?? null,
      }));
      const inflow = items.reduce((a, r) => a + r.inToday, 0);
      const outflow = items.reduce((a, r) => a + r.outToday, 0);
      return {
        items,
        totals: { inflow, outflow, net: inflow - outflow },
        asOf: new Date().toISOString(),
      };
    });
  }

  overviewStatusMix(caller: Caller, warehouseId: string | undefined, fresh: boolean) {
    return this.cached(`ov-mix:${this.scopeKey(caller, warehouseId)}`, fresh, async () => {
      const raw = await this.read.totals(this.scope(caller, warehouseId), { warehouseId });
      const t = shape(raw);
      const grp = (qty: number) => ({ qty, pct: pct(qty, t.onHand) });
      return {
        onHand: t.onHand,
        locationGroups: {
          racks: grp(raw.available + raw.reserved),
          qcQuarantine: grp(raw.qcHold + raw.quarantined + raw.damaged),
          pickPackDispatch: grp(raw.picked + raw.packed),
        },
        segments: [
          { key: 'AVAILABLE', label: 'Available', qty: t.available },
          { key: 'RESERVED', label: 'Reserved', qty: t.reserved },
          { key: 'QC_HOLD', label: 'QC hold', qty: t.qcHold },
          { key: 'BLOCKED', label: 'Blocked', qty: t.blocked + t.returned },
        ],
        asOf: new Date().toISOString(),
      };
    });
  }

  // ── W4.02 all stock ──

  async records(
    caller: Caller,
    f: RecordFilter & { warehouseId?: string; binCode?: string },
    p: Paging,
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const filter = await this.withBinFilter(scope, f);
    const [rows, total] = await Promise.all([
      this.read.records(scope, filter, {
        limit: p.limit,
        offset: offsetOf(p),
        after: decodeCursor(p.cursor),
      }),
      this.read.recordsCount(scope, filter),
    ]);
    const page = toPageResult(
      rows,
      p,
      (r) => [r.sortKey instanceof Date ? r.sortKey.toISOString() : r.sortKey, r.positionId],
      total,
    );
    return { ...page, items: await this.recordViews(page.items) };
  }

  private async withBinFilter(
    scope: ReturnType<StockQueries['scope']>,
    f: RecordFilter & { binCode?: string },
  ) {
    if (f.q === undefined && f.binCode === undefined) return f;
    const code = f.binCode ?? f.q ?? '';
    const bins = await this.deps.storageService.binsByCode(scope, code, 50);
    if (f.binCode !== undefined) return { ...f, binIds: bins.map((b) => b.id) };
    return bins.length > 0 ? { ...f, binIds: bins.map((b) => b.id) } : f;
  }

  private async recordViews(rows: Awaited<ReturnType<StockQueries['read']['records']>>) {
    const pairs = new Map(
      rows.map((r) => [
        `${r.warehouseId}:${r.variantId}`,
        { warehouseId: r.warehouseId, variantId: r.variantId },
      ]),
    );
    const [whs, vendors, bins, levels, facts, counted] = await Promise.all([
      this.warehouseNames(rows.map((r) => r.warehouseId)),
      this.vendorNames(rows.flatMap((r) => [r.vendorId, r.batchVendorId])),
      this.binCodes(rows.map((r) => r.binId)),
      this.read.levels([...pairs.values()]),
      this.read.recordFacts(rows),
      this.deps.countsService.lastCounted(
        rows.map((r) => r.variantId),
        rows.map((r) => r.positionId),
      ),
    ]);
    const level = new Map(levels.map((l) => [`${l.warehouseId}:${l.variantId}`, l]));
    const levelStatus = (w: string, v: string) => {
      const l = level.get(`${w}:${v}`);
      return l === undefined
        ? null
        : l.available === 0
          ? 'OUT'
          : l.available <= l.reorderLevel
            ? 'LOW'
            : 'IN';
    };
    return rows.map((r) => {
      const vendorId = r.vendorId ?? r.batchVendorId;
      return {
        positionId: r.positionId,
        product: {
          variantId: r.variantId,
          sku: r.sku,
          name: r.name,
          packLabel: r.packLabel,
          imageUrl: r.imageUrl,
        },
        brand: r.brandName,
        vendor:
          vendorId === null
            ? null
            : (vendors.get(vendorId) ?? { id: vendorId, code: null, name: null }),
        warehouse: whs.get(r.warehouseId) ?? {
          id: r.warehouseId,
          code: null,
          name: null,
          type: null,
        },
        batch: {
          id: r.batchId,
          batchNo: r.batchNo,
          mfgDate: ymd(r.mfgDate),
          isOpening: r.isOpening,
        },
        bin: r.binId === null ? null : { id: r.binId, code: bins.get(r.binId)?.binCode ?? null },
        onHand: r.onHand,
        available: r.available,
        reserved: r.reserved,
        qcHold: r.qcHold,
        quarantined: r.quarantined,
        damaged: r.damaged,
        expiryDate: ymd(r.expiryDate),
        receivedAt: r.receivedAt,
        ownerType: r.ownerType,
        ownership: OWNER_LABEL[r.ownerType as OwnerType],
        /** SKU level at this warehouse (available vs minimum). */
        levelStatus: levelStatus(r.warehouseId, r.variantId),
        velocityClass: facts.velocity.get(`${r.warehouseId}:${r.variantId}`) ?? null,
        lastCountedAt: counted.get(r.positionId)?.toISOString() ?? null,
        qcStatus: qualityStatus({
          ...zeroQty(),
          qcHold: r.qcHold,
          quarantined: r.quarantined,
          available: r.onHand - r.qcHold - r.quarantined,
        }),
        grnNo: facts.grn.get(`${r.warehouseId}:${r.batchId}`) ?? null,
        reviewFields: r.reviewFields,
      };
    });
  }

  /** CSV of the All Stock list (same filters), streamed in pages of 1,000. */
  async *recordsCsv(caller: Caller, f: RecordFilter & { warehouseId?: string; binCode?: string }) {
    const scope = this.scope(caller, f.warehouseId);
    const filter = await this.withBinFilter(scope, f);
    yield 'Product,SKU,Brand,Vendor,Warehouse,Batch,Bin,On hand,Available,Reserved,QC hold,Quarantined,Damaged,Expiry,Ownership\n';
    let after: readonly unknown[] | null = null;
    for (let i = 0; i < 100; i += 1) {
      const rows = await this.read.records(scope, filter, { limit: 1000, offset: null, after });
      const views = await this.recordViews(rows.slice(0, 1000));
      for (const v of views)
        yield `${[v.product.name, v.product.sku, v.brand, v.vendor?.name, v.warehouse.name, v.batch.batchNo, v.bin?.code, v.onHand, v.available, v.reserved, v.qcHold, v.quarantined, v.damaged, v.expiryDate, v.ownership].map(csvCell).join(',')}\n`;
      if (rows.length <= 1000) return;
      const last = rows[999];
      if (last === undefined) return;
      after = [
        last.sortKey instanceof Date ? last.sortKey.toISOString() : last.sortKey,
        last.positionId,
      ];
    }
  }

  /** Header search hits from stock (SKU, batch, unit QR, CN / RT, RST, TR); empty without access. */
  async search(caller: Caller, q: string, limit = 5) {
    const scope = caller.access.scope('inventory.view');
    if (scope !== 'ALL' && scope.length === 0) return [];
    return this.deps.stockReadRepository.search(scope, q.trim(), limit);
  }

  async filterOptions(
    caller: Caller,
    field: string,
    q: string | undefined,
    warehouseId: string | undefined,
  ) {
    const scope = this.scope(caller, warehouseId);
    switch (field) {
      case 'brand':
        return (await this.read.brands(scope, q, 50)).map((b) => ({ id: b.id, name: b.name }));
      case 'category': {
        const [ids, names] = await Promise.all([
          this.read.categoriesInStock(scope),
          this.categoryNames(),
        ]);
        return ids
          .map((r) => ({ id: r.id, name: names.get(r.id) ?? null }))
          .filter((c) => q === undefined || (c.name ?? '').toLowerCase().includes(q.toLowerCase()))
          .slice(0, 100);
      }
      case 'vendor':
        return (
          await this.deps.stockRepository.vendors({
            ...(q === undefined ? {} : { q }),
            status: 'ACTIVE',
            limit: 50,
          })
        ).map((v) => ({ id: v.id, name: v.name, code: v.code }));
      case 'batch':
        return this.read.batchNos(scope, q, 50);
      default:
        return (await this.deps.storageService.binsByCode(scope, q ?? '', 50)).map((b) => ({
          id: b.id,
          name: b.code,
          warehouseId: b.warehouseId,
        }));
    }
  }

  // ── W4.03 product ──

  async productHeader(caller: Caller, variantId: string) {
    this.scope(caller);
    const [v] = await this.deps.stockRepository.variants([variantId]);
    if (v === undefined) throw new NotFoundError('Product');
    const [supply, names] = await Promise.all([
      this.deps.stockRepository.vendorSupply([variantId]),
      this.categoryNames(),
    ]);
    const preferred = supply.find((s) => s.isPreferred) ?? supply[0];
    const vendor =
      preferred === undefined
        ? null
        : ((await this.vendorNames([preferred.vendorId])).get(preferred.vendorId) ?? null);
    return {
      variantId: v.variantId,
      productId: v.productId,
      sku: v.sku,
      name: v.name,
      variantName: v.variantName,
      packLabel: v.packLabel,
      imageUrl: v.imageUrl,
      brand: { id: v.brandId, name: v.brandName },
      category: {
        id: v.categoryId,
        name: names.get(v.categoryId) ?? names.get(v.rootCategoryId ?? '') ?? null,
      },
      vendor,
      ownershipModel: preferred?.ownershipModel ?? null,
      temperatureClass: v.temperatureClass,
      weightGrams: v.weightGrams,
      shelfLifeMonths: v.shelfLifeMonths,
      isActive: v.isActive,
    };
  }

  async productKpis(caller: Caller, variantId: string, warehouseId?: string) {
    const scope = this.scope(caller, warehouseId);
    const [t, fig] = await Promise.all([
      this.read.totals(scope, { warehouseId, variantId }),
      this.read.variantFigures(scope, variantId, warehouseId),
    ]);
    return {
      ...shape(t),
      unposted: fig.unposted,
      value: fig.value,
      asOf: new Date().toISOString(),
    };
  }

  async productWarehouses(caller: Caller, variantId: string) {
    const rows = await this.read.byWarehouse(this.scope(caller), variantId);
    const names = await this.warehouseNames(rows.map((r) => r.warehouseId));
    return rows.map((r) => {
      const t = shape(r);
      return {
        warehouse: names.get(r.warehouseId) ?? {
          id: r.warehouseId,
          code: null,
          name: null,
          type: null,
        },
        onHand: t.onHand,
        available: t.available,
        reserved: t.reserved,
        qcHold: t.qcHold,
        blocked: t.blocked,
      };
    });
  }

  async productBatches(caller: Caller, variantId: string, warehouseId?: string) {
    const rows = await this.read.batchesOfVariant(
      variantId,
      this.scope(caller, warehouseId),
      warehouseId,
    );
    const [names, bins] = await Promise.all([
      this.warehouseNames(rows.map((r) => r.warehouseId)),
      this.binCodes(rows.flatMap((r) => r.binIds)),
    ]);
    return rows.map((r) => ({
      batchId: r.batchId,
      batchNo: r.batchNo,
      isOpening: r.isOpening,
      warehouse: names.get(r.warehouseId) ?? {
        id: r.warehouseId,
        code: null,
        name: null,
        type: null,
      },
      mfgDate: ymd(r.mfgDate),
      expiryDate: ymd(r.expiryDate),
      bin:
        r.binIds[0] === null || r.binIds[0] === undefined
          ? null
          : { id: r.binIds[0], code: bins.get(r.binIds[0])?.binCode ?? null },
      bins: (() => {
        const m = new Map<string, number>();
        r.binIds.forEach((b, i) => {
          if (b !== null) m.set(b, (m.get(b) ?? 0) + (r.binQtys[i] ?? 0));
        });
        return [...m]
          .filter(([, q]) => q > 0)
          .map(([id, qty]) => ({ id, code: bins.get(id)?.binCode ?? null, qty }));
      })(),
      quality: (() => {
        const st = qualityStatus({
          ...zeroQty(),
          qcHold: r.qcHold,
          quarantined: r.quarantined,
          available: r.physical - r.qcHold - r.quarantined,
        });
        return { status: st, label: QUALITY_LABEL[st] };
      })(),
      onHand: r.physical,
      available: r.available,
      reserved: r.reserved,
    }));
  }

  async productAvailability(caller: Caller, variantId: string, warehouseId?: string) {
    const scope = this.scope(caller, warehouseId);
    const t = shape(await this.read.totals(scope, { warehouseId, variantId }));
    return {
      available: t.available,
      reserved: t.reserved,
      qcHold: t.qcHold,
      damagedQuarantined: t.damaged + t.quarantined,
      expired: t.expired,
      policy: {
        code: 'RELEASED_ONLY',
        text: 'Only released stock is available for customer orders.',
      },
      asOf: new Date().toISOString(),
    };
  }

  // ── units ──

  async units(
    caller: Caller,
    f: {
      batchId?: string;
      variantId?: string;
      warehouseId?: string;
      status?: string;
      binId?: string;
    },
    p: Paging,
  ): Promise<PageResult<unknown>> {
    const scope = this.scope(caller, f.warehouseId);
    const rows = await this.read.units(f, scope, {
      limit: p.limit,
      afterSeq: decodeCursor(p.cursor),
    });
    const page = toPageResult(rows, { ...p, page: undefined }, (r) => [r.batchId, r.seq]);
    const bins = await this.binCodes(page.items.map((u) => u.binId));
    return {
      ...page,
      items: page.items.map((u) => ({
        qrCode: u.qrCode,
        batchId: u.batchId,
        batchNo: u.batchNo,
        variantId: u.variantId,
        warehouseId: u.warehouseId,
        bin: u.binId === null ? null : { id: u.binId, code: bins.get(u.binId)?.binCode ?? null },
        status: u.status,
        statusLabel: u.status
          .replaceAll('_', ' ')
          .toLowerCase()
          .replace(/^\w/, (c) => c.toUpperCase()),
        seq: u.seq,
        ownerType: u.ownerType,
        lastEventAt: u.lastEventAt,
      })),
    };
  }

  async unit(caller: Caller, qrCode: string) {
    const u = await this.read.unit(qrCode);
    if (u === null) throw new NotFoundError('Unit');
    if (u.warehouseId !== null) caller.access.require(KEY, u.warehouseId);
    const labelled = u.labelJobId !== null && u.warehouseId !== null;
    const [batch, variants, bins, label, history] = await Promise.all([
      this.deps.stockRepository.batch(u.batchId),
      this.deps.stockRepository.variants([u.variantId]),
      this.binCodes([u.binId]),
      labelled ? this.deps.labelsService.label(caller, qrCode) : null,
      labelled ? this.deps.labelsService.history(caller, qrCode) : null,
    ]);
    return {
      qrCode: u.qrCode,
      status: u.status,
      seq: u.seq,
      ownerType: u.ownerType,
      ownership: OWNER_LABEL[u.ownerType],
      warehouseId: u.warehouseId,
      bin: u.binId === null ? null : { id: u.binId, code: bins.get(u.binId)?.binCode ?? null },
      batch:
        batch === null
          ? null
          : {
              id: batch.id,
              batchNo: batch.batchNo,
              expiryDate: ymd(batch.expiryDate),
              mfgDate: ymd(batch.mfgDate),
            },
      product:
        variants[0] === undefined
          ? null
          : { variantId: variants[0].variantId, sku: variants[0].sku, name: variants[0].name },
      shipmentId: u.shipmentId,
      generatedAt: u.generatedAt,
      lastEventAt: u.lastEventAt,
      // D-74 W7 label facts (null on legacy units without a label job).
      parentCode: u.parentCode,
      printStatus: u.printStatus,
      printCount: u.printCount,
      scanStatus: u.scanStatus,
      lastScannedAt: u.lastScannedAt,
      label: label?.job ?? null,
      receiptId: label?.job?.receiptId ?? null,
      cnNo: label?.job?.cnNo ?? null,
      grnNo: label?.job?.grnNo ?? null,
      history:
        history === null
          ? []
          : [
              ...history.prints.map((p) => ({
                kind: p.reprint ? 'REPRINT' : 'PRINT',
                at: p.at,
                by: p.by,
                ref: p.printNo,
                detail: p.reason,
              })),
              ...history.scans.map((x) => ({
                kind: 'SCAN',
                at: x.at,
                by: x.by,
                ref: x.result,
                detail: x.reason,
              })),
            ].sort((a, b) => b.at.getTime() - a.at.getTime()),
    };
  }

  // ── W4.04 batch ──

  private async batchOr404(batchId: string) {
    const b = await this.deps.stockRepository.batch(batchId);
    if (b === null) throw new NotFoundError('Batch');
    return b;
  }

  async batchHeader(caller: Caller, batchId: string, warehouseId?: string) {
    const scope = this.scope(caller, warehouseId);
    const b = await this.batchOr404(batchId);
    const [positions, receipts, variants] = await Promise.all([
      this.read.positionsOfBatch(batchId, scope, warehouseId),
      this.read.receiptsOfBatch(batchId, warehouseId),
      this.deps.stockRepository.variants([b.variantId]),
    ]);
    if (positions.length === 0 && warehouseId !== undefined) throw new NotFoundError('Batch');
    const q = zeroQty();
    const binQty = new Map<string | null, number>();
    const owners = new Set<string>();
    for (const p of positions) {
      for (const k of Object.keys(q) as (keyof typeof q)[]) q[k] += p[k];
      const phys =
        p.qcHold +
        p.available +
        p.reserved +
        p.picked +
        p.packed +
        p.quarantined +
        p.damaged +
        p.expired +
        p.returned;
      binQty.set(p.binId, (binQty.get(p.binId) ?? 0) + phys);
      if (phys > 0) owners.add(p.ownerType);
    }
    const whIds = [...new Set(positions.map((p) => p.warehouseId))];
    const [whs, bins, vendors] = await Promise.all([
      this.warehouseNames(whIds),
      this.binCodes([...binQty.keys()]),
      this.vendorNames([b.vendorId]),
    ]);
    const binList = [...binQty]
      .filter(([, n]) => n > 0)
      .sort((a, b2) => b2[1] - a[1])
      .map(([id, qty]) => ({
        id,
        code: id === null ? null : (bins.get(id)?.binCode ?? null),
        qty,
      }));
    const quality = qualityStatus(q);
    const owner = owners.size === 1 ? ([...owners][0] as OwnerType) : null;
    const v = variants[0];
    return {
      batchId: b.id,
      batchNo: b.batchNo,
      title: `${v?.name ?? 'Product'} · ${b.batchNo}`,
      product:
        v === undefined
          ? null
          : {
              variantId: v.variantId,
              sku: v.sku,
              name: v.name,
              packLabel: v.packLabel,
              imageUrl: v.imageUrl,
            },
      consignmentNo: receipts[0]?.cnNo ?? null,
      warehouses: whIds.map((id) => whs.get(id) ?? { id, code: null, name: null, type: null }),
      mfgDate: ymd(b.mfgDate),
      expiryDate: ymd(b.expiryDate),
      manufacturer: v?.manufacturerName ?? null,
      monthsLeft: monthsUntil(b.expiryDate),
      documents:
        b.coaMediaKey === null
          ? []
          : [
              {
                type: 'COA',
                ref: b.coaRef,
                url: (await this.deps.mediaClient.signRead([b.coaMediaKey]))[b.coaMediaKey] ?? null,
              },
            ],
      bin: binList[0] ?? null,
      bins: binList,
      ownerType: owner ?? 'MIXED',
      ownership: owner === null ? 'Mixed ownership' : OWNER_LABEL[owner],
      vendor: b.vendorId === null ? null : (vendors.get(b.vendorId) ?? null),
      qualityStatus: quality,
      qualityLabel: QUALITY_LABEL[quality],
      quality: { status: quality, label: QUALITY_LABEL[quality] },
      unitOfMeasure: 'Packs',
      uom: 'Packs',
      grnNo: receipts.find((r) => r.grnNo !== null)?.grnNo ?? null,
      /** Units not yet in book stock (GRN pending + rejected awaiting disposal). */
      unposted: receipts.reduce((a, r) => a + r.unposted, 0),
      serialized: b.serialized,
      isOpening: b.isOpening,
    };
  }

  async batchKpis(caller: Caller, batchId: string, warehouseId?: string) {
    await this.batchOr404(batchId);
    return {
      ...shape(await this.read.batchTotals(batchId, this.scope(caller, warehouseId), warehouseId)),
      asOf: new Date().toISOString(),
    };
  }

  async batchTraceability(caller: Caller, batchId: string, warehouseId?: string) {
    const header = await this.batchHeader(caller, batchId, warehouseId);
    const kpis = shape(
      await this.read.batchTotals(batchId, this.scope(caller, warehouseId), warehouseId),
    );
    const scope = this.scope(caller, warehouseId);
    const [receipts, issues] = await Promise.all([
      this.read.receiptsOfBatch(batchId, warehouseId),
      this.read.movements(
        this.scope(caller, warehouseId),
        {
          batchId,
          types: ['ISSUE', 'TRANSFER_OUT', 'TRANSFER_IN', 'RETURN'],
          ...(warehouseId === undefined ? {} : { warehouseId }),
        },
        { limit: 50, offset: null, after: null },
      ),
    ]);
    return {
      sku: header.product?.sku ?? null,
      product: header.product?.name ?? null,
      warehouses: header.warehouses,
      batchNo: header.batchNo,
      bin: header.bin,
      available: kpis.available,
      reserved: kpis.reserved,
      ownership: header.ownership,
      receipts: receipts.map((r) => ({
        cnNo: r.cnNo,
        receiptId: r.receiptId,
        warehouseId: r.warehouseId,
        qty: r.qty,
        receivedAt: r.receivedAt,
        sourceType: r.sourceType,
      })),
      bins: header.bins,
      manufacturer: header.manufacturer,
      monthsLeft: header.monthsLeft,
      documents: header.documents,
      chain: await this.chain(batchId, receipts, scope, warehouseId),
      outbound: issues.slice(0, 50).map((m) => ({
        type: m.type,
        label: MOVEMENT_LABEL[m.type] ?? m.type,
        qty: m.qty,
        refNo: m.refNo,
        at: m.createdAt,
      })),
    };
  }

  /** D-74 §9 document chain: gate → RCV → CN → QC → GRN → labels → put-away → release → allocation / issue. */
  private async chain(
    batchId: string,
    receipts: Awaited<ReturnType<StockQueries['read']['receiptsOfBatch']>>,
    scope: ReturnType<StockQueries['scope']>,
    warehouseId?: string,
  ) {
    const [moves, rcvs, jobs] = await Promise.all([
      this.read.movements(
        scope,
        {
          batchId,
          types: ['BIN_MOVE', 'QC_RELEASE', 'ALLOCATE', 'ISSUE'],
          ...(warehouseId === undefined ? {} : { warehouseId }),
        },
        { limit: 200, offset: null, after: null },
      ),
      this.deps.receivingService.traceDocs(
        receipts.flatMap((r) => (r.receivingId === null ? [] : [r.receivingId])),
      ),
      this.deps.labelsService.jobsOfBatch(
        receipts.map((r) => r.receiptId),
        batchId,
      ),
    ]);
    interface Step {
      step: string;
      docNo: string | null;
      at: Date | null;
      actorId: string | null;
    }
    const steps: Step[] = [];
    // D-78 C28: the vendor's shipment notice the receiving was raised from.
    const asns = await this.deps.receivingService.asnRefs(rcvs.map((r) => r.id));
    for (const r of rcvs) {
      const asnNo = asns.get(r.id);
      if (asnNo !== undefined)
        steps.push({ step: 'ASN', docNo: asnNo, at: r.createdAt, actorId: null });
      if (r.gateEntryNo !== null)
        steps.push({
          step: 'GATE_ENTRY',
          docNo: r.gateEntryNo,
          at: r.createdAt,
          actorId: r.createdBy,
        });
      steps.push({ step: 'RECEIVING', docNo: r.rcvNo, at: r.createdAt, actorId: r.createdBy });
      if (r.inspectionNo !== null)
        steps.push({
          step: 'INSPECTION',
          docNo: r.inspectionNo,
          at: r.inspectedAt,
          actorId: r.inspectedBy,
        });
    }
    const rcvOf = new Map(rcvs.map((r) => [r.id, r]));
    for (const c of receipts) {
      const r = c.receivingId === null ? undefined : rcvOf.get(c.receivingId);
      steps.push({ step: 'CN', docNo: c.cnNo, at: c.receivedAt, actorId: r?.confirmedBy ?? null });
      if (c.grnNo !== null)
        steps.push({
          step: 'GRN',
          docNo: c.grnNo,
          at: c.grnPostedAt,
          actorId: r?.grnPostedBy ?? null,
        });
    }
    for (const j of jobs)
      steps.push({ step: 'LABELS', docNo: j.jobNo, at: j.createdAt, actorId: j.createdBy });
    const STEP: Record<string, string> = {
      BIN_MOVE: 'PUTAWAY',
      QC_RELEASE: 'RELEASE',
      ALLOCATE: 'ALLOCATION',
      ISSUE: 'ISSUE',
    };
    const seen = new Set<string>();
    for (const m of [...moves].reverse()) {
      if (m.type === 'BIN_MOVE' && m.refType !== 'PUTAWAY') continue;
      const step = STEP[m.type] ?? m.type;
      const k = `${step}:${m.refNo ?? m.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      steps.push({ step, docNo: m.refNo, at: m.createdAt, actorId: m.actorUserId });
    }
    const people = await this.deps.authClient.contacts(
      steps.flatMap((x) => (x.actorId === null ? [] : [x.actorId])),
    );
    return steps
      .sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0))
      .map((x) => ({
        step: x.step,
        docNo: x.docNo,
        at: x.at,
        actor:
          x.actorId === null
            ? null
            : { id: x.actorId, name: people.get(x.actorId)?.fullName ?? null },
      }));
  }

  async batchQuality(caller: Caller, batchId: string, warehouseId?: string) {
    const b = await this.batchOr404(batchId);
    const scope = this.scope(caller, warehouseId);
    const q = shape(await this.read.batchTotals(batchId, scope, warehouseId));
    const status = qualityStatus({
      ...zeroQty(),
      qcHold: q.qcHold,
      quarantined: q.quarantined,
      available: q.onHand - q.qcHold - q.quarantined,
    });
    const urls =
      b.coaMediaKey === null ? {} : await this.deps.mediaClient.signRead([b.coaMediaKey]);
    return {
      coaRef: b.coaRef,
      certificateStatus: b.certificateStatus,
      certificateLabel: CERT_LABEL[b.certificateStatus] ?? b.certificateStatus,
      qualityReview: QUALITY_REVIEW[status],
      qualityStatus: status,
      qualityNote: b.qualityNote,
      documentUrl: b.coaMediaKey === null ? null : (urls[b.coaMediaKey] ?? null),
      note: 'The live certificate must come from the approved quality system.',
    };
  }

  // ── W4.09 movements ──

  /** D-78 N11: totals of the filtered ledger (from + to required, max 92 days). */
  async movementKpis(caller: Caller, f: MovementFilter) {
    istRange(f.from, f.to, true);
    const t = await this.read.movementTotals(this.scope(caller, f.warehouseId), f);
    return { ...t, netUnits: t.inUnits - t.outUnits };
  }

  async movements(caller: Caller, f: MovementFilter, p: Paging) {
    const scope = this.scope(caller, f.warehouseId);
    const rows = await this.read.movements(scope, f, {
      limit: p.limit,
      offset: offsetOf(p),
      after: decodeCursor(p.cursor),
    });
    const page = toPageResult(rows, p, (r) => [r.createdAt.toISOString(), r.id]);
    return { ...page, items: await this.movementViews(page.items) };
  }

  private async movementViews(rows: MovementRow[]) {
    const bins = await this.binCodes(rows.flatMap((r) => [r.binId ?? null, r.fromBinId ?? null]));
    const [whs, people] = await Promise.all([
      this.warehouseNames(rows.map((r) => r.warehouseId)),
      this.deps.authClient.contacts(
        rows.flatMap((r) => (r.actorUserId === null ? [] : [r.actorUserId])),
      ),
    ]);
    return rows.map((m) => {
      const signed =
        (m.toStatus !== null && IN_WAREHOUSE.has(m.toStatus) ? m.qty : 0) -
        (m.fromStatus !== null && IN_WAREHOUSE.has(m.fromStatus) ? m.qty : 0);
      return {
        id: m.id,
        at: m.createdAt,
        type: m.type,
        movement: MOVEMENT_LABEL[m.type] ?? m.type,
        sku: m.sku,
        product: m.name,
        variantId: m.variantId,
        batchId: m.batchId,
        batchNo: m.batchNo,
        warehouse: whs.get(m.warehouseId) ?? {
          id: m.warehouseId,
          code: null,
          name: null,
          type: null,
        },
        quantity: signed === 0 ? m.qty : signed,
        signed: signed !== 0,
        fromStatus: m.fromStatus,
        toStatus: m.toStatus,
        reference: m.refNo,
        refNo: m.refNo,
        refType: m.refType,
        refId: m.refId,
        ...movementEnds(m, bins),
        refLink: m.refId === null ? null : { type: m.refType, id: m.refId, no: m.refNo },
        actorName:
          m.actorUserId === null ? 'System' : (people.get(m.actorUserId)?.fullName ?? null),
      };
    });
  }

  async movement(caller: Caller, id: string) {
    const m = await this.read.movement(id);
    if (m === null) throw new NotFoundError('Movement');
    caller.access.require(KEY, m.warehouseId);
    const [variants, batch, bins, people] = await Promise.all([
      this.deps.stockRepository.variants([m.variantId]),
      this.deps.stockRepository.batch(m.batchId),
      this.binCodes([m.binId]),
      this.deps.authClient.contacts(m.actorUserId === null ? [] : [m.actorUserId]),
    ]);
    const [view] = await this.movementViews([
      {
        ...m,
        type: m.type,
        fromStatus: m.fromStatus,
        toStatus: m.toStatus,
        ownerType: m.ownerType,
        sku: variants[0]?.sku ?? null,
        name: variants[0]?.name ?? null,
        batchNo: batch?.batchNo ?? null,
      },
    ]);
    return {
      ...view,
      bin: m.binId === null ? null : { id: m.binId, code: bins.get(m.binId)?.binCode ?? null },
      ownerType: m.ownerType,
      sellableDelta: m.sellableDelta,
      damagedDelta: m.damagedDelta,
      reason: m.reason,
      actor:
        m.actorUserId === null
          ? { id: null, name: 'System' }
          : { id: m.actorUserId, name: people.get(m.actorUserId)?.fullName ?? null },
      requestId: m.requestId,
    };
  }

  async *movementsCsv(caller: Caller, f: MovementFilter) {
    const scope = this.scope(caller, f.warehouseId);
    yield 'Date & time,Movement,SKU,Product,Batch,Warehouse,Quantity,Reference\n';
    let after: readonly unknown[] | null = null;
    for (let i = 0; i < 200; i += 1) {
      const rows = await this.read.movements(scope, f, { limit: 1000, offset: null, after });
      for (const v of await this.movementViews(rows.slice(0, 1000)))
        yield `${[v.at, v.movement, v.sku, v.product, v.batchNo, v.warehouse.name, v.quantity, v.reference].map(csvCell).join(',')}\n`;
      if (rows.length <= 1000) return;
      const last = rows[999];
      if (last === undefined) return;
      after = [last.createdAt.toISOString(), last.id];
    }
  }

  // ── W4.10 ownership ──

  ownershipKpis(caller: Caller, warehouseId: string | undefined, fresh: boolean) {
    return this.cached(`own:${this.scopeKey(caller, warehouseId)}`, fresh, async () => {
      const ids = this.ids(caller, warehouseId);
      const [rows, pending, due] = await Promise.all([
        this.read.ownershipTotals(this.scope(caller, warehouseId), warehouseId),
        this.deps.stockRollups.titlePending(ids),
        this.deps.stockRollups.sorReturnDue(ids),
      ]);
      const total = rows.reduce((a, r) => a + r.physical, 0);
      const block = (k: OwnerType) => {
        const r = rows.find((x) => x.ownerType === k);
        return {
          label: OWNER_LABEL[k],
          onHand: r?.physical ?? 0,
          pctOfTotal: pct(r?.physical ?? 0, total),
          value: r?.value ?? '0',
        };
      };
      return {
        SOR: {
          ...block('SOR'),
          vendorCount: rows.find((r) => r.ownerType === 'SOR')?.vendors ?? 0,
        },
        FARMX: block('FARMX'),
        JIT: block('JIT'),
        /** D-84: units FarmX paid for already as a loss; worth nothing, waiting for disposal. */
        LOSS_BOOKED: { ...block('LOSS_BOOKED'), value: '0' },
        // D-77 W19.01: vendor units on live orders whose title has not passed (order line price).
        titlePending: { units: pending.units, value: pending.value },
        // SOR units past their return window (vendor ageing risk, selling price else MRP).
        ageingRisk: { units: due.units, value: due.value },
        valueBasis: 'Selling price, else MRP',
        unit: 'On-hand packs',
        note: 'Legal title and settlement triggers require client confirmation. Ownership is recorded per stock record.',
        asOf: new Date().toISOString(),
      };
    });
  }

  /** 01.05 ownership by vendor (keyset by vendor). */
  async ownershipVendors(
    caller: Caller,
    f: { owner: string; q?: string; warehouseId?: string },
    p: Paging,
  ) {
    const after = decodeCursor(p.cursor) as [string] | null;
    const rows = await this.read.ownershipVendors(this.scope(caller, f.warehouseId), f, {
      limit: p.limit,
      after: after?.[0] ?? null,
    });
    const page = rows.slice(0, p.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => ({
        vendor: { id: r.vendorId, code: r.code, name: r.name, gstin: r.gstin },
        activeSkus: r.activeSkus,
        units: r.units,
        value: r.value,
        ageingOver60: r.ageingOver60,
        returnDue: f.owner === 'SOR' ? r.returnDue : null,
        // D-77 W19.01: past the return window · due within 30 days · older than 60 days
        risk:
          f.owner !== 'SOR'
            ? null
            : r.returnDue > 0
              ? 'HIGH'
              : r.dueWithin30 > 0
                ? 'MEDIUM'
                : r.ageingOver60 > 0
                  ? 'LOW'
                  : 'NONE',
        dueWithin30: f.owner === 'SOR' ? r.dueWithin30 : null,
      })),
      nextCursor:
        rows.length > p.limit && last !== undefined ? encodeCursor([last.vendorId]) : null,
      limit: p.limit,
    };
  }

  async ownership(
    caller: Caller,
    f: { model?: string; vendorId?: string; q?: string; warehouseId?: string },
    p: Paging,
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const rows = await this.read.ownership(scope, f, {
      limit: p.limit,
      offset: offsetOf(p),
      after: decodeCursor(p.cursor),
    });
    const page = toPageResult(rows, p, (r) => [r.name, r.warehouseId, r.ownerType, r.variantId]);
    const [whs, vendors] = await Promise.all([
      this.warehouseNames(page.items.map((r) => r.warehouseId)),
      this.vendorNames(page.items.map((r) => r.vendorId)),
    ]);
    return {
      ...page,
      items: page.items.map((r) => ({
        product: { variantId: r.variantId, sku: r.sku, name: r.name },
        vendor: r.vendorId === null ? null : (vendors.get(r.vendorId) ?? null),
        warehouse: whs.get(r.warehouseId) ?? {
          id: r.warehouseId,
          code: null,
          name: null,
          type: null,
        },
        ownerType: r.ownerType,
        ownership: OWNER_LABEL[r.ownerType as OwnerType],
        onHand: r.physical,
        available: r.available,
        batchId: r.topBatchId,
      })),
    };
  }

  // ── W4.06 alerts / W4.07 plan ──

  alertKpis(caller: Caller, warehouseId: string | undefined, fresh: boolean) {
    return this.cached(`alert-kpis:${this.scopeKey(caller, warehouseId)}`, fresh, async () => {
      const c = await this.read.alertCounts(this.scope(caller, warehouseId), warehouseId);
      return {
        lowStock: c.low,
        lowStockLabel: 'At or below the minimum',
        outOfStock: c.out,
        outOfStockLabel: 'No sellable stock',
        suggestedRestock: c.suggested,
        suggestedLabel: 'Packs · target minus available',
        asOf: new Date().toISOString(),
      };
    });
  }

  async alertCount(caller: Caller, warehouseId?: string) {
    const c = await this.read.alertCounts(this.scope(caller, warehouseId), warehouseId);
    return { count: c.low + c.out, low: c.low, out: c.out };
  }

  async alerts(
    caller: Caller,
    f: {
      type?: 'all' | 'low' | 'out' | 'plan';
      warehouseId?: string;
      q?: string;
      vendorId?: string;
      brandId?: string;
    },
    p: Paging,
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const rows = await this.read.alerts(scope, f, {
      limit: p.limit,
      offset: offsetOf(p),
      after: decodeCursor(p.cursor),
    });
    const page = toPageResult(rows, p, (r) => [r.available, r.warehouseId, r.variantId]);
    return { ...page, items: await this.alertViews(page.items) };
  }

  private async alertViews(rows: AlertRow[]) {
    const [whs, vendors] = await Promise.all([
      this.warehouseNames(rows.map((r) => r.warehouseId)),
      this.vendorNames(rows.map((r) => r.vendorId)),
    ]);
    return rows.map((r) => {
      const target = r.targetStock > 0 ? r.targetStock : r.reorderLevel;
      return {
        product: { variantId: r.variantId, sku: r.sku, name: r.name },
        brand: r.brandName,
        vendor: r.vendorId === null ? null : (vendors.get(r.vendorId) ?? null),
        warehouse: whs.get(r.warehouseId) ?? {
          id: r.warehouseId,
          code: null,
          name: null,
          type: null,
        },
        available: r.available,
        minimum: r.reorderLevel,
        target: r.targetStock,
        safetyStock: r.safetyStock,
        inbound: r.inbound,
        levelPct: target <= 0 ? null : Math.min(100, pct(r.available, target)),
        suggested: r.suggested,
        state: r.state,
      };
    });
  }

  async restockPlan(
    caller: Caller,
    f: { month?: string; warehouseId?: string; vendorId?: string; brandId?: string; q?: string },
    p: Paging,
  ) {
    const page = await this.alerts(caller, { ...f, type: 'plan' }, p);
    return {
      ...page,
      month: f.month ?? new Date().toISOString().slice(0, 7),
      note: 'Suggested = target stock − available − open inbound. Review demand before approval.',
    };
  }

  async restockPlanItem(caller: Caller, variantId: string, warehouseId: string) {
    caller.access.require(KEY, warehouseId);
    const [alert] = (
      await this.read.alerts(
        this.scope(caller, warehouseId),
        { type: 'plan', warehouseId },
        { limit: 500, offset: null, after: null },
      )
    ).filter((a) => a.variantId === variantId);
    const [issued, supply, t] = await Promise.all([
      this.read.issuedByMonth(warehouseId, variantId, 3),
      this.deps.stockRepository.vendorSupply([variantId]),
      this.read.totals(this.scope(caller, warehouseId), { warehouseId, variantId }),
    ]);
    const preferred = supply.find((s) => s.isPreferred) ?? supply[0];
    return {
      variantId,
      warehouseId,
      available: t.available,
      target: alert?.targetStock ?? 0,
      minimum: alert?.reorderLevel ?? 0,
      inbound: alert?.inbound ?? 0,
      suggested: alert?.suggested ?? 0,
      issuedLast3Months: issued,
      avgMonthlyIssue:
        issued.length === 0
          ? 0
          : Math.round(issued.reduce((s, r) => s + r.units, 0) / issued.length),
      leadTimeDays: preferred?.leadTimeDays ?? null,
      preferredVendorId: preferred?.vendorId ?? null,
    };
  }

  async reservedBatches(caller: Caller, warehouseId?: string) {
    return this.read.reservedBatchCount(this.scope(caller, warehouseId), warehouseId);
  }
}
