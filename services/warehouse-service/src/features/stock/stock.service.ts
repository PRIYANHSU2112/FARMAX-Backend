import { isSuperAdmin } from '@farmx/common/auth';
import type { StatsRange } from '@farmx/common/stats';
import { type ApprovalSla, approvalSlaOf } from '@farmx/common/metrics';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';
import { emitWarehouseEvent } from '../../adapters/events.js';
import { bumpGateVersion } from '../../adapters/gate-version.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import type { ApprovalSubject } from '../approvals/index.js';
import type { Actor } from '../audit/index.js';
import type { ApplyContext, StockMove } from './stock.engine.js';
import { projectionRow } from './stock.events.js';
import type { PositionRow } from './stock.repository.js';
import {
  COLUMN,
  FLOW_ONLY,
  OWNER_LABEL,
  type OwnerType,
  type StockStatus,
  type DocKind,
  docNo,
  fefoCompare,
  isColumn,
  isVendorOwned,
  docPeriod,
  qrPrefix,
} from './stock.rules.js';
import type {
  AdjustmentInput,
  AdjustmentLine,
  AdjustmentPlan,
  MoveInput,
  OwnerFixInput,
  ProposalDecision,
  ProposalInput,
  QualityInput,
  QualityReviewInput,
  ReceiptInput,
  RelabelInput,
  StatusChangeInput,
  ThresholdInput,
} from './stock.types.js';

const actorOf = (c: Caller): Actor => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const day = (s: string | null | undefined): Date | null =>
  s === undefined || s === null ? null : new Date(`${s}T00:00:00.000Z`);
const ymd = (d: Date | null): string | null => (d === null ? null : d.toISOString().slice(0, 10));

const ctxOf = (
  c: Caller | null,
  kind: string,
  ref: { refType: string; refId: string | null; refNo: string | null; reason?: string | null },
  enforce: ApplyContext['enforce'],
): ApplyContext => ({
  commandId: uuidv7(),
  kind,
  refType: ref.refType,
  refId: ref.refId,
  refNo: ref.refNo,
  reason: ref.reason ?? null,
  actorUserId: c?.userId ?? null,
  requestId: c?.requestId ?? null,
  enforce,
});

/**
 * Stock commands (D-57a): interim inbound (receipt / CN, unit QR, COA, quality release / hold),
 * lifecycle status changes, bin moves, adjustments (maker-checker), owner fix, opening relabel,
 * thresholds (WMS-owned) and the lifecycle proposals. Every command = one transaction through
 * the stock engine + one audit row.
 */
export class StockService {
  private readonly repo: Cradle['stockRepository'];
  private readonly engine: Cradle['stockEngine'];
  private readonly settings: Cradle['stockSettings'];
  private readonly runInTransaction: Cradle['runInTransaction'];
  private readonly auditService: Cradle['auditService'];
  private readonly mediaClient: Cradle['mediaClient'];
  private readonly productClient: Cradle['productClient'];
  private readonly lazy: Pick<
    Cradle,
    | 'warehousesService'
    | 'storageService'
    | 'restockService'
    | 'stockQuality'
    | 'gateEntries'
    | 'redis'
    | 'stockInbound'
    | 'floorCompat'
    | 'receivingService'
    | 'fulfilmentExceptions'
    | 'approvalsService'
    | 'countsService'
    | 'quarantineRepository'
    | 'authClient'
  >;

  constructor(
    deps: Pick<
      Cradle,
      | 'stockRepository'
      | 'stockEngine'
      | 'stockSettings'
      | 'runInTransaction'
      | 'auditService'
      | 'mediaClient'
      | 'productClient'
      | 'warehousesService'
      | 'storageService'
      | 'restockService'
      | 'stockQuality'
      | 'gateEntries'
      | 'redis'
      | 'stockInbound'
      | 'floorCompat'
      | 'receivingService'
      | 'fulfilmentExceptions'
      | 'approvalsService'
      | 'countsService'
      | 'quarantineRepository'
      | 'authClient'
    >,
  ) {
    this.repo = deps.stockRepository;
    this.engine = deps.stockEngine;
    this.settings = deps.stockSettings;
    this.runInTransaction = deps.runInTransaction;
    this.auditService = deps.auditService;
    this.mediaClient = deps.mediaClient;
    this.productClient = deps.productClient;
    this.lazy = deps;
  }

  // ── Receive stock (CN) ──

  async receive(caller: Caller, input: ReceiptInput, idempotencyKey: string) {
    await this.lazy.warehousesService.requireVisible(
      caller,
      input.warehouseId,
      'inventory.receive',
    );
    const existing = await this.repo.receiptByKey(idempotencyKey);
    if (existing !== null) return this.receiptView(existing.id);
    const variants = new Map(
      (await this.ensureVariants(input.lines.map((l) => l.variantId))).map((v) => [v.variantId, v]),
    );
    const issues = input.lines.flatMap((l, i) =>
      variants.get(l.variantId)?.isActive === true
        ? []
        : [{ path: `body.lines.${i}.variantId`, message: 'unknown or inactive SKU' }],
    );
    if (issues.length > 0) throw new ValidationError(issues);
    await this.assertBins(
      input.warehouseId,
      input.lines.map((l) => l.binId ?? null),
    );
    const s = await this.settings.all(input.warehouseId);
    const isReturn = input.sourceType === 'RETURN';
    const initial: StockStatus = isReturn
      ? 'RETURNED'
      : s['stock.qcOnReceipt']
        ? 'QC_HOLD'
        : 'AVAILABLE';
    const kind: DocKind = isReturn ? 'RT' : 'CN';
    const supply = await this.repo.vendorSupply(input.lines.map((l) => l.variantId));
    // D-60: SKUs with an active quality spec land in QC_HOLD (released only by quality-service).
    const policies = isReturn
      ? new Map<string, { holdOnReceipt: boolean; isActive: boolean }>()
      : await this.lazy.stockQuality.policies(input.lines.map((l) => l.variantId));
    const serializedCats = new Set(s['stock.serializedCategoryIds']);

    const { id, gateWarning } = await this.runInTransaction(async (tx) => {
      let gateWarning: { code: string; reason: string } | null = null;
      const cnNo = await this.nextDocNo(tx, kind);
      const receiptId = uuidv7();
      const moves: StockMove[] = [];
      const lines = [];
      for (const [i, l] of input.lines.entries()) {
        const vendorId = l.vendorId ?? input.vendorId ?? null;
        const sup = supply.find((x) => x.variantId === l.variantId && x.vendorId === vendorId);
        const ownerType: OwnerType = l.ownerType ?? sup?.ownershipModel ?? 'FARMX';
        const v = variants.get(l.variantId);
        if (v === undefined) throw new Error('validated SKU vanished');
        const serialize =
          sup?.requiresUnitQr === true || v.categoryPath.some((c) => serializedCats.has(c));
        const batch = await this.upsertBatch(tx, l, vendorId, serialize, i);
        const policy = policies.get(l.variantId);
        const lineStatus: StockStatus = isReturn
          ? initial
          : batch.qualityBlocked
            ? 'QUARANTINED'
            : policy?.isActive === true && policy.holdOnReceipt
              ? 'QC_HOLD'
              : initial;
        moves.push({
          type: isReturn ? 'RETURN' : 'RECEIPT',
          from: isReturn ? 'DELIVERED' : 'RECEIVED',
          to: lineStatus,
          qty: l.qty,
          target: {
            warehouseId: input.warehouseId,
            variantId: l.variantId,
            batchId: batch.id,
            binId: l.binId ?? null,
            ownerType,
            vendorId: ownerType === 'FARMX' ? null : vendorId,
          },
        });
        lines.push({
          lineNo: i + 1,
          variantId: l.variantId,
          batchId: batch.id,
          binId: l.binId ?? null,
          qty: l.qty,
          ownerType,
          vendorId,
          initialStatus: lineStatus,
        });
      }
      await this.repo.createReceipt(tx, {
        id: receiptId,
        cnNo,
        warehouseId: input.warehouseId,
        sourceType: isReturn ? 'RETURN' : 'VENDOR',
        vendorId: input.vendorId ?? null,
        restockRequestId: input.restockRequestId ?? null,
        notes: input.notes ?? null,
        idempotencyKey,
        receivedBy: caller.userId,
        lines,
      });
      await this.engine.apply(
        tx,
        moves,
        ctxOf(
          caller,
          isReturn ? 'RETURN' : 'RECEIPT',
          { refType: 'RECEIPT', refId: receiptId, refNo: cnNo },
          'system',
        ),
      );
      if (!isReturn && input.restockRequestId !== undefined && input.restockRequestId !== null)
        await this.lazy.restockService.applyProcurementReceipt(
          tx,
          input.restockRequestId,
          input.warehouseId,
          lines.map((l) => ({ variantId: l.variantId, qty: l.qty })),
        );
      await this.lazy.stockQuality.publishReceipt(tx, receiptId, caller.requestId);
      // D-62: the receipt always posts; the gate link is best effort (warning when skipped).
      if (input.gateEntryId !== undefined && input.gateEntryId !== null) {
        const link = await this.lazy.gateEntries.linkReceiptInTx(tx, caller, {
          gateEntryId: input.gateEntryId,
          receiptId,
          cnNo,
          warehouseId: input.warehouseId,
          vendorId: input.vendorId ?? null,
          finalForGate: input.finalForGate === true,
        });
        gateWarning = link.warning;
      }
      await this.auditService.record(tx, actorOf(caller), {
        action: isReturn ? 'stock.return_received' : 'stock.received',
        targetType: 'stock_receipt',
        targetId: receiptId,
        after: { cnNo, warehouseId: input.warehouseId, lines: lines.length },
      });
      return { id: receiptId, gateWarning };
    });
    if (input.gateEntryId !== undefined && input.gateEntryId !== null)
      await bumpGateVersion(this.lazy.redis, input.warehouseId);
    const view = await this.receiptView(id);
    return gateWarning === null ? view : { ...view, warnings: [gateWarning] };
  }

