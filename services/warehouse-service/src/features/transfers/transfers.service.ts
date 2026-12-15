import { AppError, ConflictError, ErrorCode, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import type { StockMove } from '../stock/index.js';
import { istDay } from './transfers.rules.js';

type TransferRow = NonNullable<Awaited<ReturnType<Cradle['restockRepository']['transfer']>>>;

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const refuse = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...details } });
const state = (message: string, reason = 'INVALID_STATE') =>
  new ConflictError(message, { details: { reason } });
const stale = (current: number) =>
  new ConflictError('The transfer changed meanwhile; reload', {
    details: { reason: 'VERSION_CONFLICT', currentVersion: current },
  });

export interface ScanInput {
  code: string;
  stage: 'OUT' | 'IN';
  /** Batch-level codes (vendor barcode / GTIN / GS1) only: units in this scan. */
  qty?: number;
}

/**
 * D-77 W12.01–W12.07: scan-out at the source (PICKING → READY; unscanned units go back to their
 * bin), scan-in at the destination, cancel before departure, completion, timeline and KPIs.
 * Stock left AVAILABLE at pick time (restock dispatch), so ATP never sells picked units.
 */
const addIstDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const changePct = (now: number, was: number) => (was === 0 ? null : Math.round(((now - was) / was) * 1000) / 10);
/** IST day range [from, to] (default the last 30 days) and the equally long period before it. */
const periodOf = (from: string | undefined, to: string | undefined) => {
  const t = to ?? istDay(new Date());
  const f = from ?? addIstDays(t, -29);
  const start = new Date(`${f}T00:00:00+05:30`);
  const end = new Date(Date.parse(`${t}T00:00:00+05:30`) + 86_400_000);
  if (end <= start || end.getTime() - start.getTime() > 400 * 86_400_000)
    throw new ValidationError([{ path: 'querystring.from', message: 'from must be on or before to, at most 400 days' }]);
  return { from: f, to: t, start, end, prevStart: new Date(start.getTime() - (end.getTime() - start.getTime())) };
};

