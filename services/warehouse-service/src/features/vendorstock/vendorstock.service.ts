import { NotFoundError } from '@farmx/common/errors';
import { workbook } from '@farmx/common/sheets';
import type { Cradle } from '@fastify/awilix';

import { renderDocPdf } from '../../adapters/doc-pdf.js';
import { decodeCursor, encodeCursor } from '../../middleware/paging.js';
import { GRACE_DAYS, type SorDueRow } from '../consignment/index.js';
import { SOR_ALERT_BEFORE, SOR_RETURN_BEFORE } from '../stock/index.js';
import type { BatchRow, PositionRow } from './vendorstock.repository.js';
import {
  CYCLE_DAYS,
  DAY_MS,
  EXPORT_MAX,
  OFFTAKE_WEEKS,
  type Tier,
  binState,
  dayMs,
  fyQuarter,
  istToday,
  ladderStepOf,
  money,
  plusDays,
  projectWriteOff,
  rupees,
  storageAccrual,
  tierOf,
} from './vendorstock.rules.js';

/** The acting vendor portal user (from the vendor guard). */
export interface VendorCaller {
  userId: string;
  vendorId: string;
  ip: string | null;
  requestId: string;
}

const dateOf = (d: Date | null) => (d === null ? null : d.toISOString().slice(0, 10));
const LIST_MAX = 5_000;
/** In-memory page of an already-computed vendor list (bounded at 5,000 rows per vendor). */
const pageOf = <T>(rows: readonly T[], p: { cursor?: string; limit: number }) => {
  const start = Number(decodeCursor(p.cursor)?.[0] ?? 0);
  const items = rows.slice(start, start + p.limit);
  return { items, nextCursor: start + p.limit < rows.length ? encodeCursor([start + p.limit]) : null, limit: p.limit };
};

const statusOf = (r: PositionRow, today: string): 'AVAILABLE' | 'QUARANTINED' | 'EXPIRED' =>
  r.expired > 0 || (dateOf(r.expiryDate) ?? '9999-12-31') < today ? 'EXPIRED' : r.held > 0 ? 'QUARANTINED' : 'AVAILABLE';

/**
 * D-79 P7 vendor portal stock (#16, #73–78, #87–90): the vendor's own positions only — every query
 * names the vendor, other vendors' bins come back blank. Values = units × selling price, else MRP
 * (the figure SOR ageing and receiving variances use).
 */
export class VendorStockService {
  constructor(
    private readonly deps: Pick<Cradle, 'vendorStockRepository' | 'consignmentService' | 'fulfilmentExceptions' | 'runInTransaction' | 'auditService' | 'config' | 'vendorClient'>,
  ) {}

  private get repo() {
    return this.deps.vendorStockRepository;
  }

  /** Guard: null = no vendor master row (an advertiser not linked yet). */
  async vendorStatus(id: string): Promise<string | null> {
    return (await this.repo.vendorStatus(id))?.status ?? null;
  }

  // ── #16 nodes ──

  async nodes() {
    const nodes = await this.repo.nodes();
    const zones = await this.repo.zones(nodes.map((n) => n.id));
    return nodes.map((n) => ({
      nodeId: n.id,
      code: n.code,
      name: n.name,
      status: n.status === 'ACTIVE' ? 'OK' : 'DEGRADED',
      zones: zones.filter((z) => z.warehouseId === n.id).map((z) => ({ zoneId: z.id, code: z.code, name: z.name })),
    }));
  }

  private async nodeNames(): Promise<Map<string, string>> {
    return new Map((await this.repo.nodes()).map((n) => [n.id, n.name]));
  }

  // ── #73–76 inventory ──

  async inventorySummary(vendorId: string) {
    const rows = await this.repo.nodeTotals(vendorId);
    return {
      nodes: rows.map((r) => ({
        nodeId: r.warehouseId,
        name: r.name,
        units: r.units,
        value: Number(r.value).toFixed(2),
        status: r.status === 'ACTIVE' ? 'OK' : 'DEGRADED',
        note: r.status === 'ACTIVE' ? null : r.status === 'LIMITED' ? 'This node is running limited operations' : 'This node is not operating',
      })),
    };
  }