  async receiptView(id: string) {
    const r = await this.repo.receipt(id);
    if (r === null) throw new NotFoundError('Receipt');
    const [batches, variants] = await Promise.all([
      this.repo.batches(r.lines.map((l) => l.batchId)),
      this.repo.variants(r.lines.map((l) => l.variantId)),
    ]);
    const b = new Map(batches.map((x) => [x.id, x]));
    const v = new Map(variants.map((x) => [x.variantId, x]));
    return {
      id: r.id,
      cnNo: r.cnNo,
      warehouseId: r.warehouseId,
      sourceType: r.sourceType,
      vendorId: r.vendorId,
      restockRequestId: r.restockRequestId,
      notes: r.notes,
      receivedAt: r.receivedAt,
      receivedBy: r.receivedBy,
      lines: r.lines.map((l) => ({
        lineNo: l.lineNo,
        variantId: l.variantId,
        sku: v.get(l.variantId)?.sku ?? null,
        productName: v.get(l.variantId)?.name ?? null,
        batchId: l.batchId,
        batchNo: b.get(l.batchId)?.batchNo ?? null,
        expiryDate: ymd(b.get(l.batchId)?.expiryDate ?? null),
        binId: l.binId,
        qty: l.qty,
        ownerType: l.ownerType,
        ownership: OWNER_LABEL[l.ownerType],
        status: l.initialStatus,
      })),
    };
  }