export class TransfersService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'transfersRepository'
      | 'restockRepository'
      | 'restockService'
      | 'stockEngine'
      | 'stockService'
      | 'labelsService'
      | 'assetsService'
      | 'runInTransaction'
      | 'auditService'
      | 'warehousesService'
    >,
  ) {}

  private get repo() {
    return this.deps.transfersRepository;
  }

  // ── W12.04 / W12.06 scans ──

  /** One scan: unit / carton QR counts each unit once per stage; batch codes add `qty`. */
  async scan(caller: Caller, id: string, input: ScanInput) {
    const pre = await this.deps.restockRepository.transfer(id);
    if (pre === null) throw new NotFoundError('Transfer');
    this.assertStage(caller, pre, input.stage);
    const code = input.code.trim();
    const hit = await this.deps.labelsService.lookupCode(code);
    if (hit === null) throw await this.refused(caller, pre, input, 'UNKNOWN_CODE', `${code} is not a FarmX or product code`);
    const onVariant = pre.lines.filter((l) => l.variantId === hit.variantId);
    if (onVariant.length === 0)
      throw await this.refused(caller, pre, input, 'NOT_ON_TRANSFER', 'This product is not on the transfer');
    const batches = await this.deps.stockService.batchRows(onVariant.map((l) => l.batchId));
    let units: { key: string; qty: number }[];
    let lineBatch: string | null;
    if (hit.kind === 'UNIT' || hit.kind === 'PARENT_LABEL') {
      lineBatch = hit.batchId;
      const parent = hit.kind === 'PARENT_LABEL' ? await this.deps.labelsService.parentUnits(hit.code) : null;
      units =
        parent !== null && parent.units.length > 0
          ? parent.units.map((u) => ({ key: u.qrCode, qty: 1 }))
          : [{ key: hit.code, qty: hit.units }];
    } else {
      const batchNo = hit.kind === 'GS1' ? hit.batchNo : null;
      lineBatch = batchNo === null ? null : (batches.find((b) => b.batchNo === batchNo)?.id ?? '');
      if (lineBatch === null && onVariant.some((l) => batches.find((b) => b.id === l.batchId)?.serialized === true))
        throw await this.refused(caller, pre, input, 'UNIT_SCAN_REQUIRED', 'Serialized batch: scan each unit QR');
      units = [{ key: `Q:${uuidv7()}`, qty: input.qty ?? 1 }];
    }
    const candidates = lineBatch === null ? onVariant : onVariant.filter((l) => l.batchId === lineBatch);
    if (candidates.length === 0)
      throw await this.refused(caller, pre, input, 'WRONG_BATCH', 'This batch is not on the transfer', {
        expected: [...new Set(onVariant.map((l) => batches.find((b) => b.id === l.batchId)?.batchNo ?? null))],
      });
    const n = units.reduce((s, u) => s + u.qty, 0);
    const result = await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockFresh(tx, id);
      this.assertStage(caller, t, input.stage);
      const scanned = (l: TransferRow['lines'][number]) => (input.stage === 'OUT' ? l.scannedOutQty : l.scannedInQty);
      const line = t.lines.find((l) => candidates.some((c) => c.lineNo === l.lineNo) && scanned(l) + n <= l.qty);
      if (line === undefined) throw state('All units of this item are already scanned', 'OVER_SCAN');
      let added = 0;
      for (const u of units)
        if (
          await this.repo.insertScan(tx, {
            transferId: id,
            stage: input.stage,
            lineNo: line.lineNo,
            code,
            unitKey: u.key,
            qty: u.qty,
            scannedBy: caller.userId,
          })
        )
          added += u.qty;
      if (added === 0) throw state('Already scanned', 'ALREADY_SCANNED');
      if (!(await this.repo.bumpScan(tx, id, line.lineNo, input.stage, added)))
        throw state('All units of this item are already scanned', 'OVER_SCAN');
      return { lineNo: line.lineNo, added, scanned: scanned(line) + added, qty: line.qty };
    });
    return { stage: input.stage, code, ...result };
  }

  /** W12.04 confirm scan-out: unscanned units go back to their bin (reason), PICKING → READY. */
  async scanOut(caller: Caller, id: string, input: { reason?: string | null; expectedVersion: number }) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockFresh(tx, id);
      caller.access.require('inventory.transfer', t.sourceWarehouseId);
      if (t.status !== 'PICKING') throw state(`The transfer is ${t.status}`);
      if (t.version !== input.expectedVersion) throw stale(t.version);
      if (t.lines.every((l) => l.scannedOutQty === 0))
        throw state('Nothing is scanned; cancel the transfer instead', 'NOTHING_SCANNED');
      const shorts = t.lines.filter((l) => l.qty > l.scannedOutQty);
      if (shorts.length > 0 && (input.reason ?? '').trim().length < 5)
        throw refuse('REASON_REQUIRED', 'Give the reason for the units not scanned out');
      await this.putBack(tx, caller, t, shorts.map((l) => ({ line: l, qty: l.qty - l.scannedOutQty })), 'Short at scan-out');
      for (const l of shorts)
        await this.deps.restockRepository.updateTransferLine(tx, id, l.lineNo, {
          qty: l.scannedOutQty,
          shortOutQty: { increment: l.qty - l.scannedOutQty },
        });
      await this.deps.restockRepository.updateTransfer(tx, id, { status: 'READY' });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer.scanned_out',
        targetType: 'transfer',
        targetId: id,
        after: { shortLines: shorts.map((l) => ({ lineNo: l.lineNo, short: l.qty - l.scannedOutQty })) },
        reason: shorts.length > 0 ? (input.reason ?? null) : null,
      });
    });
    return this.deps.restockService.transferView(caller, id);
  }

  /** PICKING / READY → CANCELLED before departure: stock back to its bin, documents cancelled. */
  async cancel(caller: Caller, id: string, input: { reason: string; expectedVersion: number }) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockFresh(tx, id);
      caller.access.require('inventory.transfer', t.sourceWarehouseId);
      if ((t.status !== 'PICKING' && t.status !== 'READY') || t.departedAt !== null)
        throw state('Only a transfer that has not left can be cancelled');
      if (t.version !== input.expectedVersion) throw stale(t.version);
      await this.putBack(tx, caller, t, t.lines.map((l) => ({ line: l, qty: l.qty })), `Cancelled: ${input.reason}`);
      for (const d of await this.repo.docs(id, tx))
        if (d.status === 'ISSUED') await this.repo.cancelDoc(tx, d.id, caller.userId, 'Transfer cancelled');
      // Shippers / loggers packed for it are free again.
      await this.deps.assetsService.packForShipment(tx, { userId: caller.userId }, { id, warehouseId: t.sourceWarehouseId }, [], 'transfer');
      await this.deps.restockRepository.updateTransfer(tx, id, {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledBy: caller.userId,
        cancelReason: input.reason,
        tripId: null,
        appDriverTrip: false,
      });
      if (t.restockRequestId !== null) {
        for (const l of t.lines)
          if (l.qty > 0)
            await this.deps.restockRepository.updateLine(tx, t.restockRequestId, l.variantId, {
              dispatchedQty: { decrement: l.qty },
            });
        // The approved request can be dispatched again (or cancelled on its own).
        await this.deps.restockRepository.updateRequest(tx, t.restockRequestId, { status: 'APPROVED' });
      }
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer.cancelled',
        targetType: 'transfer',
        targetId: id,
        reason: input.reason,
      });
    });
    return this.deps.restockService.transferView(caller, id);
  }

  /** W12.07: RECEIVED with every claim decided and nothing left in QC hold → COMPLETED. */
  async complete(caller: Caller, id: string, input: { expectedVersion: number }) {
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockFresh(tx, id);
      caller.access.require('inventory.receive', t.destWarehouseId);
      if (t.status !== 'RECEIVED') throw state('Receive or claim every unit first');
      if (t.version !== input.expectedVersion) throw stale(t.version);
      const open = (await this.repo.claimsOf(id, tx)).filter((c) => c.status === 'DRAFT' || c.status === 'SUBMITTED');
      if (open.length > 0)
        throw new ConflictError(`Decide claim ${open.map((c) => c.claimNo).join(', ')} first`, {
          details: { reason: 'CLAIM_OPEN', claimNos: open.map((c) => c.claimNo) },
        });
      const held = await this.repo.qcHeld(t.destWarehouseId, [...new Set(t.lines.map((l) => l.batchId))], tx);
      if (held > 0)
        throw new ConflictError(`${String(held)} units of these batches are still in QC hold`, {
          details: { reason: 'QC_PENDING', qcHold: held },
        });
      await this.deps.restockRepository.updateTransfer(tx, id, {
        status: 'COMPLETED',
        completedAt: new Date(),
        completedBy: caller.userId,
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer.completed',
        targetType: 'transfer',
        targetId: id,
      });
    });
    return this.deps.restockService.transferView(caller, id);
  }

  // ── reads ──

  /** W12.05: milestones, audit trail, documents and claims of one transfer. */
  async timeline(caller: Caller, id: string) {
    const view = await this.deps.restockService.transferView(caller, id);
    const [audit, docs, claims, scans] = await Promise.all([
      this.deps.auditService.forTargets([id], null, 100),
      this.repo.docs(id),
      this.repo.claimsOf(id),
      this.repo.scans(id),
    ]);
    const at = (s: string) => scans.filter((x) => x.stage === s).at(-1)?.scannedAt ?? null;
    return {
      transfer: view,
      milestones: [
        { key: 'PICK_LIST', label: 'Pick list created', at: view.dispatchedAt },
        { key: 'SCAN_OUT', label: 'First unit scanned out', at: at('OUT') },
        { key: 'DOCUMENT', label: 'Challan / invoice issued', at: docs.find((d) => d.status === 'ISSUED')?.issuedAt ?? null },
        { key: 'DEPARTED', label: 'Truck left', at: view.departedAt },
        { key: 'ETA', label: 'Expected arrival', at: view.etaAt },
        { key: 'SCAN_IN', label: 'First unit scanned in', at: at('IN') },
        { key: 'RECEIVED', label: 'Received', at: view.receivedAt },
        { key: 'COMPLETED', label: 'Completed', at: view.completedAt },
      ],
      documents: docs.map((d) => ({
        id: d.id,
        kind: d.kind,
        docNo: d.docNo,
        status: d.status,
        ewayRequired: d.ewayRequired,
        ewayNo: d.ewayNo,
        issuedAt: d.issuedAt,
      })),
      claims: claims.map((c) => ({ id: c.id, claimNo: c.claimNo, status: c.status, units: c.lines.reduce((s, l) => s + l.qty, 0) })),
      events: audit.slice(0, 100).map((a) => ({ id: a.id, action: a.action, actorUserId: a.actorUserId, at: a.createdAt, reason: a.reason })),
    };
  }

  /** W12.01 tiles. */
  async kpis(caller: Caller, warehouseId?: string, range: { from?: string; to?: string } = {}) {
    if (warehouseId !== undefined) caller.access.require('inventory.view', warehouseId);
    const scope = caller.access.scope('inventory.view');
    const dayStart = new Date(`${istDay(new Date())}T00:00:00+05:30`);
    // D-78 C47: period counts (default the last 30 IST days) against the period before.
    const r = periodOf(range.from, range.to);
    const [k, pendingApproval, now, before] = await Promise.all([
      this.repo.kpis(scope, warehouseId, dayStart),
      this.repo.pendingApproval(scope, warehouseId),
      this.repo.periodCounts(scope, warehouseId, r.start, r.end),
      this.repo.periodCounts(scope, warehouseId, r.prevStart, r.start),
    ]);
    return {
      from: r.from,
      to: r.to,
      total: now.total,
      completed: now.completed,
      exceptions: now.exceptions,
      delta: {
        previous: before,
        changePct: { total: changePct(now.total, before.total), completed: changePct(now.completed, before.completed) },
        basis: 'PREVIOUS_PERIOD',
      },
      pendingApproval,
      picking: k?.picking ?? 0,
      readyToShip: k?.ready ?? 0,
      inTransit: k?.inTransit ?? 0,
      receivedToday: k?.receivedToday ?? 0,
      toComplete: k?.toComplete ?? 0,
      openClaims: k?.openClaims ?? 0,
      valueInTransitPaise: Number(k?.valueInTransitPaise ?? 0),
    };
  }

  /** D-78 N17 transfers analytics (default the last 6 months). */
  async analytics(caller: Caller, warehouseId: string | undefined, range: { from?: string; to?: string }) {
    if (warehouseId !== undefined) caller.access.require('inventory.view', warehouseId);
    const r = periodOf(range.from ?? addIstDays(istDay(new Date()), -182), range.to);
    const a = await this.repo.analytics(caller.access.scope('inventory.view'), warehouseId, r.start, r.end);
    const [variants, whs] = await Promise.all([
      this.deps.stockService.projection(a.top.map((x) => x.variantId)),
      this.deps.warehousesService.findMany(a.ends.map((x) => x.warehouseId)),
    ]);
    const types = a.byType.reduce((n, x) => n + x.count, 0);
    const units = a.top.reduce((n, x) => n + x.units, 0);
    const pctOf = (n: number, of: number) => (of === 0 ? 0 : Math.round((n / of) * 1000) / 10);
    return {
      from: r.from,
      to: r.to,
      trend: a.trend,
      byType: a.byType.map((x) => ({ ...x, pct: pctOf(x.count, types) })),
      // pct = share of the top-5 units.
      topProducts: a.top.map((x) => {
        const v = variants.find((y) => y.variantId === x.variantId);
        return { variantId: x.variantId, sku: v?.sku ?? null, name: v?.name ?? null, units: x.units, pct: pctOf(x.units, units) };
      }),
      byWarehouse: a.ends.map((x) => {
        const w = whs.find((y) => y.id === x.warehouseId);
        return { warehouse: { id: x.warehouseId, code: w?.code ?? null, name: w?.name ?? null }, inUnits: x.inUnits, outUnits: x.outUnits };
      }),
    };
  }

  /** W12.02: stock on both ends, destination thresholds and the vendor-owned share at the source. */
  async preview(caller: Caller, q: { sourceWarehouseId: string; destWarehouseId: string; variantId: string }) {
    caller.access.require('inventory.view', q.destWarehouseId);
    const [src, dst, lots] = await Promise.all([
      this.deps.stockService.levelsFor(q.sourceWarehouseId, [q.variantId]),
      this.deps.stockService.levelsFor(q.destWarehouseId, [q.variantId]),
      this.deps.stockService.lotsFor(q.sourceWarehouseId, [q.variantId]),
    ]);
    const s = src.get(q.variantId);
    const d = dst.get(q.variantId);
    if (s === undefined || d === undefined) throw new NotFoundError('Product');
    const vendorOwned = lots.filter((l) => l.ownerType !== 'FARMX').reduce((n, l) => n + l.available, 0);
    return {
      variantId: q.variantId,
      sku: s.sku,
      name: s.name,
      source: { warehouseId: q.sourceWarehouseId, available: s.available, safetyStock: s.safetyStock, vendorOwnedUnits: vendorOwned },
      destination: {
        warehouseId: q.destWarehouseId,
        available: d.available,
        inbound: d.inbound,
        reorderLevel: d.reorderLevel,
        targetStock: d.targetStock,
        suggestedQty: d.suggested,
        // Bin capacity per SKU is not modelled (cube rules only): Future.
        capacity: 'NOT_AVAILABLE' as const,
      },
      sorNote:
        vendorOwned > 0
          ? 'Vendor-owned (SOR / JIT) units move between FarmX nodes as a movement, not a sale (FR-WMS-16).'
          : null,
    };
  }

  // ── helpers ──

  private assertStage(caller: Caller, t: TransferRow, stage: 'OUT' | 'IN') {
    if (stage === 'OUT') {
      caller.access.require('inventory.transfer', t.sourceWarehouseId);
      if (t.status !== 'PICKING') throw state('Scan-out is open while the transfer is being picked');
    } else {
      caller.access.require('inventory.receive', t.destWarehouseId);
      const arriving =
        t.status === 'IN_TRANSIT' || t.status === 'PARTIALLY_RECEIVED' || (t.status === 'READY' && t.tripId === null);
      if (!arriving) throw state('The transfer is not arriving');
    }
  }

  private async lockFresh(tx: Tx, id: string): Promise<TransferRow> {
    const t = await this.deps.restockRepository.lockTransfer(tx, id);
    if (t === null) throw new NotFoundError('Transfer');
    return t;
  }

  /** Units picked but not leaving go back to the bin they came from (system move). */
  private async putBack(
    tx: Tx,
    caller: Caller,
    t: TransferRow,
    rows: { line: TransferRow['lines'][number]; qty: number }[],
    reason: string,
  ) {
    const moves: StockMove[] = rows
      .filter((r) => r.qty > 0)
      .map((r) => {
        if (r.line.sourcePositionId === null) throw state('This transfer predates scan-out; it cannot go back');
        return { type: 'TRANSFER_IN', from: 'IN_TRANSIT', to: 'AVAILABLE', qty: r.qty, target: { id: r.line.sourcePositionId } };
      });
    if (moves.length === 0) return;
    await this.deps.stockEngine.apply(tx, moves, {
      commandId: uuidv7(),
      kind: 'TRANSFER_CANCEL',
      refType: 'TRANSFER',
      refId: t.id,
      refNo: t.trNo,
      reason,
      actorUserId: caller.userId,
      requestId: caller.requestId,
      enforce: 'system',
    });
  }

  /** A refused scan is logged (own transaction) before the 422 goes back. */
  private async refused(
    caller: Caller,
    t: TransferRow,
    input: ScanInput,
    reason: string,
    message: string,
    extra: Record<string, unknown> = {},
  ) {
    await this.deps.runInTransaction((tx) =>
      this.deps.auditService.record(tx, actorOf(caller), {
        action: 'transfer.scan_refused',
        targetType: 'transfer',
        targetId: t.id,
        after: { stage: input.stage, code: input.code.slice(0, 80), reason },
      }),
    );
    return refuse(reason, message, extra);
  }
}