  async inventory(vendorId: string, f: { node?: string; status?: string; q?: string }, p: { cursor?: string; limit: number }) {
    const after = decodeCursor(p.cursor) as [string, string, string] | null;
    const rows = await this.repo.positions(vendorId, { warehouseId: f.node, status: f.status, q: f.q }, p.limit, after);
    const today = istToday();
    const items = rows.slice(0, p.limit);
    const last = items.at(-1);
    return {
      items: items.map((r) => ({
        rowId: r.id,
        nodeId: r.warehouseId,
        item: r.item ?? r.variantId,
        pack: r.pack,
        sku: r.sku,
        batch: r.batchNo,
        expiry: dateOf(r.expiryDate),
        location: `${r.warehouseName} · ${r.binCode ?? 'Not in a bin yet'}`,
        binId: r.binId,
        onHand: r.onHand,
        reserved: r.reserved,
        available: r.available,
        status: statusOf(r, today),
      })),
      nextCursor:
        rows.length > p.limit && last !== undefined ? encodeCursor([last.warehouseId, dateOf(last.expiryDate) ?? '9999-12-31', last.id]) : null,
      limit: p.limit,
    };
  }

  async binMap(vendorId: string, nodeId: string, zoneId: string) {
    const zones = await this.repo.zones([nodeId]);
    if (!zones.some((z) => z.id === zoneId)) throw new NotFoundError('Zone');
    const [bins, stock] = await Promise.all([this.repo.zoneBins(nodeId, zoneId), this.repo.zoneStock(vendorId, nodeId, zoneId)]);
    const today = istToday();
    const mine = new Map<string, { units: number; held: number; tiers: (Tier | null)[] }>();
    for (const s of stock) {
      const m = mine.get(s.binId) ?? { units: 0, held: 0, tiers: [] };
      m.units += s.units;
      m.held += s.held;
      m.tiers.push(tierOf({ expiry: dateOf(s.expiryDate), mfg: dateOf(s.mfgDate), shelfLifeMonths: s.shelfLifeMonths, today }).tier);
      mine.set(s.binId, m);
    }
    return {
      bins: bins.map((b) => {
        const m = mine.get(b.id);
        return {
          binId: b.id,
          aisle: b.rackCode.split('-')[0] ?? b.rackCode,
          rack: b.rackCode,
          shelf: b.level === null ? '—' : String(b.level),
          code: b.code,
          // Bins without this vendor's stock are blank: neither other vendors' stock nor emptiness is shown.
          state: m === undefined ? 'OTHER' : binState({ quarantined: m.held, tiers: m.tiers }),
          units: m?.units ?? 0,
        };
      }),
    };
  }

  async bin(vendorId: string, binId: string) {
    const rows = await this.repo.positions(vendorId, { binId }, 100, null);
    const bin = await this.repo.bin(binId);
    if (rows.length === 0 || bin === null) throw new NotFoundError('Bin');
    const moves = await this.repo.binMoves(binId, [...new Set(rows.map((r) => r.batchId))]);
    const lastScanAt = moves[0]?.createdAt ?? null;
    return {
      binId,
      code: bin.code,
      batches: rows.map((r) => ({ batch: r.batchNo, item: r.item ?? r.variantId, expiry: dateOf(r.expiryDate), units: r.onHand, reserved: r.reserved })),
      scans: moves.map((m) => ({ at: m.createdAt, by: 'FarmX warehouse', units: m.qty, type: m.type })),
      lastScanAt,
      stale: lastScanAt === null || Date.now() - lastScanAt.getTime() > CYCLE_DAYS * DAY_MS,
    };
  }

  // ── #77 discrepancy → W15 exception ──

