import { ConflictError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import type { ApplyContext, StockMove } from './stock.engine.js';
import type { CnLineRow } from './stock.inbound.repository.js';
import type { PositionRow } from './stock.repository.js';
import { type OwnerType, type StockStatus, isVendorOwned } from './stock.rules.js';

export interface CnLineInput {
  /** Caller's line reference (receiving line no) echoed back. */
  ref: number;
  variantId: string;
  batchNo: string;
  mfgDate?: string | null;
  expiryDate?: string | null;
  accepted: number;
  damaged: number;
  ownerType?: OwnerType | null;
  vendorId?: string | null;
}

export interface CnInput {
  warehouseId: string;
  vendorId: string | null;
  restockRequestId: string | null;
  receivingId: string;
  /** D-84: date of the vendor's delivery challan (null = not known: today). */
  challanDate: Date | null;
  gateEntryId: string | null;
  finalForGate: boolean;
  notes: string | null;
  idempotencyKey: string;
  lines: CnLineInput[];
}

export interface CnResult {
  receiptId: string;
  cnNo: string;
  gateWarning: { code: string; reason: string } | null;
  lines: { ref: number; lineNo: number; variantId: string; batchId: string }[];
}

const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...details } });

const ctx = (
  caller: Caller | null,
  kind: string,
  refNo: string,
  refId: string,
  reason: string | null,
  enforce: ApplyContext['enforce'],
): ApplyContext => ({
  commandId: uuidv7(),
  kind,
  refType: kind,
  refId,
  refNo,
  reason,
  actorUserId: caller?.userId ?? null,
  requestId: caller?.requestId ?? null,
  enforce,
});

/** Same owner dims as the CN line (FARMX stock carries no vendor). */
const sameOwner = (p: PositionRow, l: CnLineRow) =>
  p.ownerType === l.ownerType &&
  (p.vendorId ?? null) === (l.ownerType === 'FARMX' ? null : l.vendorId);

/**
 * D-74 decision 1 (CN at unload, GRN later), stock side. Every method runs INSIDE the caller's
 * transaction (receiving feature): the CN puts stock in custody (accepted → QC_HOLD + pending GRN,
 * damaged → QUARANTINED + rejected unposted); inspection holds move pending → rejected; the GRN
 * posts pending (auto-release only when the quality state is RELEASED); disposal writes rejected
 * stock off; void reverses a CN nothing has touched. Unposted figures live on the CN line and the
 * SKU summary and always change in the same transaction as the stock.
 */
