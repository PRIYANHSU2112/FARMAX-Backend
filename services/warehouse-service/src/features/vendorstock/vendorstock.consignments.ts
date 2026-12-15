import { NotFoundError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import { decodeCursor, encodeCursor } from '../../middleware/paging.js';
import type { ConsignmentLineRow, ConsignmentRow } from './vendorstock.repository.js';
import { DAY_MS, NEW_DAYS, istToday, lineSplit, money, positionOf, rupees, settlementEffect, tierOf, type Responsibility } from './vendorstock.rules.js';

type State = 'settled' | 'soldNotSettled' | 'unsoldInDate' | 'flagged';
const STATES: readonly State[] = ['settled', 'soldNotSettled', 'unsoldInDate', 'flagged'];
const dateOf = (d: Date | null) => (d === null ? null : d.toISOString().slice(0, 10));
/** Summary covers at most this many open consignments (newest first). */
const SUMMARY_MAX = 500;

interface Computed {
  c: ConsignmentRow;
  lines: (ConsignmentLineRow & { parts: Record<State, number>; tier: string | null; daysLeft: number | null; day150: boolean })[];
  parts: Record<State, { units: number; value: number }>;
  flags: { kind: 'new' | 'expiry' | 'damaged' | 'day150'; label: string }[];
}

const partsOut = (p: Record<State, { units: number; value: number }>) => STATES.map((s) => ({ state: s, value: p[s].value.toFixed(2), units: p[s].units }));

/**
 * D-79 P7 consignments (#69–72): one consignment = one posted receiving of the vendor's SOR / JIT
 * goods. Sold (net title events), in stock and settled (vendor-service payables) are batch-wide
 * figures; each receipt line takes its share first in first out by receipt time.
 */
export class VendorConsignments {
  constructor(private readonly deps: Pick<Cradle, 'vendorStockRepository' | 'vendorClient'>) {}

  private get repo() {
    return this.deps.vendorStockRepository;
  }

  private async compute(vendorId: string, cons: readonly ConsignmentRow[]): Promise<{ items: Computed[]; settlement: 'OK' | 'NOT_AVAILABLE' }> {
    const lines = await this.repo.consignmentLines(vendorId, cons.map((c) => c.id));
    const batchIds = [...new Set(lines.map((l) => l.batchId).filter((b): b is string => b !== null))];
    const chunks: string[][] = [];
    for (let i = 0; i < batchIds.length; i += 100) chunks.push(batchIds.slice(i, i + 100));
    const [totals, settledParts, before, due] = await Promise.all([
      this.repo.batchTotals(vendorId, batchIds),
      Promise.all(chunks.map((c) => this.deps.vendorClient.settledUnits(vendorId, c))),
      this.repo.receivedBefore(
        vendorId,
        lines.flatMap((l) => (l.batchId === null ? [] : [{ batchId: l.batchId, at: l.createdAt, receivingId: l.receivingId }])),
      ),
      this.repo.dueFlags(vendorId, batchIds),
    ]);
    const settledOk = settledParts.every((m) => m !== null);
    const settled = new Map<string, number>();
    for (const m of settledParts) for (const [k, v] of m ?? []) settled.set(k, v);
    const total = new Map(totals.map((t) => [t.batchId, t]));
    const base = new Map(before.map((b) => [`${b.batchId}:${b.receivingId}`, b.units]));
    const today = istToday();
    const items = cons.map((c): Computed => {
      const mine = lines.filter((l) => l.receivingId === c.id);
      const parts: Computed['parts'] = { settled: { units: 0, value: 0 }, soldNotSettled: { units: 0, value: 0 }, unsoldInDate: { units: 0, value: 0 }, flagged: { units: 0, value: 0 } };
      const out = mine.map((l) => {
        const t = l.batchId === null ? undefined : total.get(l.batchId);
        const tier = tierOf({ expiry: dateOf(l.expiryDate), mfg: dateOf(l.mfgDate), shelfLifeMonths: l.shelfLifeMonths, today });
        const day150 = l.batchId !== null && due.has(l.batchId);
        const split =
          t === undefined
            ? { sold: 0, settled: 0, unsold: l.received, gone: 0 }
            : lineSplit({
                received: l.received,
                before: base.get(`${l.batchId ?? ''}:${l.receivingId}`) ?? 0,
                sold: t.sold,
                settled: settled.get(l.batchId ?? '') ?? 0,
                removed: Math.max(t.received - t.phys, 0),
              });
        // shortcut: held units are matched per line, not shared across consignments of one batch (rare: one batch, several receipts).
        const pos = positionOf({ ...split, flaggedAll: tier.tier === 'RED' || tier.tier === 'EXPIRED' || day150, held: t?.held ?? 0 });
        for (const s of STATES) {
          parts[s].units += pos[s];
          parts[s].value += Number(money(pos[s], l.price));
        }
        return { ...l, parts: pos, tier: tier.tier, daysLeft: tier.daysLeft, day150 };
      });
      const flags: Computed['flags'] = [];
      if (Date.now() - c.createdAt.getTime() < NEW_DAYS * DAY_MS) flags.push({ kind: 'new', label: 'Received this week' });
      const risky = out.find((l) => (l.tier === 'RED' || l.tier === 'EXPIRED') && l.parts.flagged > 0);
      if (risky !== undefined) flags.push({ kind: 'expiry', label: risky.tier === 'EXPIRED' ? `Batch ${risky.batchNo ?? ''} expired` : `Batch ${risky.batchNo ?? ''} near expiry` });
      if (mine.some((l) => l.damagedQty > 0)) flags.push({ kind: 'damaged', label: `${String(mine.reduce((n, l) => n + l.damagedQty, 0))} damaged at receipt` });
      if (out.some((l) => l.day150 && l.parts.flagged > 0)) flags.push({ kind: 'day150', label: 'Past day 150: return due soon' });
      return { c, lines: out, parts, flags };
    });
    return { items, settlement: settledOk ? 'OK' : 'NOT_AVAILABLE' };
  }

  async summary(vendorId: string) {
    const cons = (await this.repo.consignments(vendorId, { status: 'open' }, SUMMARY_MAX, null)).slice(0, SUMMARY_MAX);
    const { items, settlement } = await this.compute(vendorId, cons);
    const parts: Computed['parts'] = { settled: { units: 0, value: 0 }, soldNotSettled: { units: 0, value: 0 }, unsoldInDate: { units: 0, value: 0 }, flagged: { units: 0, value: 0 } };
    for (const i of items) for (const s of STATES) {
      parts[s].units += i.parts[s].units;
      parts[s].value += i.parts[s].value;
    }
    return { openCount: cons.length, position: partsOut(parts), settlement, capped: cons.length >= SUMMARY_MAX };
  }

  async list(vendorId: string, f: { status?: 'open' | 'closed'; state?: State; q?: string; from?: string; to?: string }, p: { cursor?: string; limit: number }) {
    const after = decodeCursor(p.cursor) as [string, string] | null;
    const rows = await this.repo.consignments(vendorId, f, p.limit, after);
    const page = rows.slice(0, p.limit);
    const { items, settlement } = await this.compute(vendorId, page);
    const last = page.at(-1);
    return {
      // `state` keeps the rows of this page holding units in that state (pages can come back short).
      items: items
        .filter((i) => f.state === undefined || i.parts[f.state].units > 0)
        .map((i) => ({
          consignmentId: i.c.id,
          number: i.c.rcvNo,
          poNo: i.c.poNo,
          node: i.c.warehouseName,
          receivedAt: i.c.grnPostedAt ?? i.c.createdAt,
          status: i.c.open ? 'open' : 'closed',
          units: i.lines.reduce((n, l) => n + l.received, 0),
          value: i.lines.reduce((s, l) => s + Number(money(l.received, l.price)), 0).toFixed(2),
          position: partsOut(i.parts),
          flags: i.flags,
          settlement,
        })),
      nextCursor: rows.length > p.limit && last !== undefined ? encodeCursor([last.createdAt.toISOString(), last.id]) : null,
      limit: p.limit,
    };
  }

  async detail(vendorId: string, id: string) {
    const [c] = await this.repo.consignments(vendorId, { ids: [id] }, 1, null);
    if (c === undefined) throw new NotFoundError('Consignment');
    const { items, settlement } = await this.compute(vendorId, [c]);
    const i = items[0];
    if (i === undefined) throw new NotFoundError('Consignment');
    const risky = i.lines.find((l) => l.parts.flagged > 0);
    return {
      consignmentId: c.id,
      number: c.rcvNo,
      poNo: c.poNo,
      node: c.warehouseName,
      receivedAt: c.grnPostedAt ?? c.createdAt,
      status: c.open ? 'open' : 'closed',
      risk:
        risky === undefined
          ? null
          : risky.tier === 'EXPIRED'
            ? `Batch ${risky.batchNo ?? ''} has expired`
            : risky.day150
              ? `Batch ${risky.batchNo ?? ''} is past day 150 of its return window`
              : risky.tier === 'RED'
                ? `Batch ${risky.batchNo ?? ''}: ${String(risky.daysLeft ?? 0)} days of shelf life left`
                : `Batch ${risky.batchNo ?? ''} has units on hold`,
      position: partsOut(i.parts),
      settlement,
      lines: i.lines.map((l) => {
        const main = STATES.reduce<State>((a, s) => (l.parts[s] > l.parts[a] ? s : a), 'unsoldInDate');
        return {
          lineId: String(l.lineNo),
          item: l.item ?? l.variantId,
          pack: l.pack,
          batch: l.batchNo,
          expiresOn: dateOf(l.expiryDate),
          received: l.received,
          settled: l.parts.settled,
          notSettled: l.parts.soldNotSettled,
          unsold: l.parts.unsoldInDate + l.parts.flagged,
          flagged: l.parts.flagged,
          value: money(l.received, l.price),
          state: main,
        };
      }),
    };
  }

  async receipt(vendorId: string, id: string) {
    const r = await this.repo.receiving(vendorId, id);
    if (r === null) throw new NotFoundError('Consignment');
    const lines = await this.repo.consignmentLines(vendorId, [id]);
    if (lines.length === 0) throw new NotFoundError('Consignment');
    const expected = lines.reduce((n, l) => n + l.expectedQty, 0);
    const counted = lines.reduce((n, l) => n + l.countedQty, 0);
    const damaged = lines.reduce((n, l) => n + l.damagedQty, 0);
    const [open] = (await this.repo.incidents({ vendorId, status: ['AWAITING_ELECTION', 'RETURN_CHOSEN', 'DESTROY_CHOSEN'] }, 50, null)).filter((x) => x.receivingId === id);
    return {
      number: r.rcvNo,
      poNo: r.poNo,
      postedAt: r.grnPostedAt,
      expected,
      received: counted - damaged,
      damaged,
      short: Math.max(expected - counted, 0),
      lines: lines.map((l) => ({ lineId: String(l.lineNo), item: l.item ?? l.variantId, batch: l.batchNo, expected: l.expectedQty, received: l.received, damaged: l.damagedQty, short: Math.max(l.expectedQty - l.countedQty, 0) })),
      // Receiving photos carry no GPS stamp yet and are not streamed to vendors (Future).
      photos: [],
      photosStatus: 'NOT_AVAILABLE',
      grnUrl: null,
      damage:
        open === undefined
          ? null
          : {
              incidentId: open.id,
              units: open.qty,
              returnFreight: rupees(open.returnFreightPaise),
              destructionFee: rupees(open.destructionFeePaise),
              election: open.election,
              settlementEffect: settlementEffect(open.responsibility as Responsibility, { freight: rupees(open.returnFreightPaise), fee: rupees(open.destructionFeePaise) }),
            },
    };
  }
}
