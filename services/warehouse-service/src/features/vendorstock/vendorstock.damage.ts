import { ConflictError, NotFoundError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { decodeCursor, encodeCursor } from '../../middleware/paging.js';
import { GRACE_DAYS } from '../consignment/index.js';
import type { IncidentRow } from './vendorstock.repository.js';
import { DAY_MS, dayMs, istToday, rupees, settlementEffect, storageAccrual, type Responsibility } from './vendorstock.rules.js';
import type { VendorCaller } from './vendorstock.service.js';

const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) => new ConflictError(message, { details: { reason, ...details } });
const paise = (rupeesText: number) => BigInt(Math.round(rupeesText * 100));
const OPEN = ['AWAITING_ELECTION', 'RETURN_CHOSEN', 'DESTROY_CHOSEN'];
const CHOSEN = ['RETURN_CHOSEN', 'DESTROY_CHOSEN'];
const afterOf = (cursor: string | undefined) => {
  const c = decodeCursor(cursor);
  return c === null ? null : { at: new Date(String(c[0])), id: String(c[1]) };
};
const pageOf = (rows: IncidentRow[], limit: number) => {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items, nextCursor: rows.length > limit && last !== undefined ? encodeCursor([last.createdAt.toISOString(), last.id]) : null, limit };
};

export interface IncidentInput {
  sourceType: 'VARIANCE' | 'HOLD';
  sourceId: string;
  responsibility: Responsibility;
  returnFreight: number;
  destructionFee: number;
  note?: string | null;
}

/**
 * D-79 P7 damaged goods (#98–100) and the vendor disposition queue (#268–269). Staff raise an
 * incident from a DAMAGED receiving variance or a quality hold on vendor-owned stock; the vendor
 * elects return or certified destruction; staff carry it out through the existing return-to-vendor
 * or write-off flow and record the finished document here (no stock or money moves in this class).
 */
export class VendorDamage {
  constructor(private readonly deps: Pick<Cradle, 'vendorStockRepository' | 'stockService' | 'consignmentService' | 'runInTransaction' | 'auditService' | 'config'>) {}

  private get repo() {
    return this.deps.vendorStockRepository;
  }

  private view(i: IncidentRow) {
    const freight = rupees(i.returnFreightPaise);
    const fee = rupees(i.destructionFeePaise);
    return {
      incidentId: i.id,
      incidentNo: i.incidentNo,
      consignmentId: i.receivingId,
      vendorId: i.vendorId,
      nodeId: i.warehouseId,
      variantId: i.variantId,
      batchId: i.batchId,
      units: i.qty,
      value: rupees(i.valuePaise),
      responsibility: i.responsibility,
      settlementEffect: settlementEffect(i.responsibility as Responsibility, { freight, fee }),
      returnFreight: freight,
      destructionFee: fee,
      status: i.status === 'CANCELLED' ? 'CLOSED' : i.status,
      cancelled: i.status === 'CANCELLED',
      election: i.election,
      electedAt: i.electedAt,
      dispositionNo: i.dispositionNo,
      executedAt: i.executedAt,
      reportedAt: i.createdAt,
      note: i.note,
      version: i.version,
    };
  }

  /** Item / batch names for a page of incidents (one projection + batch read). */
  private async named(rows: readonly IncidentRow[]) {
    const [facts, batches] = await Promise.all([
      this.deps.stockService.variantRows([...new Set(rows.map((r) => r.variantId))]),
      this.deps.stockService.batchRows([...new Set(rows.map((r) => r.batchId))]),
    ]);
    const name = new Map(facts.map((v) => [v.variantId, `${v.name} ${v.packLabel}`]));
    const batch = new Map(batches.map((b) => [b.id, b.batchNo]));
    return rows.map((r) => ({ ...this.view(r), item: name.get(r.variantId) ?? r.variantId, batch: batch.get(r.batchId) ?? null }));
  }

  private async one(row: IncidentRow) {
    const [v] = await this.named([row]);
    if (v === undefined) throw new NotFoundError('Damage incident');
    return v;
  }

  // ── vendor (#98–100) ──