  async receipts(caller: Caller, q: { warehouseId?: string; cursor?: string; limit: number }) {
    const scope = caller.access.scope('inventory.view');
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const rows = await this.repo.receipts(scope, q);
    const items = rows.slice(0, q.limit);
    return {
      items,
      nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  // ── Unit QR ──

  /**
   * D-78 (D13): a batch master row made by hand before its stock arrives. The same batch again
   * returns the existing row (`created: false`); a different expiry → 409 BATCH_MISMATCH.
   */
  async createBatch(
    caller: Caller,
    input: {
      variantId: string;
      batchNo: string;
      mfgDate?: string | null;
      expiryDate?: string | null;
      vendorId?: string | null;
    },
  ) {
    if ((await this.ensureVariants([input.variantId])).length === 0)
      throw new ValidationError([{ path: 'body.variantId', message: 'product not found' }]);
    const vendorId = input.vendorId ?? null;
    if (vendorId !== null && !(await this.vendorNames([vendorId])).has(vendorId))
      throw new ValidationError([{ path: 'body.vendorId', message: 'vendor not found' }]);
    return this.runInTransaction(async (tx) => {
      const before = await this.repo.batchByNo(
        input.variantId,
        input.batchNo.trim().toUpperCase(),
        tx,
      );
      const b = await this.upsertBatch(tx, input, vendorId, false, 0);
      if (before === null)
        await this.auditService.record(tx, actorOf(caller), {
          action: 'stock.batch_created',
          targetType: 'stock_batch',
          targetId: b.id,
          after: { variantId: b.variantId, batchNo: b.batchNo, manual: true },
        });
      return {
        id: b.id,
        variantId: b.variantId,
        batchNo: b.batchNo,
        mfgDate: ymd(b.mfgDate),
        expiryDate: ymd(b.expiryDate),
        vendorId: b.vendorId,
        created: before === null,
      };
    });
  }

  async generateUnits(caller: Caller, batchId: string, warehouseId: string) {
    await this.lazy.warehousesService.requireVisible(caller, warehouseId, 'inventory.receive');
    const batch = await this.mustBatch(batchId);
    if ((await this.repo.countUnits(batchId, warehouseId)) > 0)
      throw new ConflictError('Unit QR labels already exist for this batch here', {
        details: { reason: 'QR_ALREADY_GENERATED' },
      });
    const [variant] = await this.repo.variants([batch.variantId]);
    return this.runInTransaction(async (tx) => {
      const positions = await this.repo.lockBatchPositions(tx, warehouseId, batchId);
      let seq = await this.repo.maxUnitSeq(tx, batchId);
      let total = 0;
      const prefix = qrPrefix(
        batch.batchNo,
        variant?.sku ?? 'SKU',
        await this.repo.batchNoShared(tx, batch.batchNo, batch.variantId),
      );
      for (const p of positions)
        for (const [status, col] of Object.entries(COLUMN) as [StockStatus, keyof PositionRow][]) {
          const qty = p[col] as number;
          if (qty <= 0) continue;
          await this.repo.generateUnits(tx, {
            prefix,
            from: seq + 1,
            qty,
            batchId,
            variantId: batch.variantId,
            warehouseId,
            binId: p.binId,
            ownerType: p.ownerType,
            status,
          });
          seq += qty;
          total += qty;
        }
      if (!batch.serialized) await this.repo.updateBatch(tx, batchId, { serialized: true });
      await this.auditService.record(tx, actorOf(caller), {
        action: 'stock.units_generated',
        targetType: 'stock_batch',
        targetId: batchId,
        after: { warehouseId, units: total },
      });
      return { batchId, warehouseId, generated: total, serialized: true };
    });
  }

  // ── Quality release / hold ──

  async release(caller: Caller, input: QualityInput) {
    const from = input.from ?? 'QC_HOLD';
    await this.lazy.warehousesService.requireVisible(caller, input.warehouseId, 'warehouse.view');
    // D-60: QC_HOLD of a SKU with a quality spec is released only by a W16.07 decision.
    if (from !== 'QC_HOLD') {
      // D-77 decision 8: one quarantine release path, Super Admin only, never past a quality block.
      if (from === 'QUARANTINED') {
        if (!caller.access.isGlobal('inventory.quarantine_release'))
          throw new ForbiddenError(
            'Only a Super Admin releases quarantine (inventory.quarantine_release)',
          );
        if ((await this.mustBatch(input.batchId)).qualityBlocked)
          throw new ConflictError(
            'Quality has blocked this batch; release it in Quality release first',
            {
              details: { reason: 'BATCH_BLOCKED' },
            },
          );
      }
      return this.qualityMove(caller, input, from, 'AVAILABLE', 'QC_RELEASE', 'quality.released');
    }
    const batch = await this.mustBatch(input.batchId);
    if (await this.lazy.stockQuality.isHeld(batch.variantId))
      throw new ConflictError('Release this batch from Quality release (W16.07)', {
        details: { reason: 'RELEASE_VIA_QUALITY', batchId: input.batchId },
      });
    // D-74 decision 8: GLOBAL quality.hold_release, or the W-scoped handheld key under conditions.
    const global = caller.access.can('quality.hold_release', input.warehouseId);
    if (!global) {
      if (!caller.access.can('quality.release_local', input.warehouseId))
        throw new ForbiddenError();
      const blockers = await this.lazy.stockInbound.localReleaseBlockers(input.warehouseId, batch);
      if (blockers.length > 0)
        throw new ForbiddenError('This batch needs a release by a quality admin', {
          details: { reason: 'NEEDS_GLOBAL_RELEASE', blockers },
        });
    }
    return this.runInTransaction(async (tx) => {
      // D-74 §9: releasable = QC_HOLD − Σ pending GRN of the batch here (409 GRN_PENDING).
      const res = await this.lazy.stockInbound.releaseInTx(
        tx,
        caller,
        input.warehouseId,
        input.batchId,
        input.qty ?? null,
        null,
        global ? { access: caller.access } : 'system',
        {
          ...(input.binId === undefined ? {} : { binId: input.binId }),
          reason: input.reason ?? null,
        },
      );
      if (res.qty === 0)
        throw new ConflictError('Nothing on QC hold can be released here', {
          details: { reason: 'INSUFFICIENT_STOCK', available: 0 },
        });
      await this.auditService.record(tx, actorOf(caller), {
        action: 'quality.released',
        targetType: 'stock_batch',
        targetId: input.batchId,
        after: {
          warehouseId: input.warehouseId,
          from,
          to: 'AVAILABLE',
          qty: res.qty,
          local: !global,
        },
        reason: input.reason ?? null,
      });
      return {
        batchId: input.batchId,
        warehouseId: input.warehouseId,
        from,
        to: 'AVAILABLE',
        qty: res.qty,
        movements: res.movements,
      };
    });
  }

  /** D-74 02.86/02.18: what a release of this batch (× bin) would do, and why it cannot. No locks. */
  async releaseCheck(caller: Caller, q: { warehouseId: string; batchId: string; binId?: string }) {
    await this.lazy.warehousesService.requireVisible(caller, q.warehouseId, 'inventory.view');
    const batch = await this.mustBatch(q.batchId);
    const global = caller.access.can('quality.hold_release', q.warehouseId);
    const [r, inspection, viaQuality, local] = await Promise.all([
      this.lazy.stockInbound.releasable(null, q.warehouseId, q.batchId, q.binId),
      this.lazy.receivingService.inspectionOfBatch(q.warehouseId, q.batchId),
      this.lazy.stockQuality.isHeld(batch.variantId),
      global
        ? Promise.resolve([])
        : this.lazy.stockInbound.localReleaseBlockers(q.warehouseId, batch),
    ]);
    const blockers: string[] = [];
    if (viaQuality) blockers.push('RELEASE_VIA_QUALITY');
    if (r.releasable < r.qcHold && r.pendingGrn > 0) blockers.push('GRN_PENDING');
    if (r.releasable === 0) blockers.push('NOTHING_TO_RELEASE');
    if (!global && !caller.access.can('quality.release_local', q.warehouseId))
      blockers.push('NO_RELEASE_PERMISSION');
    else blockers.push(...local);
    return {
      batch: {
        id: batch.id,
        batchNo: batch.batchNo,
        expiryDate: batch.expiryDate,
        qualityState: batch.qualityState,
        certificateStatus: batch.certificateStatus,
        qualityBlocked: batch.qualityBlocked,
      },
      // tempC: manual/IoT capture is Future (W10).
      inspection: inspection === null ? null : { ...inspection, tempC: null },
      coa: { status: batch.certificateStatus },
      decision: batch.qualityState,
      binId: q.binId ?? null,
      qcHold: r.qcHold,
      pendingGrnQty: r.pendingGrn,
      releasableQty: r.releasable,
      canRelease: blockers.length === 0,
      needsGlobalRelease: !global && local.length > 0,
      blockers: [...new Set(blockers)],
    };
  }

  /** D-74 02.86 "keep on hold": no stock moves; audit + optional QUALITY exception. */
  async review(caller: Caller, input: QualityReviewInput) {
    await this.lazy.warehousesService.requireVisible(caller, input.warehouseId, 'warehouse.view');
    const batch = await this.mustBatch(input.batchId);
    return this.runInTransaction(async (tx) => {
      const ex =
        input.raiseException === true
          ? await this.lazy.fulfilmentExceptions.raise(tx, {
              type: 'QUALITY',
              severity: 'MEDIUM',
              warehouseId: input.warehouseId,
              variantId: batch.variantId,
              batchId: batch.id,
              binId: input.binId ?? null,
              title: `Batch ${batch.batchNo}: kept on quality hold (${input.reasonCode})`,
              diagnostic: { reasonCode: input.reasonCode, note: input.note },
              dedupeKey: `quality:${batch.id}:${input.binId ?? '-'}`,
              reportedBy: caller.userId,
            })
          : null;
      await this.auditService.record(tx, actorOf(caller), {
        action: 'quality.reviewed',
        targetType: 'stock_batch',
        targetId: batch.id,
        after: {
          warehouseId: input.warehouseId,
          binId: input.binId ?? null,
          reasonCode: input.reasonCode,
          exceptionId: ex?.id ?? null,
        },
        reason: input.note,
      });
      return {
        batchId: batch.id,
        warehouseId: input.warehouseId,
        binId: input.binId ?? null,
        decision: 'KEEP_ON_HOLD' as const,
        reasonCode: input.reasonCode,
        exception: ex === null ? null : { id: ex.id, exNo: ex.exNo },
      };
    });
  }

  async hold(caller: Caller, input: QualityInput) {
    const from = input.from === 'QC_HOLD' ? 'QC_HOLD' : 'AVAILABLE';
    const to = from === 'QC_HOLD' ? 'QUARANTINED' : (input.to ?? 'QC_HOLD');
    if (input.reason === undefined)
      throw new ValidationError([{ path: 'body.reason', message: 'say why the stock is held' }]);
    await this.lazy.warehousesService.requireVisible(caller, input.warehouseId, 'warehouse.view');
    return this.qualityMove(
      caller,
      input,
      from,
      to,
      to === 'QUARANTINED' ? 'QUARANTINE' : 'QC_HOLD',
      'quality.held',
    );
  }

  private async qualityMove(
    caller: Caller,
    input: QualityInput,
    from: StockStatus,
    to: StockStatus,
    type: StockMove['type'],
    action: string,
  ) {
    await this.mustBatch(input.batchId);
    return this.runInTransaction(async (tx) => {
      const positions = await this.repo.lockBatchPositions(
        tx,
        input.warehouseId,
        input.batchId,
        input.binId,
      );
      // Checked under the position locks a W14 hold also takes, so a new hold is always seen.
      if (
        from === 'QUARANTINED' &&
        (await this.lazy.quarantineRepository.openHoldCount(input.warehouseId, input.batchId, tx)) >
          0
      )
        throw new ConflictError(
          'This batch is under a quality hold: release it from the hold (W14.08)',
          {
            details: { reason: 'RELEASE_VIA_HOLD' },
          },
        );
      const col = COLUMN[from as keyof typeof COLUMN];
      const have = positions.reduce((s, p) => s + p[col], 0);
      const want = input.qty ?? have;
      if (want <= 0 || want > have)
        throw new ConflictError(`Only ${have} units are ${from.toLowerCase()} in this batch here`, {
          details: { reason: 'INSUFFICIENT_STOCK', available: have },
        });
      // D-74 §9: QC hold whose CN has no GRN yet is rejected at inspection, so accounting stays right.
      if (from === 'QC_HOLD') {
        const r = await this.lazy.stockInbound.releasable(
          tx,
          input.warehouseId,
          input.batchId,
          input.binId,
        );
        if (want > r.releasable)
          throw new ConflictError(
            'Part of this QC hold still waits for its GRN; hold it at inspection',
            {
              details: {
                reason: 'GRN_PENDING',
                postedQcHold: r.releasable,
                pendingGrnQty: r.pendingGrn,
              },
            },
          );
      }
      let left = want;
      const moves: StockMove[] = [];
      for (const p of positions) {
        const n = Math.min(left, p[col]);
        if (n <= 0) continue;
        moves.push({ type, from, to, qty: n, source: { id: p.id } });
        left -= n;
        if (left === 0) break;
      }
      const res = await this.engine.apply(
        tx,
        moves,
        ctxOf(
          caller,
          type,
          { refType: 'QUALITY', refId: input.batchId, refNo: null, reason: input.reason ?? null },
          {
            access: caller.access,
          },
        ),
      );
      await this.auditService.record(tx, actorOf(caller), {
        action,
        targetType: 'stock_batch',
        targetId: input.batchId,
        after: { warehouseId: input.warehouseId, from, to, qty: want },
        reason: input.reason ?? null,
      });
      return {
        batchId: input.batchId,
        warehouseId: input.warehouseId,
        from,
        to,
        qty: want,
        movements: res.movements,
      };
    });
  }

  // ── Generic lifecycle move (damage, quarantine release, restock returned, write-off …) ──

  async statusChange(caller: Caller, input: StatusChangeInput) {
    if (FLOW_ONLY.has(input.from) || FLOW_ONLY.has(input.to))
      throw new ConflictError(
        'Reserved / picked / packed / in-transit stock moves only through its flow',
        {
          details: { reason: 'TRANSITION_NOT_ALLOWED' },
        },
      );
    if (!isColumn(input.from))
      throw new ValidationError([
        { path: 'body.from', message: 'must be a status stock can sit in' },
      ]);
    const p = await this.mustPosition(caller, input.positionId, 'warehouse.view');
    // D-84: these two settle somebody's money, so they go through their own flow only.
    if (input.from === 'RETURNED')
      throw new ConflictError('Decide returned units on their return (Returns, disposition)', {
        details: { reason: 'USE_RETURN' },
      });
    if (input.to === 'WRITTEN_OFF' && isVendorOwned(p.ownerType))
      throw new ConflictError(
        'Vendor-owned stock is written off with a write-off, so that the right party pays',
        { details: { reason: 'USE_WRITE_OFF' } },
      );
    return this.runInTransaction(async (tx) => {
      const type: StockMove['type'] =
        input.to === 'DAMAGED'
          ? 'DAMAGE'
          : input.to === 'QUARANTINED'
            ? 'QUARANTINE'
            : input.to === 'WRITTEN_OFF'
              ? 'WRITE_OFF'
              : 'STATUS_CHANGE';
      const res = await this.engine.apply(
        tx,
        [{ type, from: input.from, to: input.to, qty: input.qty, source: { id: p.id } }],
        ctxOf(
          caller,
          type,
          { refType: 'STATUS', refId: p.id, refNo: null, reason: input.reason },
          {
            access: caller.access,
          },
        ),
      );
      await this.auditService.record(tx, actorOf(caller), {
        action: 'stock.status_changed',
        targetType: 'stock_position',
        targetId: p.id,
        after: { from: input.from, to: input.to, qty: input.qty },
        reason: input.reason,
      });
      return {
        positionId: p.id,
        from: input.from,
        to: input.to,
        qty: input.qty,
        movements: res.movements,
      };
    });
  }

  // ── Bin move (put-away / restock to shelf) ──

  async moveBin(caller: Caller, input: MoveInput) {
    const p = await this.mustPosition(caller, input.positionId, 'inventory.receive');
    await this.assertBins(p.warehouseId, [input.toBinId]);
    if (p.binId === input.toBinId)
      throw new ValidationError([{ path: 'body.toBinId', message: 'is the current bin' }]);
    const status = input.status ?? 'AVAILABLE';
    if (!isColumn(status) || FLOW_ONLY.has(status))
      throw new ValidationError([{ path: 'body.status', message: 'cannot move this status' }]);
    return this.runInTransaction(async (tx) => {
      // D-74: the destination bin is locked and checked by the shared validator (storage rules ENFORCED).
      await this.lazy.storageService.lockBins(tx, [input.toBinId], 'UPDATE');
      await this.lazy.floorCompat.require(
        {
          warehouseId: p.warehouseId,
          variantId: p.variantId,
          batchId: p.batchId,
          qty: input.qty,
          intent:
            status === 'QUARANTINED' || status === 'DAMAGED' || status === 'EXPIRED'
              ? 'QUARANTINE'
              : 'STORE',
          binId: input.toBinId,
        },
        tx,
      );
      const review = p.reviewFields.filter((f) => f !== 'bin');
      const res = await this.engine.apply(
        tx,
        [
          {
            type: 'BIN_MOVE',
            from: status,
            to: status,
            qty: input.qty,
            source: { id: p.id },
            target: {
              warehouseId: p.warehouseId,
              variantId: p.variantId,
              batchId: p.batchId,
              binId: input.toBinId,
              ownerType: p.ownerType,
              vendorId: p.vendorId,
              reviewFields: review,
            },
          },
        ],
        ctxOf(
          caller,
          'BIN_MOVE',
          { refType: 'MOVE', refId: p.id, refNo: null, reason: input.reason ?? null },
          'none',
        ),
      );
      await this.auditService.record(tx, actorOf(caller), {
        action: 'stock.bin_moved',
        targetType: 'stock_position',
        targetId: p.id,
        after: { toBinId: input.toBinId, qty: input.qty, status },
      });
      return { positionId: p.id, toBinId: input.toBinId, qty: input.qty, movements: res.movements };
    });
  }

  // ── Adjustments (D-74 §12: always maker-checker; the approval matrix picks the admin tier) ──

  async adjust(caller: Caller, input: AdjustmentInput, idempotencyKey: string) {
    await this.lazy.warehousesService.requireVisible(
      caller,
      input.warehouseId,
      caller.access.can('inventory.adjust', input.warehouseId)
        ? 'inventory.adjust'
        : 'inventory.adjust_request',
    );
    const prior = await this.repo.adjustmentByKey(idempotencyKey);
    if (prior !== null) return this.adjustmentView(prior.id);
    const countId = input.cycleCountId ?? null;
    const plan =
      countId === null
        ? await this.manualAdjustment(input)
        : await this.lazy.countsService.adjustmentPlan(caller, countId, input.countLineIds ?? null);
    if (plan.warehouseId !== input.warehouseId)
      throw new ValidationError([
        { path: 'body.cycleCountId', message: 'the count is at another warehouse' },
      ]);
    const value = await this.adjustmentValue(plan.lines);
    // D-78 C27: the quantity each line had when it was asked for (shown as before → after).
    const now = new Map(
      (
        await this.repo.positionsByIds(
          plan.lines.flatMap((l) => (l.positionId === null ? [] : [l.positionId])),
        )
      ).map((p) => [p.id, p]),
    );
    const beforeOf = (l: AdjustmentLine) => {
      const p = l.positionId === null ? undefined : now.get(l.positionId);
      return p === undefined ? 0 : p[COLUMN[l.status as keyof typeof COLUMN]];
    };
    const tier = await this.lazy.approvalsService.evaluate('STOCK_ADJUSTMENT', {
      units: plan.units,
      pct: plan.pct,
      value,
    });
    const id = await this.runInTransaction(async (tx) => {
      const adjNo = await this.nextDocNo(tx, 'ADJ');
      const adj = await this.repo.createAdjustment(tx, {
        adjNo,
        warehouseId: input.warehouseId,
        lines: plan.lines.map((l) => ({ ...l, before: beforeOf(l) })),
        totalUnits: plan.units,
        reasonCode: input.reasonCode,
        reasonCategory: input.reasonCategory ?? null,
        mediaIds: input.mediaIds ?? [],
        note: input.note ?? null,
        status: 'PENDING_APPROVAL',
        idempotencyKey,
        requestedBy: caller.userId,
        cycleCountId: countId,
        countLineIds: plan.countLineIds,
        approvalTier: tier.tier,
        requiredPermission: tier.permission,
      });
      if (countId !== null)
        await this.lazy.countsService.attachAdjustment(tx, caller, countId, adj.id);
      await this.auditService.record(tx, actorOf(caller), {
        action: 'stock.adjustment_requested',
        targetType: 'stock_adjustment',
        targetId: adj.id,
        after: {
          adjNo,
          totalUnits: plan.units,
          pct: plan.pct,
          value,
          tier,
          cycleCountId: countId,
          lines: plan.lines,
        },
        reason: input.note ?? input.reasonCode,
      });
      return adj.id;
    });
    return this.adjustmentView(id);
  }

  /** 03.30 "Approval: Super Admin": the tier a request of this size needs. */
  async approvalPreview(q: {
    subject: ApprovalSubject;
    units: number;
    pct?: number;
    value?: number;
  }) {
    const t = await this.lazy.approvalsService.evaluate(q.subject, {
      units: q.units,
      pct: q.pct ?? null,
      value: q.value ?? null,
    });
    return { subject: q.subject, tier: t.tier, approverLabel: t.label, permission: t.permission };
  }

  private async manualAdjustment(input: AdjustmentInput): Promise<AdjustmentPlan> {
    const lines = input.lines ?? [];
    const positions = new Map(
      (await this.repo.positionsByIds(lines.map((l) => l.positionId))).map((p) => [p.id, p]),
    );
    const issues = lines.flatMap((l, i) => {
      const p = positions.get(l.positionId);
      if (p?.warehouseId !== input.warehouseId)
        return [
          { path: `body.lines.${i}.positionId`, message: 'not a stock position of this warehouse' },
        ];
      if (!isColumn(l.status) || FLOW_ONLY.has(l.status))
        return [{ path: `body.lines.${i}.status`, message: 'cannot adjust this status' }];
      return [];
    });
    if (issues.length > 0) throw new ValidationError(issues);
    const units = lines.reduce((s, l) => s + Math.abs(l.delta), 0);
    const base = lines.reduce((s, l) => {
      const p = positions.get(l.positionId);
      return s + (p === undefined ? 0 : p[COLUMN[l.status as keyof typeof COLUMN]]);
    }, 0);
    return {
      warehouseId: input.warehouseId,
      units,
      pct: base > 0 ? Math.round((units / base) * 10_000) / 100 : null,
      countLineIds: [],
      lines: lines.map((l) => {
        const p = positions.get(l.positionId);
        return {
          positionId: l.positionId,
          status: l.status,
          delta: l.delta,
          variantId: p?.variantId ?? '',
          batchId: p?.batchId ?? '',
          binId: p?.binId ?? null,
          ownerType: p?.ownerType ?? 'FARMX',
          vendorId: p?.vendorId ?? null,
        };
      }),
    };
  }

  /** ₹ value of the moved units: selling price, else MRP (decision 2). */
  private async adjustmentValue(lines: readonly AdjustmentLine[]): Promise<number> {
    const prices = new Map(
      (await this.repo.variants([...new Set(lines.map((l) => l.variantId))])).map((v) => [
        v.variantId,
        Number(v.sellingPrice ?? v.mrp ?? 0),
      ]),
    );
    return (
      Math.round(
        lines.reduce((s, l) => s + Math.abs(l.delta) * (prices.get(l.variantId) ?? 0), 0) * 100,
      ) / 100
    );
  }

  async decideAdjustment(
    caller: Caller,
    id: string,
    approve: boolean,
    note: string | null,
    version: number,
  ) {
    const adj = await this.repo.adjustment(id);
    if (adj === null) throw new NotFoundError('Adjustment');
    const lines = adj.lines as unknown as AdjustmentLine[];
    // The tier is re-checked at approval: a matrix raised since the request needs the higher admin.
    const now = await this.lazy.approvalsService.evaluate('STOCK_ADJUSTMENT', {
      units: adj.totalUnits,
      pct: null,
      value: await this.adjustmentValue(lines),
    });
    const permission =
      adj.requiredPermission === null || now.tier > (adj.approvalTier ?? 0)
        ? now.permission
        : adj.requiredPermission;
    caller.access.require(permission, adj.warehouseId);
    if (adj.status !== 'PENDING_APPROVAL')
      throw new ConflictError('The adjustment is already decided', {
        details: { reason: 'ALREADY_DECIDED' },
      });
    // Level 2: a second person only from approval tier 2 up (approval matrix thresholds).
    const tier = Math.max(now.tier, adj.approvalTier ?? 1);
    if (tier >= 2 && adj.requestedBy === caller.userId && !isSuperAdmin(caller))
      throw new ForbiddenError(
        'A second person must approve an adjustment of this size (segregation of duties)',
      );
    if (adj.version !== version)
      throw new ConflictError('The adjustment changed', {
        details: { reason: 'VERSION_CONFLICT' },
      });
    await this.runInTransaction(async (tx) => {
      const ok = await this.repo.decideAdjustment(tx, id, version, {
        status: approve ? 'APPLIED' : 'REJECTED',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: note,
      });
      if (!ok)
        throw new ConflictError('The adjustment changed', {
          details: { reason: 'VERSION_CONFLICT' },
        });
      if (approve)
        await this.applyAdjustment(
          tx,
          caller,
          id,
          adj.adjNo,
          { warehouseId: adj.warehouseId, reasonCode: adj.reasonCode, lines },
          adj.cycleCountId,
        );
      if (adj.cycleCountId !== null)
        await this.lazy.countsService.adjustmentDecided(tx, caller, adj.cycleCountId, approve);
      await this.auditService.record(tx, actorOf(caller), {
        action: approve ? 'stock.adjustment_approved' : 'stock.adjustment_rejected',
        targetType: 'stock_adjustment',
        targetId: id,
        after: { permission, tier: Math.max(now.tier, adj.approvalTier ?? 0) },
        reason: note,
      });
    });
    return this.adjustmentView(id);
  }

  private async applyAdjustment(
    tx: Tx,
    caller: Caller,
    id: string,
    adjNo: string,
    input: { warehouseId: string; reasonCode: string; lines: readonly AdjustmentLine[] },
    countId: string | null,
  ) {
    if (countId !== null) {
      // D-74 §11: a count applies its delta to the position now; going below zero means stock moved → recount.
      const ids = input.lines.flatMap((l) => (l.positionId === null ? [] : [l.positionId]));
      const cur = new Map((await this.repo.lockPositions(tx, ids)).map((p) => [p.id, p]));
      const stale = input.lines.filter((l) => {
        if (l.delta >= 0 || l.positionId === null) return false;
        const p = cur.get(l.positionId);
        return (p === undefined ? 0 : p[COLUMN[l.status as keyof typeof COLUMN]]) + l.delta < 0;
      });
      if (stale.length > 0)
        throw new ConflictError('Stock moved since the count; recount these lines', {
          details: { reason: 'COUNT_STALE', positionIds: stale.map((l) => l.positionId) },
        });
    }
    const moves: StockMove[] = input.lines.map((l) =>
      l.delta > 0
        ? {
            type: 'ADJUSTMENT',
            from: 'RECEIVED',
            to: l.status,
            qty: l.delta,
            // An unexpected find has no position yet: the engine creates it from the dims.
            target:
              l.positionId === null
                ? {
                    warehouseId: input.warehouseId,
                    variantId: l.variantId,
                    batchId: l.batchId,
                    binId: l.binId,
                    ownerType: l.ownerType,
                    vendorId: l.vendorId,
                  }
                : { id: l.positionId },
          }
        : {
            type: 'ADJUSTMENT',
            from: l.status,
            to: 'WRITTEN_OFF',
            qty: -l.delta,
            source: { id: l.positionId ?? '' },
          },
    );
    await this.engine.apply(tx, moves, {
      ...ctxOf(
        caller,
        'ADJUSTMENT',
        { refType: 'ADJUSTMENT', refId: id, refNo: adjNo, reason: input.reasonCode },
        'none',
      ),
      ...(countId === null ? {} : { freezeBypassCountId: countId }),
    });
  }

  async adjustmentView(id: string) {
    const a = await this.repo.adjustment(id);
    if (a === null) throw new NotFoundError('Adjustment');
    const [view] = await this.adjustmentViews([a]);
    return view;
  }

  /** D-78 C27: `requester{id,name}` and before / after per line (null on requests made before D-78). */
  private async adjustmentViews<T extends { requestedBy: string; lines: unknown }>(
    rows: readonly T[],
  ) {
    const names = await this.lazy.authClient
      .contacts([...new Set(rows.map((r) => r.requestedBy))])
      .catch(() => new Map<string, { fullName: string }>());
    return rows.map((r) => ({
      ...r,
      requester: { id: r.requestedBy, name: names.get(r.requestedBy)?.fullName ?? null },
      lines: (r.lines as (AdjustmentLine & { before?: number })[]).map((l) => ({
        ...l,
        before: l.before ?? null,
        after: l.before === undefined ? null : l.before + l.delta,
      })),
    }));
  }

  /** D-76 #74: stock adjustments waiting for a checker (one working day). */
  adjustmentSla(caller: Caller, range: StatsRange, holidays?: string): Promise<ApprovalSla> {
    const scope = caller.access.scope('inventory.view');
    return approvalSlaOf(range, (gte, lt) => this.repo.adjustmentSlaRows(scope, gte, lt), holidays);
  }

  async adjustments(
    caller: Caller,
    q: { warehouseId?: string; status?: string; cursor?: string; limit: number },
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const rows = await this.repo.adjustments(caller.access.scope('inventory.view'), q);
    const items = rows.slice(0, q.limit);
    return {
      items: await this.adjustmentViews(items),
      nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  // ── Owner fix and opening relabel (data corrections) ──

  async fixOwner(caller: Caller, positionId: string, input: OwnerFixInput) {
    const p = await this.mustPosition(caller, positionId, 'inventory.adjust');
    if (p.ownerType === 'LOSS_BOOKED')
      throw new ConflictError('The loss of these units is in the books; their owner is final', {
        details: { reason: 'LOSS_BOOKED' },
      });
    if (input.ownerType !== 'FARMX' && (input.vendorId ?? null) === null)
      throw new ValidationError([
        { path: 'body.vendorId', message: 'vendor-owned stock needs the vendor' },
      ]);
    const vendorId = input.ownerType === 'FARMX' ? null : (input.vendorId ?? null);
    if (p.ownerType === input.ownerType && p.vendorId === vendorId)
      throw new ValidationError([{ path: 'body.ownerType', message: 'is already the owner' }]);
    return this.runInTransaction(async (tx) => {
      const [cur] = await this.repo.lockPositions(tx, [positionId]);
      if (cur === undefined) throw new NotFoundError('Stock position');
      const target = {
        warehouseId: cur.warehouseId,
        variantId: cur.variantId,
        batchId: cur.batchId,
        binId: cur.binId,
        ownerType: input.ownerType,
        vendorId,
        reviewFields: cur.reviewFields.filter((f) => f !== 'ownerType'),
      };
      const moves: StockMove[] = (Object.entries(COLUMN) as [StockStatus, keyof PositionRow][])
        .filter(([, col]) => (cur[col] as number) > 0)
        .map(([status, col]) => ({
          type: 'OWNER_FIX' as const,
          from: status,
          to: status,
          qty: cur[col] as number,
          source: { id: cur.id },
          target,
        }));
      if (moves.length === 0)
        throw new ConflictError('The position is empty', { details: { reason: 'EMPTY' } });
      await this.engine.apply(
        tx,
        moves,
        ctxOf(
          caller,
          'OWNER_FIX',
          { refType: 'OWNER', refId: cur.id, refNo: null, reason: input.reason },
          'none',
        ),
      );
      await this.auditService.record(tx, actorOf(caller), {
        action: 'stock.owner_fixed',
        targetType: 'stock_position',
        targetId: cur.id,
        before: { ownerType: cur.ownerType, vendorId: cur.vendorId },
        after: { ownerType: input.ownerType, vendorId },
        reason: input.reason,
      });
      return {
        positionId: cur.id,
        ownerType: input.ownerType,
        ownership: OWNER_LABEL[input.ownerType],
        vendorId,
      };
    });
  }

  async relabelOpening(caller: Caller, positionId: string, input: RelabelInput) {
    const p = await this.mustPosition(caller, positionId, 'inventory.receive');
    const batch = await this.mustBatch(p.batchId);
    if (!batch.isOpening)
      throw new ConflictError('Only opening-balance stock can be relabelled', {
        details: { reason: 'NOT_OPENING' },
      });
    await this.assertBins(
      p.warehouseId,
      input.splits.map((s) => s.binId ?? null),
    );
    const total = input.splits.reduce((s, x) => s + x.qty, 0);
    return this.runInTransaction(async (tx) => {
      const [cur] = await this.repo.lockPositions(tx, [positionId]);
      if (cur === undefined || cur.available < total)
        throw new ConflictError(`Only ${cur?.available ?? 0} available units can be relabelled`, {
          details: { reason: 'INSUFFICIENT_STOCK' },
        });
      const moves: StockMove[] = [];
      for (const [i, s] of input.splits.entries()) {
        const b = await this.upsertBatch(
          tx,
          { variantId: cur.variantId, ...s },
          batch.vendorId,
          batch.serialized,
          i,
        );
        moves.push({
          type: 'RELABEL',
          from: 'AVAILABLE',
          to: 'AVAILABLE',
          qty: s.qty,
          source: { id: cur.id },
          target: {
            warehouseId: cur.warehouseId,
            variantId: cur.variantId,
            batchId: b.id,
            binId: s.binId ?? cur.binId,
            ownerType: cur.ownerType,
            vendorId: cur.vendorId,
            reviewFields: cur.reviewFields.filter(
              (f) => f !== 'batch' && (s.binId ? f !== 'bin' : true),
            ),
          },
        });
      }
      await this.engine.apply(
        tx,
        moves,
        ctxOf(
          caller,
          'RELABEL',
          { refType: 'RELABEL', refId: cur.id, refNo: null, reason: input.reason },
          'none',
        ),
      );
      await this.auditService.record(tx, actorOf(caller), {
        action: 'stock.opening_relabelled',
        targetType: 'stock_position',
        targetId: cur.id,
        after: { splits: input.splits },
        reason: input.reason,
      });
      return { positionId: cur.id, relabelled: total, splits: input.splits.length };
    });
  }

  // ── Thresholds (WMS-owned, published one way to inventory) ──

  async threshold(caller: Caller, warehouseId: string, variantId: string) {
    caller.access.require('inventory.view', warehouseId);
    const t = await this.repo.threshold(warehouseId, variantId);
    return (
      t ?? { warehouseId, variantId, safetyStock: 0, reorderLevel: 0, targetStock: 0, version: 0 }
    );
  }

  async setThresholds(
    caller: Caller,
    warehouseId: string,
    rows: (ThresholdInput & { variantId: string })[],
  ) {
    await this.lazy.warehousesService.requireVisible(caller, warehouseId, 'warehouse.configure');
    const bad = rows.flatMap((r, i) =>
      r.targetStock > 0 && r.targetStock < r.reorderLevel
        ? [
            {
              path: `body.${i}.targetStock`,
              message: 'must be at least the minimum (reorder level)',
            },
          ]
        : [],
    );
    if (bad.length > 0) throw new ValidationError(bad);
    return this.runInTransaction(async (tx) => {
      const out = [];
      for (const r of rows) {
        const saved = await this.repo.upsertThreshold(tx, warehouseId, r, caller.userId);
        await emitWarehouseEvent(
          tx,
          'warehouse.thresholds_changed.v1',
          {
            warehouseId,
            variantId: r.variantId,
            safetyStock: saved.safetyStock,
            reorderLevel: saved.reorderLevel,
            targetStock: saved.targetStock,
            version: saved.version,
          },
          caller.requestId,
        );
        out.push(saved);
      }
      await this.auditService.record(tx, actorOf(caller), {
        action: 'stock.thresholds_set',
        targetType: 'stock_threshold',
        targetId: warehouseId,
        after: { rows },
      });
      return out;
    });
  }

  // ── Lifecycle (W4.11) ──

  async lifecycle() {
    const rows = await this.engine.transitions();
    return {
      journey: [
        'RECEIVED',
        'QC_HOLD',
        'AVAILABLE',
        'RESERVED',
        'PICKED',
        'PACKED',
        'DISPATCHED',
        'DELIVERED',
      ],
      sideStates: ['QUARANTINED', 'DAMAGED', 'EXPIRED', 'IN_TRANSIT', 'RETURNED', 'WRITTEN_OFF'],
      note: 'All modules use one shared stock status. Changes require the correct event and an authorised role.',
      transitions: rows.size,
    };
  }

  async transitions() {
    return [...(await this.engine.transitions()).values()].map((t) => ({
      from: t.fromStatus,
      to: t.toStatus,
      requiredEvent: t.requiredEvent,
      authorizedRole: t.roleLabel,
      permissionKey: t.permissionKey,
      systemOnly: t.systemOnly,
      isActive: t.isActive,
    }));
  }

  async propose(caller: Caller, input: ProposalInput) {
    if (!caller.access.holdsAnywhere('warehouse.configure')) throw new ForbiddenError();
    if (input.from === input.to)
      throw new ValidationError([{ path: 'body.to', message: 'must differ from "from"' }]);
    return this.runInTransaction(async (tx) => {
      const p = await this.repo.createProposal(tx, {
        fromStatus: input.from,
        toStatus: input.to,
        action: input.action ?? 'ADD',
        reasonEvent: input.reasonEvent,
        roleLabel: input.roleLabel ?? null,
        proposedBy: caller.userId,
      });
      await this.auditService.record(tx, actorOf(caller), {
        action: 'stock.lifecycle_proposed',
        targetType: 'stock_lifecycle',
        targetId: p.id,
        after: input,
      });
      return p;
    });
  }

  /** D-76 #74: status-rule proposals waiting for a second admin (one working day; global, no warehouse). */
  proposalSla(range: StatsRange, holidays?: string): Promise<ApprovalSla> {
    return approvalSlaOf(range, (gte, lt) => this.repo.proposalSlaRows(gte, lt), holidays);
  }

  async proposals(q: { status?: string; cursor?: string; limit: number }) {
    const rows = await this.repo.proposals(q);
    const items = rows.slice(0, q.limit);
    return {
      items,
      nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async decideProposal(caller: Caller, id: string, approve: boolean, d: ProposalDecision) {
    const p = await this.repo.proposal(id);
    if (p === null) throw new NotFoundError('Proposal');
    if (p.status !== 'PENDING')
      throw new ConflictError('The proposal is already decided', {
        details: { reason: 'ALREADY_DECIDED' },
      });
    if (p.proposedBy === caller.userId && !isSuperAdmin(caller))
      throw new ForbiddenError('Another person must decide a proposal (segregation of duties)');
    if (approve && p.action === 'ADD' && (d.permissionKey ?? null) === null)
      throw new ValidationError([
        { path: 'body.permissionKey', message: 'say which permission allows the move' },
      ]);
    const res = await this.runInTransaction(async (tx) => {
      const ok = await this.repo.decideProposal(
        tx,
        id,
        approve ? 'APPROVED' : 'REJECTED',
        caller.userId,
        d.note ?? null,
      );
      if (!ok)
        throw new ConflictError('The proposal changed', {
          details: { reason: 'VERSION_CONFLICT' },
        });
      if (approve)
        await this.repo.applyProposal(tx, {
          from: p.fromStatus,
          to: p.toStatus,
          add: p.action === 'ADD',
          requiredEvent: p.reasonEvent.slice(0, 120),
          roleLabel: (d.roleLabel ?? p.roleLabel ?? 'Authorized role').slice(0, 80),
          permissionKey: d.permissionKey ?? null,
        });
      await this.auditService.record(tx, actorOf(caller), {
        action: approve ? 'stock.lifecycle_approved' : 'stock.lifecycle_rejected',
        targetType: 'stock_lifecycle',
        targetId: id,
        after: { from: p.fromStatus, to: p.toStatus, action: p.action, ...d },
        reason: d.note ?? null,
      });
      return this.repo.proposal(id, tx);
    });
    this.engine.invalidate();
    return res;
  }

  // ── Settings (admin) ──

  async allSettings(scope = 'GLOBAL') {
    return this.settings.all(scope);
  }

  async setSettings(caller: Caller, values: Record<string, unknown>, scope = 'GLOBAL') {
    const forbidden = ['stock.writesMode', 'stock.cutover'].filter((k) => k in values);
    if (forbidden.length > 0)
      throw new ValidationError(
        forbidden.map((k) => ({ path: `body.${k}`, message: 'is changed only by the cutover' })),
      );
    await this.runInTransaction(async (tx) => {
      for (const [k, v] of Object.entries(values))
        await this.settings.set(tx, k as never, v, caller.userId, scope);
      await this.auditService.record(tx, actorOf(caller), {
        action: 'stock.settings_changed',
        targetType: 'stock_settings',
        targetId: scope,
        after: values,
      });
    });
    return this.settings.all(scope);
  }

  // ── helpers used by other features (restock, fulfilment) ──

  /** Next document number `<kind>-YYMM-####` (challans: `<kind>-<FY>-####`), inside the caller's tx. */
  async nextDocNo(tx: Tx, kind: DocKind): Promise<string> {
    const period = docPeriod(kind, new Date());
    return this.repo.nextFreeDocNo(tx, kind, period, (n) => docNo(kind, period, n));
  }

  /** D-75 waves: `<kind>-YYMMDD-NN` per IST day, inside the caller's tx. */
  async nextDayDocNo(tx: Tx, kind: DocKind): Promise<string> {
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(2, 10).replaceAll('-', '');
    return this.repo.nextFreeDocNo(
      tx,
      kind,
      Number(day),
      (n) => `${kind}-${day}-${String(n).padStart(2, '0')}`,
    );
  }

  /** Available, thresholds, open inbound and suggested qty per SKU at one warehouse. */
  async levelsFor(warehouseId: string, variantIds: readonly string[]) {
    const rows = await this.repo.levels(warehouseId, variantIds);
    return new Map(
      rows.map((r) => {
        const goal = r.targetStock > 0 ? r.targetStock : r.reorderLevel;
        return [r.variantId, { ...r, suggested: Math.max(goal - r.available - r.inbound, 0) }];
      }),
    );
  }

  /** Projection rows only (no product-service call; safe inside event transactions). */
  variantRows(ids: readonly string[], tx?: Tx) {
    return this.repo.variants(ids, tx);
  }

  /** Batch rows by id (driver stop detail: batch no. + expiry). */
  /** D-74: batch ids by number (put-away / storage grid filters). */
  batchIdsByNo(batchNo: string) {
    return this.repo.batchIdsByNo(batchNo);
  }

  batchRows(ids: readonly string[], tx?: Tx) {
    return this.repo.batches(ids, tx);
  }

  /** AVAILABLE lots of some SKUs at a warehouse in FEFO order (fulfilment W3.05). */
  async lotsFor(warehouseId: string, variantIds: readonly string[], tx?: Tx) {
    return await this.repo.lots(warehouseId, variantIds, tx);
  }

  async vendorNames(ids: readonly (string | null)[]) {
    const rows = await this.repo.vendorsByIds(ids.filter((x): x is string => x !== null));
    return new Map(rows.map((v) => [v.id, { id: v.id, code: v.code, name: v.name }]));
  }

  async batchNos(ids: readonly string[]) {
    const rows = await this.repo.batches(ids);
    return new Map(rows.map((b) => [b.id, b.batchNo]));
  }

  /** Batch number + expiry + certificate of some batches (fulfilment pick list, COA check). */
  async batchExpiries(ids: readonly string[]) {
    if (ids.length === 0) return [];
    const rows = await this.repo.batches([...new Set(ids)]);
    return rows.map((b) => ({
      id: b.id,
      batchNo: b.batchNo,
      expiryDate: b.expiryDate,
      certificateStatus: b.certificateStatus,
      coaRef: b.coaRef,
      qualityState: b.qualityState,
      serialized: b.serialized,
    }));
  }

  /**
   * FEFO picks of AVAILABLE stock (positions locked): binned lots only (a picker cannot find
   * unbinned opening stock), expired lots skipped, dated lots before "expiry unknown".
   * 409 INSUFFICIENT_STOCK (reason UNBINNED_STOCK when only unbinned stock would cover it).
   */
  async pickFefo(tx: Tx, warehouseId: string, variantId: string, qty: number) {
    const today = new Date(new Date().toISOString().slice(0, 10));
    const rows = await this.repo.lockAvailable(tx, warehouseId, variantId);
    const usable = rows
      .filter((p) => p.binId !== null && (p.expiryDate === null || p.expiryDate >= today))
      .sort(fefoCompare);
    const picks: {
      positionId: string;
      batchId: string;
      binId: string | null;
      ownerType: OwnerType;
      vendorId: string | null;
      qty: number;
    }[] = [];
    let left = qty;
    for (const p of usable) {
      if (left === 0) break;
      const take = Math.min(p.available, left);
      picks.push({
        positionId: p.id,
        batchId: p.batchId,
        binId: p.binId,
        ownerType: p.ownerType,
        vendorId: p.vendorId,
        qty: take,
      });
      left -= take;
    }
    if (left > 0) {
      const unbinned = rows.filter((p) => p.binId === null).reduce((n, p) => n + p.available, 0);
      throw new ConflictError(`Only ${String(qty - left)} of ${String(qty)} available to pick`, {
        details: {
          reason: unbinned >= left ? 'UNBINNED_STOCK' : 'INSUFFICIENT_STOCK',
          variantId,
          warehouseId,
          short: left,
        },
      });
    }
    return picks;
  }

  /** Receipt (CN) header + lines written by another command (transfer receive). */
  async recordReceipt(
    tx: Tx,
    r: {
      warehouseId: string;
      sourceType: 'TRANSFER' | 'RETURN' | 'VENDOR';
      transferId?: string | null;
      restockRequestId?: string | null;
      notes: string | null;
      receivedBy: string;
      lines: {
        lineNo: number;
        variantId: string;
        batchId: string;
        binId: string | null;
        qty: number;
        ownerType: OwnerType;
        vendorId: string | null;
        initialStatus: StockStatus;
      }[];
    },
  ): Promise<{ id: string; cnNo: string }> {
    if (r.lines.some((l) => l.binId !== null))
      await this.assertBins(
        r.warehouseId,
        r.lines.map((l) => l.binId),
      );
    const id = uuidv7();
    const cnNo = await this.nextDocNo(tx, r.sourceType === 'RETURN' ? 'RT' : 'CN');
    await this.repo.createReceipt(tx, {
      id,
      cnNo,
      warehouseId: r.warehouseId,
      sourceType: r.sourceType,
      transferId: r.transferId ?? null,
      restockRequestId: r.restockRequestId ?? null,
      notes: r.notes,
      idempotencyKey: `auto:${id}`,
      receivedBy: r.receivedBy,
      lines: r.lines,
    });
    await this.lazy.stockQuality.publishReceipt(tx, id, `receipt:${id}`);
    return { id, cnNo };
  }

  // ── helpers ──

  /** Projection rows; SKUs missing (facts published before the WMS existed) are fetched once. */
  /** D-62 gate: vendor facts (code, name, status) by id. */
  vendorFacts(ids: readonly string[]) {
    return this.repo.vendorsByIds(ids);
  }

  /** D-74: projection rows (SKU, name, barcode, MRP / selling price, GST, dims) by id. */
  projection(ids: readonly string[], tx?: Tx) {
    return this.repo.variants(ids, tx);
  }

  /** D-78: variant ids under a product category (list filters of other features). */
  variantIdsInCategory(categoryId: string) {
    return this.repo.variantIdsInCategory(categoryId);
  }

  /** D-74: variant by exact barcode (GTIN forms) or SKU (scan resolution). */
  variantByCode(barcodes: readonly string[], sku: string) {
    return this.repo.variantByCode(barcodes, sku);
  }

  /** D-74: batches by id (number, expiry, quality state). */
  batchFacts(ids: readonly string[]) {
    return this.repo.batches(ids);
  }

  /** D-62 gate: product search (name / SKU) on the variant projection. */
  searchVariants(q: string, limit: number) {
    return this.repo.searchVariants(q, limit);
  }

  async ensureVariants(ids: readonly string[]) {
    const have = await this.repo.variants(ids);
    const missing = [...new Set(ids)].filter((id) => !have.some((v) => v.variantId === id));
    if (missing.length === 0) return have;
    const facts = await this.productClient.variantFacts(missing);
    if (facts === null || facts.length === 0) return have;
    await this.runInTransaction(async (tx) => {
      for (const f of facts) await this.repo.upsertVariant(tx, projectionRow(f));
    });
    return this.repo.variants(ids);
  }

  /** Find-or-create a batch by number (receipts, D-74 receiving CN). */
  async upsertBatch(
    tx: Tx,
    l: { variantId: string; batchNo: string; mfgDate?: string | null; expiryDate?: string | null },
    vendorId: string | null,
    serialize: boolean,
    index: number,
  ) {
    const batchNo = l.batchNo.trim().toUpperCase();
    const found = await this.repo.batchByNo(l.variantId, batchNo, tx);
    const expiry = day(l.expiryDate);
    if (found === null)
      return this.repo.createBatch(tx, {
        variantId: l.variantId,
        batchNo,
        mfgDate: day(l.mfgDate),
        expiryDate: expiry,
        vendorId,
        serialized: serialize,
      });
    if (found.expiryDate !== null && expiry !== null && ymd(found.expiryDate) !== ymd(expiry))
      throw new ConflictError(`Batch ${batchNo} is recorded with expiry ${ymd(found.expiryDate)}`, {
        details: { reason: 'BATCH_MISMATCH', line: index },
      });
    if (found.expiryDate === null && expiry !== null)
      return this.repo.updateBatch(tx, found.id, {
        expiryDate: expiry,
        mfgDate: day(l.mfgDate) ?? found.mfgDate,
      });
    if (serialize && !found.serialized)
      return this.repo.updateBatch(tx, found.id, { serialized: true });
    return found;
  }

  private async assertBins(warehouseId: string, binIds: readonly (string | null)[]) {
    const ids = binIds.filter((b): b is string => b !== null);
    if (ids.length === 0) return;
    const facts = await this.lazy.storageService.binFacts(ids);
    const bad = ids.filter(
      (id) => facts.get(id)?.warehouseId !== warehouseId || facts.get(id)?.status !== 'ACTIVE',
    );
    if (bad.length > 0)
      throw new ValidationError(
        bad.map((id) => ({
          path: 'body.binId',
          message: `bin ${id} is not an active bin of this warehouse`,
        })),
      );
  }

  private async mustBatch(id: string) {
    const b = await this.repo.batch(id);
    if (b === null) throw new NotFoundError('Batch');
    return b;
  }

  private async mustPosition(caller: Caller, id: string, key: string) {
    const p = await this.repo.position(id);
    if (p === null) throw new NotFoundError('Stock position');
    caller.access.require(key, p.warehouseId);
    return p;
  }
}