  async reportDiscrepancy(vc: VendorCaller, b: { item: string; batch: string; bin?: string; expectedUnits: number; seenUnits: number; note?: string }) {
    const rows = await this.repo.positions(vc.vendorId, { q: b.batch }, 100, null);
    const match = rows.filter((r) => r.batchNo.toLowerCase() === b.batch.toLowerCase() && (b.bin === undefined || r.binCode?.toLowerCase() === b.bin.toLowerCase()));
    const pos = match[0];
    if (pos === undefined) throw new NotFoundError('Stock of yours with that batch' + (b.bin === undefined ? '' : ' in that bin'));
    const ex = await this.deps.runInTransaction(async (tx) => {
      const row = await this.deps.fulfilmentExceptions.raise(tx, {
        type: 'STOCK_DRIFT',
        cause: 'DRIFT',
        warehouseId: pos.warehouseId,
        variantId: pos.variantId,
        batchId: pos.batchId,
        binId: b.bin === undefined ? null : pos.binId,
        impactedQty: Math.abs(b.expectedUnits - b.seenUnits),
        reportedLocation: pos.binCode,
        title: `Vendor reports ${String(b.seenUnits)} seen vs ${String(b.expectedUnits)} expected: ${b.item} batch ${pos.batchNo}`,
        diagnostic: { source: 'VENDOR_PORTAL', item: b.item, expectedUnits: b.expectedUnits, seenUnits: b.seenUnits, note: b.note ?? null, systemUnits: pos.onHand },
        reportedBy: null,
        vendorId: vc.vendorId,
        dedupeKey: `vdisc:${vc.vendorId}:${pos.batchId}:${pos.binId ?? 'none'}`,
        links: [{ refType: 'batch', refId: pos.batchId, label: pos.batchNo }],
      });
      await this.deps.auditService.record(tx, { userId: vc.userId, ip: vc.ip, requestId: vc.requestId }, {
        action: 'vendor.discrepancy_reported',
        targetType: 'exception',
        targetId: row.id,
        after: { batchId: pos.batchId, expectedUnits: b.expectedUnits, seenUnits: b.seenUnits },
        reason: b.note ?? null,
      });
      return row;
    });
    // Only Super Admin adjusts stock: the report opens (or joins) a stock exception for the warehouse.
    return { exceptionNo: ex.exNo, status: ex.status, node: pos.warehouseName, message: 'Sent to the warehouse team. Only FarmX adjusts stock after a check.' };
  }

  // ── #78 export ──

