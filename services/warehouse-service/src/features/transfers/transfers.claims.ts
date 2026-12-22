import { isSuperAdmin } from '@farmx/common/auth';
import { AppError, ConflictError, ErrorCode, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import type { Paging } from '../../middleware/paging.js';
import { decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { StockMove } from '../stock/index.js';
import type { ClaimRow } from './transfers.repository.js';
import { openQty } from './transfers.rules.js';

type TransferRow = NonNullable<Awaited<ReturnType<Cradle['restockRepository']['transfer']>>>;
type LiableParty = 'CARRIER' | 'SOURCE' | 'DESTINATION';
export interface ClaimLineInput {
  lineNo: number;
  type: 'SHORT' | 'DAMAGED';
  qty: number;
}

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const state = (message: string, reason = 'INVALID_STATE') => new ConflictError(message, { details: { reason } });
const STATUS_LABEL: Record<string, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Waiting for approval',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};

/**
 * D-77 W12.10 transfer variance claims (TCL-). Short = never arrived, damaged = arrived unusable.
 * Approval (TRANSFER_CLAIM tier, GLOBAL, maker ≠ checker) moves the stock: short IN_TRANSIT →
 * DAMAGED → WRITTEN_OFF, damaged IN_TRANSIT → DAMAGED at the destination dock (its write-off is
 * W14). Transit loss is FarmX-borne: no vendor charge (LOSS title events for SOR / JIT come in P7).
 * Lock order everywhere: transfer, then claim.
 */
export class TransferClaims {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'transfersRepository'
      | 'restockRepository'
      | 'restockService'
      | 'stockEngine'
      | 'stockService'
      | 'approvalsService'
      | 'runInTransaction'
      | 'auditService'
      | 'titleEvents'
    >,
  ) {}

  private get repo() {
    return this.deps.transfersRepository;
  }

  /** In the caller's tx with the transfer locked (receipt auto-draft, manual create). */
  async draftInTx(
    tx: Tx,
    caller: Caller,
    t: TransferRow,
    input: { lines: ClaimLineInput[]; liableParty: LiableParty; reason: string; auto: boolean; evidenceKeys?: string[] },
  ): Promise<string> {
    for (const l of input.lines)
      if (!(await this.repo.claimLine(tx, t.id, l.lineNo, l.qty)))
        throw new AppError(ErrorCode.VALIDATION_ERROR, `Line ${String(l.lineNo)}: more than the open quantity`, 422, {
          details: { reason: 'OVER_CLAIM', lineNo: l.lineNo },
        });
    const claimNo = await this.deps.stockService.nextDocNo(tx, 'TCL');
    const c = await this.repo.createClaim(
      tx,
      {
        id: uuidv7(),
        claimNo,
        transferId: t.id,
        liableParty: input.liableParty,
        reason: input.reason,
        evidenceKeys: input.evidenceKeys ?? [],
        auto: input.auto,
        createdBy: caller.userId,
      },
      input.lines,
    );
    await this.deps.auditService.record(tx, actorOf(caller), {
      action: 'transfer_claim.created',
      targetType: 'transfer_claim',
      targetId: c.id,
      after: { claimNo, transferId: t.id, lines: input.lines, auto: input.auto },
      reason: input.reason,
    });
    return claimNo;
  }

  async create(
    caller: Caller,
    input: { transferId: string; lines: ClaimLineInput[]; liableParty: LiableParty; reason: string; evidenceKeys?: string[] },
  ) {
    const id = await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTransfer(tx, input.transferId);
      caller.access.require('inventory.receive', t.destWarehouseId);
      if (t.status !== 'PARTIALLY_RECEIVED' && t.status !== 'RECEIVED' && t.status !== 'IN_TRANSIT')
        throw state('Claims are raised while the transfer is being received');
      for (const l of input.lines)
        if (!t.lines.some((x) => x.lineNo === l.lineNo))
          throw new AppError(ErrorCode.VALIDATION_ERROR, `Line ${String(l.lineNo)} is not on this transfer`, 422);
      const claimNo = await this.draftInTx(tx, caller, t, { ...input, auto: false });
      await this.syncTransfer(tx, t.id);
      return claimNo;
    });
    const rows = await this.repo.claimsOf(input.transferId);
    const c = rows.find((x) => x.claimNo === id);
    if (c === undefined) throw new NotFoundError('Claim');
    return this.get(caller, c.id);
  }

  async submit(caller: Caller, id: string, input: { expectedVersion: number }) {
    await this.step(caller, id, input.expectedVersion, ['DRAFT'], 'receive', async (tx, c) => {
      await this.repo.updateClaim(tx, c.id, { status: 'SUBMITTED', submittedBy: caller.userId, submittedAt: new Date() });
      return 'transfer_claim.submitted';
    });
    return this.get(caller, id);
  }

  async approve(caller: Caller, id: string, input: { expectedVersion: number; note?: string | null }) {
    await this.step(caller, id, input.expectedVersion, ['SUBMITTED'], 'approve', async (tx, c, t) => {
      const moves: StockMove[] = [];
      for (const cl of c.lines) {
        const line = t.lines.find((l) => l.lineNo === cl.lineNo);
        if (line === undefined) throw new Error('claim line without transfer line');
        // One dims object per move pair: the engine keeps a running balance per resolved position.
        const dock = {
          warehouseId: t.destWarehouseId,
          variantId: line.variantId,
          batchId: line.batchId,
          binId: null,
          ownerType: line.ownerType,
          vendorId: line.vendorId,
        };
        moves.push({ type: 'DAMAGE', from: 'IN_TRANSIT', to: 'DAMAGED', qty: cl.qty, target: dock });
        if (cl.type === 'SHORT') moves.push({ type: 'WRITE_OFF', from: 'DAMAGED', to: 'WRITTEN_OFF', qty: cl.qty, source: dock });
      }
      await this.deps.stockEngine.apply(tx, moves, {
        commandId: uuidv7(),
        kind: 'TRANSIT_LOSS',
        refType: 'TRANSFER',
        refId: t.id,
        refNo: c.claimNo,
        reason: `Transfer claim ${c.claimNo}: ${c.reason}`,
        actorUserId: caller.userId,
        requestId: caller.requestId,
        enforce: 'system',
      });
      // D-77 W19.03: transit loss is FarmX-borne; SOR / JIT units that never arrived still pay the vendor.
      await this.deps.titleEvents.lossInTx(tx, {
        sourceType: 'TRANSFER_CLAIM',
        sourceId: c.id,
        refNo: c.claimNo,
        warehouseId: t.destWarehouseId,
        lines: c.lines.flatMap((cl) => {
          const line = t.lines.find((l) => l.lineNo === cl.lineNo);
          return cl.type !== 'SHORT' || line === undefined
            ? []
            : [{ key: `line:${String(cl.lineNo)}`, ownerType: line.ownerType, vendorId: line.vendorId, variantId: line.variantId, batchId: line.batchId, qty: cl.qty }];
        }),
      });
      await this.repo.updateClaim(tx, c.id, {
        status: 'APPROVED',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
      return 'transfer_claim.approved';
    });
    return this.get(caller, id);
  }

  async reject(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    await this.step(caller, id, input.expectedVersion, ['SUBMITTED'], 'approve', async (tx, c, t) => {
      await this.release(tx, c, t);
      await this.repo.updateClaim(tx, c.id, {
        status: 'REJECTED',
        decidedBy: caller.userId,
        decidedAt: new Date(),
        decisionNote: input.reason,
      });
      return 'transfer_claim.rejected';
    }, input.reason);
    return this.get(caller, id);
  }

  async cancel(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    await this.step(caller, id, input.expectedVersion, ['DRAFT'], 'receive', async (tx, c, t) => {
      await this.release(tx, c, t);
      await this.repo.updateClaim(tx, c.id, { status: 'CANCELLED', decisionNote: input.reason });
      return 'transfer_claim.cancelled';
    }, input.reason);
    return this.get(caller, id);
  }

  async list(caller: Caller, q: { status?: string; transferId?: string; warehouseId?: string }, p: Paging) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const ids = await this.repo.claimIds(caller.access.scope('inventory.view'), {
      ...q,
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const rows = ids.length === 0 ? [] : await this.repo.claimsByIds(ids);
    const page = toPageResult(rows, { limit: p.limit }, (c) => [c.id]);
    const trs = await Promise.all([...new Set(page.items.map((c) => c.transferId))].map((x) => this.deps.restockRepository.transfer(x)));
    const tr = new Map(trs.flatMap((t) => (t === null ? [] : [[t.id, t] as const])));
    return { ...page, items: page.items.map((c) => this.summary(c, tr.get(c.transferId) ?? null)) };
  }

  async get(caller: Caller, id: string) {
    const c = await this.repo.claim(id);
    if (c === null) throw new NotFoundError('Claim');
    const t = await this.deps.restockRepository.transfer(c.transferId);
    if (t === null) throw new NotFoundError('Transfer');
    if (!caller.access.can('inventory.view', t.destWarehouseId)) caller.access.require('inventory.view', t.sourceWarehouseId);
    const units = c.lines.reduce((s, l) => s + l.qty, 0);
    const [levels, batches, tier] = await Promise.all([
      this.deps.stockService.levelsFor(t.destWarehouseId, [...new Set(t.lines.map((l) => l.variantId))]),
      this.deps.stockService.batchNos(t.lines.map((l) => l.batchId)),
      this.deps.approvalsService.evaluate('TRANSFER_CLAIM', { units, pct: null, value: null }),
    ]);
    return {
      ...this.summary(c, t),
      evidenceKeys: c.evidenceKeys,
      createdBy: c.createdBy,
      submittedBy: c.submittedBy,
      submittedAt: c.submittedAt,
      decidedBy: c.decidedBy,
      decisionNote: c.decisionNote,
      approval: { permission: tier.permission, label: tier.label },
      lines: c.lines.map((cl) => {
        const l = t.lines.find((x) => x.lineNo === cl.lineNo);
        return {
          lineNo: cl.lineNo,
          type: cl.type,
          qty: cl.qty,
          variantId: l?.variantId ?? null,
          sku: l === undefined ? null : (levels.get(l.variantId)?.sku ?? null),
          name: l === undefined ? null : (levels.get(l.variantId)?.name ?? null),
          batchNo: l === undefined ? null : (batches.get(l.batchId) ?? null),
          ownerType: l?.ownerType ?? null,
        };
      }),
    };
  }

  // ── helpers ──

  private summary(c: ClaimRow, t: TransferRow | null) {
    return {
      id: c.id,
      claimNo: c.claimNo,
      transferId: c.transferId,
      trNo: t?.trNo ?? null,
      sourceWarehouseId: t?.sourceWarehouseId ?? null,
      destWarehouseId: t?.destWarehouseId ?? null,
      status: c.status,
      statusLabel: STATUS_LABEL[c.status] ?? c.status,
      liableParty: c.liableParty,
      reason: c.reason,
      auto: c.auto,
      shortUnits: c.lines.filter((l) => l.type === 'SHORT').reduce((s, l) => s + l.qty, 0),
      damagedUnits: c.lines.filter((l) => l.type === 'DAMAGED').reduce((s, l) => s + l.qty, 0),
      createdAt: c.createdAt,
      decidedAt: c.decidedAt,
      version: c.version,
    };
  }

  /** Lock transfer then claim, check status / version / permission, run, audit. */
  private async step(
    caller: Caller,
    id: string,
    expectedVersion: number,
    from: readonly string[],
    kind: 'receive' | 'approve',
    run: (tx: Tx, c: ClaimRow, t: TransferRow) => Promise<string>,
    reason?: string,
  ) {
    const pre = await this.repo.claim(id);
    if (pre === null) throw new NotFoundError('Claim');
    let tierPermission: string | null = null;
    if (kind === 'approve') {
      const tier = await this.deps.approvalsService.evaluate('TRANSFER_CLAIM', {
        units: pre.lines.reduce((s, l) => s + l.qty, 0),
        pct: null,
        value: null,
      });
      if (!caller.access.isGlobal(tier.permission)) throw new ForbiddenError(`Needs ${tier.label} (${tier.permission})`);
      tierPermission = tier.permission;
    }
    await this.deps.runInTransaction(async (tx) => {
      const t = await this.lockTransfer(tx, pre.transferId);
      const c = await this.repo.lockClaim(tx, id);
      if (c === null) throw new NotFoundError('Claim');
      if (kind === 'receive') caller.access.require('inventory.receive', t.destWarehouseId);
      if (!from.includes(c.status)) throw state(`The claim is ${STATUS_LABEL[c.status] ?? c.status}`);
      if (c.version !== expectedVersion)
        throw new ConflictError('The claim changed meanwhile; reload', {
          details: { reason: 'VERSION_CONFLICT', currentVersion: c.version },
        });
      if (kind === 'approve' && !isSuperAdmin(caller) && (c.createdBy === caller.userId || c.submittedBy === caller.userId))
        throw new ForbiddenError('The person who raised or submitted the claim cannot decide it', {
          details: { reason: 'SOD_VIOLATION' },
        });
      const action = await run(tx, c, t);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action,
        targetType: 'transfer_claim',
        targetId: id,
        after: { claimNo: c.claimNo, ...(tierPermission === null ? {} : { permission: tierPermission }) },
        reason: reason ?? null,
      });
    });
  }

  /** Rejected / cancelled: the units are open again on the transfer (receive or claim again). */
  private async release(tx: Tx, c: ClaimRow, t: TransferRow) {
    for (const l of c.lines) await this.repo.unclaimLine(tx, t.id, l.lineNo, l.qty);
    await this.syncTransfer(tx, t.id);
  }

  /** RECEIVED ⇔ nothing open (received + claimed = qty). */
  private async syncTransfer(tx: Tx, transferId: string) {
    const t = await this.deps.restockRepository.transfer(transferId, tx);
    if (t === null) return;
    const open = t.lines.reduce((s, l) => s + openQty(l), 0);
    const next = open === 0 ? 'RECEIVED' : t.lines.some((l) => l.receivedQty > 0 || l.claimedQty > 0) ? 'PARTIALLY_RECEIVED' : t.status;
    if (next !== t.status && (t.status === 'PARTIALLY_RECEIVED' || t.status === 'RECEIVED' || t.status === 'IN_TRANSIT'))
      await this.deps.restockRepository.updateTransfer(tx, transferId, {
        status: next,
        ...(next === 'RECEIVED' ? { receivedAt: new Date() } : {}),
      });
  }

  private async lockTransfer(tx: Tx, id: string): Promise<TransferRow> {
    const t = await this.deps.restockRepository.lockTransfer(tx, id);
    if (t === null) throw new NotFoundError('Transfer');
    return t;
  }
}