  async vendorList(vendorId: string, f: { status?: string; from?: string; to?: string }, p: { cursor?: string; limit: number }) {
    const status = f.status === undefined ? undefined : f.status === 'CLOSED' ? ['CLOSED', 'CANCELLED'] : [f.status];
    const page = pageOf(await this.repo.incidents({ vendorId, status, from: f.from, to: f.to }, p.limit, afterOf(p.cursor)), p.limit);
    return { ...page, items: await this.named(page.items) };
  }

  async vendorGet(vendorId: string, id: string) {
    const i = await this.repo.incident(id);
    if (i?.vendorId !== vendorId) throw new NotFoundError('Damage incident');
    return {
      ...(await this.one(i)),
      // Evidence photos and logger readings are kept by the warehouse; streaming them to vendors is Future.
      evidenceCount: i.evidence.length,
      photos: [],
      logger: [],
      evidenceStatus: 'NOT_AVAILABLE',
    };
  }

  async elect(vc: VendorCaller, id: string, b: { election: 'RETURN' | 'DESTROY'; note?: string | null }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const i = await this.repo.lockIncident(tx, id);
      if (i?.vendorId !== vc.vendorId) throw new NotFoundError('Damage incident');
      if (i.status !== 'AWAITING_ELECTION') {
        if (i.election === b.election && CHOSEN.includes(i.status)) return i;
        throw conflict('ELECTION_CLOSED', 'This incident no longer takes an election', { status: i.status });
      }
      const done = await this.repo.updateIncident(tx, id, {
        status: b.election === 'RETURN' ? 'RETURN_CHOSEN' : 'DESTROY_CHOSEN',
        election: b.election,
        electionNote: b.note ?? null,
        electedBy: vc.userId,
        electedAt: new Date(),
      });
      await this.deps.auditService.record(tx, { userId: vc.userId, ip: vc.ip, requestId: vc.requestId }, {
        action: 'vendor.damage_elected',
        targetType: 'damage_incident',
        targetId: id,
        before: { status: i.status },
        after: { election: b.election },
        reason: b.note ?? null,
      });
      return done;
    });
    return this.one(row);
  }

  // ── staff: raise, list, cancel, dispositions (#268), execute (#269) ──

  async create(caller: Caller, b: IncidentInput) {
    const existing = await this.repo.incidentBySource(b.sourceType, b.sourceId);
    if (existing !== null) {
      caller.access.require('inventory.view', existing.warehouseId);
      return this.view(existing);
    }
    const src = await this.source(b);
    caller.access.require('inventory.exception_raise', src.warehouseId);
    try {
      const row = await this.deps.runInTransaction(async (tx) => {
        const created = await this.repo.createIncident(tx, {
          incidentNo: await this.deps.stockService.nextDocNo(tx, 'DMG'),
          sourceType: b.sourceType,
          sourceId: b.sourceId,
          warehouseId: src.warehouseId,
          vendorId: src.vendorId,
          variantId: src.variantId,
          batchId: src.batchId,
          receivingId: src.receivingId,
          qty: src.qty,
          responsibility: b.responsibility,
          valuePaise: src.valuePaise,
          returnFreightPaise: paise(b.returnFreight),
          destructionFeePaise: paise(b.destructionFee),
          note: b.note ?? null,
          evidence: src.evidence,
          createdBy: caller.userId,
        });
        await this.audit(tx, caller, 'damage_incident.raised', created.id, null, { sourceType: b.sourceType, sourceId: b.sourceId, qty: src.qty, responsibility: b.responsibility });
        await this.emit(tx, created, 'RAISED', caller.requestId);
        return created;
      });
      return this.view(row);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const again = await this.repo.incidentBySource(b.sourceType, b.sourceId);
      if (again === null) throw err;
      return this.view(again);
    }
  }

  private async source(b: IncidentInput) {
    if (b.sourceType === 'VARIANCE') {
      const v = await this.repo.varianceSource(b.sourceId);
      if (v === null) throw new NotFoundError('Receiving variance');
      if (v.type !== 'DAMAGED') throw conflict('NOT_DAMAGE', 'Only a DAMAGED receiving variance can become a damage incident', { type: v.type });
      if (v.vendorId === null || (v.ownerType !== 'SOR' && v.ownerType !== 'JIT')) throw conflict('NOT_VENDOR_STOCK', 'Only vendor-owned (SOR / JIT) goods take a vendor election');
      if (v.batchId === null) throw conflict('NO_BATCH', 'The receiving line has no batch yet');
      return { warehouseId: v.warehouseId, vendorId: v.vendorId, variantId: v.variantId, batchId: v.batchId, receivingId: v.receivingId, qty: v.qty, valuePaise: paise(Number(v.value)), evidence: v.mediaIds };
    }
    const h = await this.repo.holdSource(b.sourceId);
    if (h === null) throw new NotFoundError('Quality hold');
    if (h.status === 'CLOSED' || h.status === 'CANCELLED') throw conflict('HOLD_CLOSED', 'The hold is closed', { status: h.status });
    if (h.vendorId === null || (h.ownerType !== 'SOR' && h.ownerType !== 'JIT')) throw conflict('NOT_VENDOR_STOCK', 'Only vendor-owned (SOR / JIT) goods take a vendor election');
    return { warehouseId: h.warehouseId, vendorId: h.vendorId, variantId: h.variantId, batchId: h.batchId, receivingId: null, qty: h.qty, valuePaise: paise(h.qty * Number(h.price)), evidence: h.evidenceKeys };
  }

  async list(caller: Caller, f: { warehouseId?: string; vendorId?: string; status?: string; from?: string; to?: string }, p: { cursor?: string; limit: number }) {
    if (f.warehouseId !== undefined) caller.access.require('inventory.view', f.warehouseId);
    const page = pageOf(
      await this.repo.incidents(
        { vendorId: f.vendorId, warehouseIds: f.warehouseId === undefined ? caller.access.scope('inventory.view') : [f.warehouseId], status: f.status?.split(','), from: f.from, to: f.to },
        p.limit,
        afterOf(p.cursor),
      ),
      p.limit,
    );
    return { ...page, items: await this.named(page.items) };
  }

  /** #268 vendor disposition queue: the vendor chose, the warehouse has not carried it out yet. */
  dispositions(caller: Caller, f: { warehouseId?: string; vendorId?: string }, p: { cursor?: string; limit: number }) {
    return this.list(caller, { ...f, status: CHOSEN.join(',') }, p);
  }

  async get(caller: Caller, id: string) {
    const i = await this.repo.incident(id);
    if (i === null) throw new NotFoundError('Damage incident');
    caller.access.require('inventory.view', i.warehouseId);
    return { ...(await this.one(i)), sourceType: i.sourceType, sourceId: i.sourceId, evidence: i.evidence, electionNote: i.electionNote, cancelReason: i.cancelReason };
  }

  /** #269: record the finished return (RTV dispatched / closed) or destruction (write-off posted with its certificate). */
  async execute(caller: Caller, id: string, b: { dispositionId: string; expectedVersion: number }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const i = await this.repo.lockIncident(tx, id);
      if (i === null) throw new NotFoundError('Damage incident');
      caller.access.require('inventory.write_off', i.warehouseId);
      if (i.version !== b.expectedVersion) throw conflict('VERSION_CONFLICT', 'The incident changed; reload it', { version: i.version });
      if (!CHOSEN.includes(i.status)) throw conflict('NOT_CHOSEN', i.status === 'AWAITING_ELECTION' ? 'The vendor has not chosen yet' : `The incident is ${i.status}`, { status: i.status });
      const doc =
        i.status === 'RETURN_CHOSEN'
          ? await this.repo.doneReturn(i.vendorId, i.warehouseId, i.batchId, b.dispositionId).then((r) => (r === null ? null : { id: r.id, no: r.rtvNo }))
          : await this.repo.doneWriteOff(i.warehouseId, i.batchId, b.dispositionId).then((r) => (r === null ? null : { id: r.id, no: r.woNo }));
      if (doc === null)
        throw conflict(
          'DISPOSITION_NOT_DONE',
          i.status === 'RETURN_CHOSEN'
            ? 'Give a return to vendor of this vendor and batch at this node that is dispatched or closed'
            : 'Give a write-off of this batch at this node that is posted with its destruction certificate',
        );
      const done = await this.repo.updateIncident(tx, id, { status: 'CLOSED', dispositionId: doc.id, dispositionNo: doc.no, executedBy: caller.userId, executedAt: new Date() });
      await this.audit(tx, caller, 'damage_incident.executed', id, { status: i.status }, { dispositionNo: doc.no });
      await this.emit(tx, done, 'EXECUTED', caller.requestId);
      return done;
    });
    return this.view(row);
  }

  async cancel(caller: Caller, id: string, b: { reason: string; expectedVersion: number }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const i = await this.repo.lockIncident(tx, id);
      if (i === null) throw new NotFoundError('Damage incident');
      caller.access.require('inventory.exception_raise', i.warehouseId);
      if (i.version !== b.expectedVersion) throw conflict('VERSION_CONFLICT', 'The incident changed; reload it', { version: i.version });
      if (!OPEN.includes(i.status)) throw conflict('INVALID_STATE', `The incident is ${i.status}`, { status: i.status });
      const done = await this.repo.updateIncident(tx, id, { status: 'CANCELLED', cancelledBy: caller.userId, cancelledAt: new Date(), cancelReason: b.reason });
      await this.audit(tx, caller, 'damage_incident.cancelled', id, { status: i.status }, null, b.reason);
      await this.emit(tx, done, 'CANCELLED', caller.requestId, b.reason);
      return done;
    });
    return this.view(row);
  }

  // ── #245 storage charges ──

  async storageCharges(caller: Caller, nodeId: string) {
    caller.access.require('inventory.view', nodeId);
    const today = istToday();
    const rate = this.deps.config.SOR_STORAGE_PAISE_PER_UNIT_DAY;
    const rows = [];
    let after: [string, string, string, string] | null = null;
    // Lots past their return window + grace (the daily job charges these).
    for (let n = 0; n < 10; n += 1) {
      const page = await this.deps.consignmentService.sorLots({ warehouseId: nodeId, dueWithinDays: -(GRACE_DAYS + 1) }, 500, after);
      rows.push(...page.slice(0, 500));
      const last = page[499];
      if (page.length <= 500 || last === undefined) break;
      after = [last.dueOn.toISOString().slice(0, 10), last.batchId, last.vendorId, last.warehouseId];
    }
    const items = rows.map((r) => {
      const dueOn = r.dueOn.toISOString().slice(0, 10);
      const days = Math.max(0, Math.round((dayMs(today) - dayMs(dueOn)) / DAY_MS) - GRACE_DAYS);
      const accrued = storageAccrual({ dueOn, today, graceDays: GRACE_DAYS, units: r.units, ratePaisePerUnitDay: rate });
      return { vendorId: r.vendorId, vendorName: r.vendorName, variantId: r.variantId, sku: r.sku, item: r.productName, batchId: r.batchId, batch: r.batchNo, units: r.units, returnDueOn: dueOn, chargingSince: new Date(dayMs(dueOn) + (GRACE_DAYS + 1) * DAY_MS).toISOString().slice(0, 10), daysCharged: days, accrued: rupees(accrued) };
    });
    const byVendor = new Map<string, { vendorId: string; vendorName: string | null; units: number; accruedPaise: number }>();
    for (const i of items) {
      const v = byVendor.get(i.vendorId) ?? { vendorId: i.vendorId, vendorName: i.vendorName, units: 0, accruedPaise: 0 };
      v.units += i.units;
      v.accruedPaise += Math.round(Number(i.accrued) * 100);
      byVendor.set(i.vendorId, v);
    }
    return {
      nodeId,
      ratePerUnitDay: rate > 0 ? rupees(rate) : null,
      graceDays: GRACE_DAYS,
      rateSet: rate > 0,
      vendors: [...byVendor.values()].map((v) => ({ vendorId: v.vendorId, vendorName: v.vendorName, units: v.units, accrued: rupees(v.accruedPaise) })),
      items,
      capped: rows.length >= 5_000,
    };
  }

  private audit(tx: Tx, caller: Caller, action: string, id: string, before: object | null, after: object | null, reason: string | null = null) {
    return this.deps.auditService.record(tx, { userId: caller.userId, ip: caller.ip, requestId: caller.requestId }, { action, targetType: 'damage_incident', targetId: id, before, after, reason });
  }

  private emit(tx: Tx, i: IncidentRow, change: 'RAISED' | 'EXECUTED' | 'CANCELLED', requestId: string, note: string | null = null) {
    return emitWarehouseEvent(
      tx,
      'warehouse.vendor_damage_changed.v1',
      { incidentId: i.id, incidentNo: i.incidentNo, vendorId: i.vendorId, warehouseId: i.warehouseId, status: i.status, change, units: i.qty, note, at: new Date().toISOString() },
      requestId,
    );
  }
}