  async export(vendorId: string, f: { format: 'xlsx' | 'pdf'; node?: string }) {
    const rows: PositionRow[] = [];
    let after: [string, string, string] | null = null;
    while (rows.length < EXPORT_MAX) {
      const page: PositionRow[] = await this.repo.positions(vendorId, { warehouseId: f.node }, 500, after);
      rows.push(...page.slice(0, 500));
      const last = page[499];
      if (page.length <= 500 || last === undefined) break;
      after = [last.warehouseId, dateOf(last.expiryDate) ?? '9999-12-31', last.id];
    }
    // shortcut: synchronous and capped at 5,000 rows; move to a BullMQ export job when a vendor holds more.
    const today = istToday();
    const head = ['Item', 'SKU', 'Batch', 'Expiry', 'Node', 'Bin', 'On hand', 'Reserved', 'Available', 'Status'];
    const body = rows.slice(0, EXPORT_MAX).map((r) => [
      r.item ?? r.variantId,
      r.sku,
      r.batchNo,
      dateOf(r.expiryDate),
      r.warehouseName,
      r.binCode,
      r.onHand,
      r.reserved,
      r.available,
      statusOf(r, today),
    ]);
    if (f.format === 'xlsx')
      return { file: workbook([{ name: 'Inventory', rows: [head, ...body] }]), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', name: `farmx-inventory-${today}.xlsx` };
    const file = await renderDocPdf({
      kicker: 'FarmX vendor portal',
      title: 'Inventory report',
      subtitle: `As of ${today} (IST)`,
      facts: [
        ['Rows', body.length],
        ['Units on hand', body.reduce((n, r) => n + Number(r[6]), 0)],
      ],
      columns: [
        { label: 'Item', width: 150 },
        { label: 'Batch', width: 70 },
        { label: 'Expiry', width: 60 },
        { label: 'Location', width: 110 },
        { label: 'On hand', width: 50, align: 'right' },
        { label: 'Avail.', width: 45, align: 'right' },
        { label: 'Status', width: 38 },
      ],
      rows: rows.slice(0, EXPORT_MAX).map((r) => [r.item ?? r.variantId, r.batchNo, dateOf(r.expiryDate), `${r.warehouseName} ${r.binCode ?? ''}`, r.onHand, r.available, statusOf(r, today).slice(0, 5)]),
      at: new Date(),
    });
    return { file, mime: 'application/pdf', name: `farmx-inventory-${today}.pdf` };
  }

  // ── #87–90 expiry ──

  /** Every non-empty batch row with its tier, weekly off-take and projected write-off (units + ₹). */
  private async expiryRows(vendorId: string, node?: string) {
    const today = istToday();
    const [batches, sales] = await Promise.all([
      this.repo.batches(vendorId, node === undefined ? {} : { warehouseId: node }, LIST_MAX),
      this.repo.offtake(vendorId, plusDays(today, -7 * OFFTAKE_WEEKS)),
    ]);
    const weekly = new Map(sales.map((s) => [`${s.warehouseId}:${s.variantId}`, Math.max(s.units, 0) / OFFTAKE_WEEKS]));
    const groups = new Map<string, BatchRow[]>();
    for (const b of batches) groups.set(`${b.warehouseId}:${b.variantId}`, [...(groups.get(`${b.warehouseId}:${b.variantId}`) ?? []), b]);
    const writeOff = new Map<BatchRow, number>();
    for (const [k, g] of groups)
      for (const [b, units] of projectWriteOff(g.map((b) => ({ key: b, expiry: dateOf(b.expiryDate), units: b.units })), weekly.get(k) ?? 0, today)) writeOff.set(b, units);
    return batches.map((b) => {
      const t = tierOf({ expiry: dateOf(b.expiryDate), mfg: dateOf(b.mfgDate), shelfLifeMonths: b.shelfLifeMonths, today });
      const wo = t.tier === 'EXPIRED' ? b.units : (writeOff.get(b) ?? 0);
      return { b, ...t, weeklyOfftake: Math.round((weekly.get(`${b.warehouseId}:${b.variantId}`) ?? 0) * 10) / 10, writeOffUnits: wo };
    });
  }

  async expirySummary(vendorId: string) {
    const rows = await this.expiryRows(vendorId);
    const q = fyQuarter(istToday());
    const tiers = (['GREEN', 'AMBER', 'RED', 'EXPIRED'] as const).map((tier) => {
      const of = rows.filter((r) => r.tier === tier);
      return { tier, value: of.reduce((s, r) => s + Number(money(r.b.units, r.b.price)), 0).toFixed(2), units: of.reduce((n, r) => n + r.b.units, 0), batches: of.length };
    });
    const projected = rows
      .filter((r) => (dateOf(r.b.expiryDate) ?? '9999-12-31') <= q.end)
      .reduce((s, r) => s + Number(money(r.writeOffUnits, r.b.price)), 0);
    return { tiers, projectedWriteOff: projected.toFixed(2), quarter: q.label, basis: `FEFO: weekly off-take = last ${String(OFFTAKE_WEEKS)} weeks of sales / ${String(OFFTAKE_WEEKS)}` };
  }

  async expiryBatches(vendorId: string, f: { tier?: Tier; node?: string; q?: string }, p: { cursor?: string; limit: number }) {
    const q = f.q?.toLowerCase();
    const [all, ladders] = await Promise.all([this.expiryRows(vendorId, f.node), this.deps.vendorClient.ladders(vendorId)]);
    const rows = all.filter(
      (r) => r.tier !== null && (f.tier === undefined || r.tier === f.tier) && (q === undefined || `${r.b.item ?? ''} ${r.b.batchNo}`.toLowerCase().includes(q)),
    );
    const page = pageOf(rows, p);
    return {
      ...page,
      items: page.items.map((r) => ({
        batchId: `${r.b.batchId}:${r.b.warehouseId}`,
        item: r.b.item ?? r.b.variantId,
        pack: r.b.pack,
        batch: r.b.batchNo,
        node: r.b.warehouseName,
        nodeId: r.b.warehouseId,
        expiresOn: dateOf(r.b.expiryDate),
        units: r.b.units,
        shelfLifeLeftPct: r.leftPct ?? 0,
        daysLeft: r.daysLeft ?? 0,
        tier: r.tier,
        ...this.step(r.daysLeft ?? null, r.tier, r.b.categoryId, ladders),
        weeklyOfftake: r.weeklyOfftake,
        projectedWriteOff: money(r.writeOffUnits, r.b.price),
      })),
    };
  }

  /** Ladder step + % of a batch (null while vendor-service is unreachable or the batch is expired / not on the ladder). */
  private step(daysLeft: number | null, tier: Tier | null, categoryId: string | null, ladders: Awaited<ReturnType<Cradle['vendorClient']['ladders']>>) {
    const hit = ladders === null || tier === 'EXPIRED' ? null : ladderStepOf(daysLeft, (categoryId === null ? undefined : ladders.byCategory.get(categoryId)) ?? ladders.defaults);
    return { ladderStep: hit?.step ?? null, discountPct: hit?.discountPct ?? null };
  }

  async unsold(vendorId: string, p: { cursor?: string; limit: number }) {
    const after = decodeCursor(p.cursor) as [string, string, string, string] | null;
    const [rows, names] = await Promise.all([this.deps.consignmentService.sorLots({ vendorId, dueWithinDays: 36_500 }, p.limit, after), this.nodeNames()]);
    const today = istToday();
    const rate = this.deps.config.SOR_STORAGE_PAISE_PER_UNIT_DAY;
    const items = rows.slice(0, p.limit);
    const last: SorDueRow | undefined = items.at(-1);
    return {
      items: items.map((r) => ({
        lotId: `${r.batchId}:${r.warehouseId}`,
        item: r.productName ?? r.variantId,
        sku: r.sku,
        batch: r.batchNo,
        node: names.get(r.warehouseId) ?? r.warehouseId,
        receivedAt: r.firstReceivedAt,
        // D-84: the six months count from the vendor's challan, not from the receipt.
        challanDate: dateOf(r.challanDate),
        ageDays: Math.max(0, Math.floor((dayMs(today) - dayMs(r.challanDate)) / DAY_MS)),
        windowDays: r.windowDays,
        day150At: plusDays(r.dueOn, -SOR_ALERT_BEFORE),
        returnBy: plusDays(r.dueOn, -SOR_RETURN_BEFORE),
        day180At: dateOf(r.dueOn),
        units: r.units,
        value: Number(r.value).toFixed(2),
        storageAccrued: rupees(storageAccrual({ dueOn: dateOf(r.dueOn) ?? today, today, graceDays: GRACE_DAYS, units: r.units, ratePaisePerUnitDay: rate })),
        storageRateSet: rate > 0,
      })),
      nextCursor: rows.length > p.limit && last !== undefined ? encodeCursor([dateOf(last.dueOn), last.batchId, last.vendorId, last.warehouseId]) : null,
      limit: p.limit,
    };
  }

  async expired(vendorId: string, p: { cursor?: string; limit: number }) {
    const rows = (await this.expiryRows(vendorId)).filter((r) => r.tier === 'EXPIRED' || r.b.expired > 0);
    const open = await this.repo.openDispositions(vendorId, [...new Set(rows.map((r) => r.b.batchId))]);
    const page = pageOf(rows, p);
    return {
      ...page,
      items: page.items.map((r) => ({
        batchId: `${r.b.batchId}:${r.b.warehouseId}`,
        item: r.b.item ?? r.b.variantId,
        batch: r.b.batchNo,
        node: r.b.warehouseName,
        expiredOn: dateOf(r.b.expiryDate),
        units: r.b.units,
        value: money(r.b.units, r.b.price),
        status: open.has(`${r.b.batchId}:${r.b.warehouseId}`) ? 'AWAITING_DISPOSITION' : 'BLOCKED',
      })),
    };
  }

  // ── D-79 P8 internal reads for vendor-service liquidation ──

  /** Every batch of the vendor with its expiry tier, off-take and projected write-off (≤ 5,000 rows). */
  async liquidationBatches(vendorId: string, districts?: readonly string[]) {
    const nodes = districts === undefined || districts.length === 0 ? null : new Set(await this.repo.warehousesForDistricts(districts));
    const rows = (await this.expiryRows(vendorId)).filter((r) => nodes === null || nodes.has(r.b.warehouseId));
    return rows.map((r) => ({
      batchId: r.b.batchId,
      warehouseId: r.b.warehouseId,
      node: r.b.warehouseName,
      variantId: r.b.variantId,
      categoryId: r.b.categoryId,
      sku: r.b.sku,
      item: r.b.item ?? r.b.variantId,
      pack: r.b.pack,
      batch: r.b.batchNo,
      units: r.b.units,
      available: r.b.available,
      held: r.b.held,
      expired: r.b.expired,
      expiresOn: dateOf(r.b.expiryDate),
      receivedAt: r.b.receivedAt,
      daysToExpiry: r.daysLeft,
      tier: r.tier,
      weeklyOfftake: r.weeklyOfftake,
      writeOffUnits: r.writeOffUnits,
      price: Number(r.b.price).toFixed(2),
    }));
  }

  /** SOR lots due for return within `dueWithinDays` (overdue included), with the drafted return and storage rate. */
  /** D-79 P10 vendor search (internal): own batches + consignments; another vendor's never match. */
  async search(vendorId: string, q: string) {
    const [batches, cons] = await Promise.all([this.repo.searchBatches(vendorId, q), this.repo.consignments(vendorId, { q }, 5, null)]);
    return [
      ...batches.map((b) => ({ kind: 'BATCH', id: b.id, title: b.batchNo, subtitle: [b.item, dateOf(b.expiryDate)].filter(Boolean).join(' · ') || null, consignmentId: b.consignmentId })),
      ...cons.slice(0, 5).map((c) => ({ kind: 'CONSIGNMENT', id: c.id, title: c.rcvNo, subtitle: [c.warehouseName, c.poNo].filter(Boolean).join(' · ') || null })),
    ];
  }

  async day180Lots(vendorId: string, dueWithinDays: number) {
    const rows: Awaited<ReturnType<VendorStockService['deps']['consignmentService']['sorLotsWithReturns']>> = [];
    let after: [string, string, string, string] | null = null;
    for (let n = 0; n < 4; n += 1) {
      const page = await this.deps.consignmentService.sorLotsWithReturns({ vendorId, dueWithinDays }, 250, after);
      rows.push(...page.slice(0, 250));
      const last = page[249];
      if (page.length <= 250 || last === undefined) break;
      after = [last.dueOn.toISOString().slice(0, 10), last.batchId, last.vendorId, last.warehouseId];
    }
    // shortcut: at most 1,000 lots per vendor; page this read if a vendor ever has more due at once.
    const names = await this.nodeNames();
    return {
      storageRatePaise: this.deps.config.SOR_STORAGE_PAISE_PER_UNIT_DAY,
      graceDays: GRACE_DAYS,
      lots: rows.map((r) => ({
        lotKey: `${r.batchId}:${r.warehouseId}`,
        batchId: r.batchId,
        warehouseId: r.warehouseId,
        node: names.get(r.warehouseId) ?? r.warehouseId,
        variantId: r.variantId,
        sku: r.sku,
        item: r.productName ?? r.variantId,
        batch: r.batchNo,
        units: r.units,
        value: Number(r.value).toFixed(2),
        receivedAt: r.firstReceivedAt,
        challanDate: dateOf(r.challanDate),
        returnBy: plusDays(r.dueOn, -SOR_RETURN_BEFORE),
        dueOn: dateOf(r.dueOn),
        rtvId: r.rtvId,
      })),
    };
  }
}