export class StockInbound {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'stockInboundRepository'
      | 'stockRepository'
      | 'stockService'
      | 'stockEngine'
      | 'stockSettings'
      | 'stockQuality'
      | 'restockService'
      | 'gateEntries'
      | 'auditService'
    >,
  ) {}

  private get repo() {
    return this.deps.stockInboundRepository;
  }

  // ── CN (custody) ──

  async postCn(tx: Tx, caller: Caller, input: CnInput): Promise<CnResult> {
    const { stockRepository: sr, stockService, stockEngine } = this.deps;
    const ids = input.lines.map((l) => l.variantId);
    const [supply, s] = await Promise.all([
      sr.vendorSupply(ids),
      this.deps.stockSettings.all(input.warehouseId),
    ]);
    const variants = new Map((await sr.variants(ids, tx)).map((v) => [v.variantId, v]));
    const serializedCats = new Set(s['stock.serializedCategoryIds']);
    const receiptId = uuidv7();
    const cnNo = await stockService.nextDocNo(tx, 'CN');
    const moves: StockMove[] = [];
    const lines = [];
    const out: CnResult['lines'] = [];
    const unposted = new Map<string, { p: number; r: number }>();
    const consigned = [];
    let lineNo = 0;
    for (const [i, l] of input.lines.entries()) {
      if (l.accepted + l.damaged <= 0) continue;
      const vendorId = l.vendorId ?? input.vendorId;
      const sup = supply.find((x) => x.variantId === l.variantId && x.vendorId === vendorId);
      const ownerType: OwnerType = l.ownerType ?? sup?.ownershipModel ?? 'FARMX';
      const v = variants.get(l.variantId);
      if (v === undefined) throw new NotFoundError(`SKU ${l.variantId}`);
      const serialize =
        sup?.requiresUnitQr === true || v.categoryPath.some((c) => serializedCats.has(c));
      const batch = await stockService.upsertBatch(
        tx,
        {
          variantId: l.variantId,
          batchNo: l.batchNo,
          mfgDate: l.mfgDate,
          expiryDate: l.expiryDate,
        },
        vendorId,
        serialize,
        i,
      );
      // A recalled / blocked batch is never accepted: all of it is rejected custody.
      const pending = batch.qualityBlocked ? 0 : l.accepted;
      const rejected = l.damaged + (batch.qualityBlocked ? l.accepted : 0);
      const target = {
        warehouseId: input.warehouseId,
        variantId: l.variantId,
        batchId: batch.id,
        binId: null,
        ownerType,
        vendorId: ownerType === 'FARMX' ? null : vendorId,
      };
      // shortcut: one challan date per vendor's batch. A batch still in stock keeps its older date, so
      // goods may go back early but never late; per-consignment lots when that costs a vendor sales.
      if (isVendorOwned(ownerType) && vendorId !== null) {
        const lot = { batchId: batch.id, ownerType, vendorId };
        if (!(await sr.hasStock(tx, lot))) consigned.push(lot);
      }
      if (pending > 0)
        moves.push({ type: 'RECEIPT', from: 'RECEIVED', to: 'QC_HOLD', qty: pending, target });
      if (rejected > 0)
        moves.push({ type: 'RECEIPT', from: 'RECEIVED', to: 'QUARANTINED', qty: rejected, target });
      lineNo += 1;
      const initialStatus: StockStatus = pending > 0 ? 'QC_HOLD' : 'QUARANTINED';
      lines.push({
        lineNo,
        variantId: l.variantId,
        batchId: batch.id,
        binId: null,
        qty: pending + rejected,
        ownerType,
        vendorId,
        initialStatus,
        pendingGrnQty: pending,
        rejectedUnpostedQty: rejected,
      });
      out.push({ ref: l.ref, lineNo, variantId: l.variantId, batchId: batch.id });
      const u = unposted.get(l.variantId) ?? { p: 0, r: 0 };
      unposted.set(l.variantId, { p: u.p + pending, r: u.r + rejected });
    }
    if (lines.length === 0) throw conflict('NOTHING_TO_RECEIVE', 'No quantity to receive');
    await sr.createReceipt(tx, {
      id: receiptId,
      cnNo,
      warehouseId: input.warehouseId,
      sourceType: 'VENDOR',
      vendorId: input.vendorId,
      restockRequestId: input.restockRequestId,
      receivingId: input.receivingId,
      notes: input.notes,
      idempotencyKey: input.idempotencyKey,
      receivedBy: caller.userId,
      lines,
    });
    await stockEngine.apply(tx, moves, ctx(caller, 'RECEIPT', cnNo, receiptId, null, 'system'));
    if (input.challanDate !== null)
      for (const lot of consigned) await sr.startClock(tx, lot, input.challanDate);
    for (const [variantId, u] of unposted)
      await this.repo.bumpSummary(tx, input.warehouseId, variantId, u.p, u.r);
    if (input.restockRequestId !== null)
      await this.deps.restockService.applyProcurementReceipt(
        tx,
        input.restockRequestId,
        input.warehouseId,
        lines.map((l) => ({ variantId: l.variantId, qty: l.qty })),
      );
    await this.deps.stockQuality.publishReceipt(tx, receiptId, caller.requestId);
    let gateWarning: CnResult['gateWarning'] = null;
    if (input.gateEntryId !== null)
      gateWarning = (
        await this.deps.gateEntries.linkReceiptInTx(tx, caller, {
          gateEntryId: input.gateEntryId,
          receiptId,
          cnNo,
          warehouseId: input.warehouseId,
          vendorId: input.vendorId,
          finalForGate: input.finalForGate,
        })
      ).warning;
    await this.deps.auditService.record(tx, this.actor(caller), {
      action: 'stock.received',
      targetType: 'stock_receipt',
      targetId: receiptId,
      after: { cnNo, receivingId: input.receivingId, lines: lines.length },
    });
    return { receiptId, cnNo, gateWarning, lines: out };
  }

  // ── inspection hold: pending → rejected (QC_HOLD → QUARANTINED) ──

  async inspectHold(
    tx: Tx,
    caller: Caller,
    receiptId: string,
    holds: readonly { lineNo: number; qty: number }[],
    refNo: string,
    reason: string,
  ): Promise<void> {
    const cn = await this.mustOpenCn(tx, receiptId);
    for (const h of holds) {
      if (h.qty <= 0) continue;
      const l = this.line(cn.lines, h.lineNo);
      if (h.qty > l.pendingGrnQty)
        throw conflict(
          'HOLD_EXCEEDS_PENDING',
          `Line ${h.lineNo} has ${l.pendingGrnQty} units waiting`,
          {
            lineNo: h.lineNo,
          },
        );
      await this.take(tx, caller, cn.head.warehouseId, l, h.qty, 'QC_HOLD', 'QUARANTINED', {
        type: 'QUARANTINE',
        kind: 'QC',
        refNo,
        refId: receiptId,
        reason,
        enforce: 'system',
      });
      await this.repo.setLine(tx, receiptId, l.lineNo, { pending: -h.qty, rejected: h.qty });
      await this.repo.bumpSummary(tx, cn.head.warehouseId, l.variantId, -h.qty, h.qty);
    }
  }

  // ── GRN: posts pending (accounting); auto-release only when quality state = RELEASED ──

  async postGrn(tx: Tx, caller: Caller, receiptId: string, grnNo: string) {
    const cn = await this.mustOpenCn(tx, receiptId);
    const wh = cn.head.warehouseId;
    const accepted = new Map<string, number>();
    const out = [];
    for (const l of cn.lines) {
      const acc = l.pendingGrnQty;
      await this.repo.setLine(tx, receiptId, l.lineNo, { pending: -acc, grnAcceptedQty: acc });
      await this.repo.bumpSummary(tx, wh, l.variantId, -acc, 0);
      accepted.set(l.variantId, (accepted.get(l.variantId) ?? 0) + acc);
      out.push({
        lineNo: l.lineNo,
        variantId: l.variantId,
        batchId: l.batchId,
        accepted: acc,
        autoReleased: 0,
      });
    }
    await this.repo.setHead(tx, receiptId, {
      grnNo,
      grnPostedAt: new Date(),
      grnPostedBy: caller.userId,
    });
    if (cn.head.restockRequestId !== null)
      await this.deps.restockService.applyGrn(
        tx,
        cn.head.restockRequestId,
        [...accepted].map(([variantId, qty]) => ({ variantId, qty })),
      );
    const states = new Map(
      (
        await this.deps.stockRepository.batches(
          cn.lines.map((l) => l.batchId),
          tx,
        )
      ).map((b) => [b.id, b]),
    );
    for (const o of out) {
      const b = states.get(o.batchId);
      if (o.accepted === 0 || b?.qualityState !== 'RELEASED' || b.qualityBlocked) continue;
      o.autoReleased = (
        await this.releaseInTx(tx, caller, wh, o.batchId, o.accepted, grnNo, 'system', {
          strict: false,
        })
      ).qty;
    }
    return { grnNo, lines: out };
  }

  // ── disposal: rejected custody written off (QUARANTINED → WRITTEN_OFF) ──

  async dispose(
    tx: Tx,
    caller: Caller,
    receiptId: string,
    lineNo: number,
    qty: number,
    refNo: string,
    reason: string,
  ): Promise<void> {
    const cn = await this.repo.lockCn(tx, receiptId);
    if (cn === null) throw new NotFoundError('Receipt');
    const l = this.line(cn.lines, lineNo);
    if (qty > l.rejectedUnpostedQty)
      throw conflict(
        'EXCEEDS_REJECTED',
        `Line ${lineNo} has ${l.rejectedUnpostedQty} rejected units`,
        { lineNo },
      );
    await this.take(tx, caller, cn.head.warehouseId, l, qty, 'QUARANTINED', 'WRITTEN_OFF', {
      type: 'WRITE_OFF',
      kind: 'DSP',
      refNo,
      refId: receiptId,
      reason,
      enforce: 'system',
    });
    await this.repo.setLine(tx, receiptId, lineNo, { rejected: -qty });
    await this.repo.bumpSummary(tx, cn.head.warehouseId, l.variantId, 0, -qty);
  }

  // ── void: a CN nothing has touched leaves again (RECEIPT_VOID) ──

  async voidCn(tx: Tx, caller: Caller, receiptId: string, reason: string): Promise<void> {
    const cn = await this.mustOpenCn(tx, receiptId);
    const wh = cn.head.warehouseId;
    for (const l of cn.lines) {
      const moved =
        l.pendingGrnQty + l.rejectedUnpostedQty !== l.qty ||
        (await this.repo.unitCount(tx, wh, l.batchId)) > 0;
      if (moved)
        throw conflict('STOCK_ALREADY_MOVED', `Stock of ${cn.head.cnNo} has already moved`, {
          cnNo: cn.head.cnNo,
          lineNo: l.lineNo,
        });
      const base = {
        type: 'RECEIPT_VOID' as const,
        kind: 'RECEIPT_VOID',
        refNo: cn.head.cnNo,
        refId: receiptId,
        reason,
        enforce: 'none' as const,
      };
      if (l.pendingGrnQty > 0)
        await this.take(tx, caller, wh, l, l.pendingGrnQty, 'QC_HOLD', 'RECEIVED', base, true);
      if (l.rejectedUnpostedQty > 0)
        await this.take(
          tx,
          caller,
          wh,
          l,
          l.rejectedUnpostedQty,
          'QUARANTINED',
          'RECEIVED',
          base,
          true,
        );
      await this.repo.setLine(tx, receiptId, l.lineNo, {
        pending: -l.pendingGrnQty,
        rejected: -l.rejectedUnpostedQty,
      });
      await this.repo.bumpSummary(tx, wh, l.variantId, -l.pendingGrnQty, -l.rejectedUnpostedQty);
    }
    await this.repo.setHead(tx, receiptId, {
      voidedAt: new Date(),
      voidedBy: caller.userId,
      voidReason: reason,
    });
    if (cn.head.restockRequestId !== null)
      await this.deps.restockService.revertProcurementReceipt(
        tx,
        cn.head.restockRequestId,
        cn.lines.map((l) => ({ variantId: l.variantId, qty: l.qty })),
      );
    await this.deps.auditService.record(tx, this.actor(caller), {
      action: 'stock.receipt_voided',
      targetType: 'stock_receipt',
      targetId: receiptId,
      after: { cnNo: cn.head.cnNo },
      reason,
    });
  }

  // ── release gate (D-74 §9) ──

  /**
   * QC_HOLD → AVAILABLE of a batch at a warehouse, capped by QC_HOLD − Σ pending GRN (read after
   * the position locks). `binId` limits the source bins. Returns the quantity moved.
   */
  async releaseInTx(
    tx: Tx,
    caller: Caller | null,
    warehouseId: string,
    batchId: string,
    want: number | null,
    refNo: string | null,
    enforce: ApplyContext['enforce'],
    o: { binId?: string | null; reason?: string | null; strict?: boolean } = {},
  ): Promise<{ qty: number; movements: number }> {
    const all = await this.deps.stockRepository.lockBatchPositions(tx, warehouseId, batchId);
    const pending = await this.repo.pendingGrn(tx, warehouseId, batchId);
    const total = all.reduce((s, p) => s + p.qcHold, 0);
    const src = all.filter((p) => p.qcHold > 0 && (o.binId === undefined || p.binId === o.binId));
    const inBins = src.reduce((s, p) => s + p.qcHold, 0);
    const releasable = Math.max(0, Math.min(inBins, total - pending));
    const qty = want ?? releasable;
    if (qty > releasable) {
      if (o.strict === false) return { qty: 0, movements: 0 };
      if (qty <= inBins && pending > 0)
        throw conflict('GRN_PENDING', `${pending} units of this batch wait for their GRN`, {
          pendingGrnQty: pending,
          releasable,
        });
      throw conflict('INSUFFICIENT_STOCK', `Only ${releasable} units can be released here`, {
        available: releasable,
      });
    }
    if (qty <= 0) return { qty: 0, movements: 0 };
    let left = qty;
    const moves: StockMove[] = [];
    for (const p of src) {
      const n = Math.min(left, p.qcHold);
      if (n <= 0) continue;
      moves.push({
        type: 'QC_RELEASE',
        from: 'QC_HOLD',
        to: 'AVAILABLE',
        qty: n,
        source: { id: p.id },
      });
      left -= n;
      if (left === 0) break;
    }
    const res = await this.deps.stockEngine.apply(tx, moves, {
      ...ctx(caller, 'QC_RELEASE', refNo ?? '', batchId, o.reason ?? null, enforce),
      refType: 'QUALITY',
      refNo,
    });
    return { qty, movements: res.movements };
  }

  /**
   * D-74 decision 8: what stops a handheld (`quality.release_local`) release of this batch here.
   * Empty = allowed. Any blocker → the GLOBAL `quality.hold_release` is needed.
   */
  async localReleaseBlockers(
    warehouseId: string,
    b: {
      id: string;
      qualityBlocked: boolean;
      qualityState: string | null;
      certificateStatus: string;
    },
  ): Promise<string[]> {
    const blockers: string[] = [];
    if ((await this.repo.postedAccepted(warehouseId, b.id)) === 0) blockers.push('GRN_NOT_POSTED');
    if (b.qualityBlocked) blockers.push('QUALITY_BLOCKED');
    if (b.qualityState !== 'RELEASED' && b.certificateStatus !== 'VALID')
      blockers.push('NEEDS_GLOBAL_RELEASE');
    return blockers;
  }

  /** Releasable QC_HOLD of a batch here; tx null = unlocked read (release-check screen). */
  async releasable(tx: Tx | null, warehouseId: string, batchId: string, binId?: string | null) {
    const all =
      tx === null
        ? await this.deps.stockRepository.positionsAt(warehouseId, batchId)
        : await this.deps.stockRepository.lockBatchPositions(tx, warehouseId, batchId);
    const pending = await this.repo.pendingGrn(tx, warehouseId, batchId);
    const total = all.reduce((s, p) => s + p.qcHold, 0);
    const inBins = all
      .filter((p) => binId === undefined || p.binId === binId)
      .reduce((s, p) => s + p.qcHold, 0);
    return {
      qcHold: inBins,
      pendingGrn: pending,
      releasable: Math.max(0, Math.min(inBins, total - pending)),
    };
  }

  // ── reads for the receiving / labels screens ──

  receivingsOfBatch(warehouseId: string, batchId: string) {
    return this.repo.receivingsOfBatch(warehouseId, batchId);
  }

  async latestCnOfBatches(warehouseId: string, batchIds: readonly string[]) {
    const rows = await this.repo.latestCnOfBatches(warehouseId, batchIds);
    return new Map(rows.map((r) => [r.batchId, r]));
  }

  receiptByGrnNo(grnNo: string) {
    return this.repo.idByGrnNo(grnNo.trim().toUpperCase());
  }

  cnHeads(receiptIds: readonly string[], tx?: Tx) {
    return this.repo.headsOf(receiptIds, tx);
  }

  cnLines(receiptIds: readonly string[], tx?: Tx) {
    return this.repo.linesOf(receiptIds, tx);
  }

  // ── helpers ──

  private async mustOpenCn(tx: Tx, receiptId: string) {
    const cn = await this.repo.lockCn(tx, receiptId);
    if (cn === null) throw new NotFoundError('Receipt');
    if (cn.head.voidedAt !== null) throw conflict('CN_VOIDED', `${cn.head.cnNo} is void`);
    if (cn.head.grnNo !== null)
      throw conflict('GRN_ALREADY_POSTED', `${cn.head.cnNo} is posted (${cn.head.grnNo})`, {
        grnNo: cn.head.grnNo,
      });
    return cn;
  }

  private line(lines: readonly CnLineRow[], lineNo: number): CnLineRow {
    const l = lines.find((x) => x.lineNo === lineNo);
    if (l === undefined) throw new NotFoundError(`Receipt line ${lineNo}`);
    return l;
  }

  /** Moves `qty` of a CN line's batch from `from` (unbinned first) with one engine call. */
  private async take(
    tx: Tx,
    caller: Caller,
    warehouseId: string,
    l: CnLineRow,
    qty: number,
    from: 'QC_HOLD' | 'QUARANTINED',
    to: StockStatus,
    m: {
      type: StockMove['type'];
      kind: string;
      refNo: string;
      refId: string;
      reason: string;
      enforce: ApplyContext['enforce'];
    },
    unbinnedOnly = false,
  ): Promise<void> {
    const col = from === 'QC_HOLD' ? 'qcHold' : 'quarantined';
    const positions = (
      await this.deps.stockRepository.lockBatchPositions(tx, warehouseId, l.batchId)
    )
      .filter((p) => sameOwner(p, l) && p[col] > 0 && (!unbinnedOnly || p.binId === null))
      .sort((a, b) => Number(a.binId !== null) - Number(b.binId !== null));
    let left = qty;
    const moves: StockMove[] = [];
    for (const p of positions) {
      const n = Math.min(left, p[col]);
      if (n <= 0) continue;
      moves.push({ type: m.type, from, to, qty: n, source: { id: p.id } });
      left -= n;
      if (left === 0) break;
    }
    if (left > 0)
      throw conflict(
        'STOCK_ALREADY_MOVED',
        `Only ${qty - left} of ${qty} units are still ${from}`,
        {
          lineNo: l.lineNo,
        },
      );
    await this.deps.stockEngine.apply(
      tx,
      moves,
      ctx(caller, m.kind, m.refNo, m.refId, m.reason, m.enforce),
    );
  }

  private actor(c: Caller) {
    return { userId: c.userId, ip: c.ip, requestId: c.requestId };
  }
}
