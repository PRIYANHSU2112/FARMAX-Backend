import { AppError, ConflictError, ErrorCode, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { bumpGateVersion } from '../../adapters/gate-version.js';
import type { Caller } from '../../middleware/guards.js';
import { csvCell, decodeCursor, encodeCursor } from '../../middleware/paging.js';
import { istRange, istToday } from '../../middleware/range.js';
import type { CnLineRow, UnitLabelRow } from '../stock/index.js';
import type { ConsignmentRow, JobRow, LabelRow, QueueStatus } from './labels.repository.js';
import * as R from './labels.rules.js';

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...details } });
const unprocessable = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...details } });
const ymd = (d: Date | null | undefined) => (d === null || d === undefined ? null : d.toISOString().slice(0, 10));
/** CN line quantity in custody as good stock: accepted (pending GRN) + posted. */
const accepted = (l: CnLineRow) => l.pendingGrnQty + (l.grnAcceptedQty ?? 0);
const OPEN_JOB = new Set(['GENERATING', 'GENERATED']);

type Hierarchy = Record<string, R.LevelInput[]>;
const hierarchyOf = (c: ConsignmentRow): Hierarchy => (c.hierarchy ?? {}) as unknown as Hierarchy;

export interface ConsignmentInput {
  receiptId: string;
  cnNo: string;
  warehouseId: string;
  vendorId: string | null;
  restockRequestId: string | null;
  poNo: string | null;
  receivingId: string | null;
  lines: { variantId: string; accepted: number }[];
}

/**
 * D-74 W7 QR labels (02.09–02.12, 02.59–02.67): label queue per CN → hierarchy → label job
 * (UNIT codes = unit QR rows, parents = `warehouse_labels`) → print (labels.print) → scan
 * verify → complete. Every command = one transaction, the queue / job row locked, audited.
 * Jobs over 500 labels run on the queue (202 + poll); a retry restarts the whole job (one tx).
 */
export class LabelsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'labelsRepository'
      | 'labelsPrint'
      | 'stockUnits'
      | 'stockInbound'
      | 'stockService'
      | 'stockSettings'
      | 'warehousesService'
      | 'receivingService'
      | 'jobsRuntime'
      | 'runInTransaction'
      | 'auditService'
      | 'redis'
      | 'logger'
      | 'floorPutaway'
    >,
  ) {}

  private get repo() {
    return this.deps.labelsRepository;
  }

  // ── hooks (receiving / stock engine call these in their transaction) ──

  /** Receiving confirm: one queue row per CN with accepted stock. */
  async consignmentCreated(tx: Tx, c: ConsignmentInput): Promise<void> {
    const ls = c.lines.filter((l) => l.accepted > 0);
    if (ls.length === 0) return;
    const variantIds = [...new Set(ls.map((l) => l.variantId))];
    await this.repo.createConsignment(tx, {
      receiptId: c.receiptId,
      cnNo: c.cnNo,
      warehouseId: c.warehouseId,
      vendorId: c.vendorId,
      restockRequestId: c.restockRequestId,
      poNo: c.poNo,
      receivingId: c.receivingId,
      variantIds,
      productCount: variantIds.length,
      totalQty: ls.reduce((s, l) => s + l.accepted, 0),
    });
  }

  /** Receiving void: refused while any CN has an open label job. */
  async consignmentVoided(tx: Tx, receiptIds: readonly string[]): Promise<void> {
    const open = (await this.repo.jobsOfReceipts(receiptIds, tx)).find((j) => OPEN_JOB.has(j.status));
    if (open !== undefined)
      throw conflict('STOCK_ALREADY_MOVED', `Labels exist (${open.jobNo}); cancel the label job first`, { jobNo: open.jobNo });
    await this.repo.voidConsignments(tx, receiptIds);
  }

  /** Stock engine: units of these leaf parents moved → parents now split across places are BROKEN. */
  async unitsMoved(tx: Tx, leafParents: readonly string[]): Promise<void> {
    const fam = await this.repo.family(tx, leafParents);
    if (!fam.some((l) => l.status === 'ACTIVE')) return;
    const locs = new Map((await this.deps.stockUnits.locations(tx, fam.map((l) => l.code))).map((r) => [r.parentCode, r.locs]));
    await this.repo.setStatus(tx, R.brokenParents(fam, locs), 'BROKEN', 'ACTIVE');
  }

  /**
   * Units under an intact parent label (put-away / moves scan a parent): ACTIVE and every unit in
   * one bin with one status, else 422 PARENT_BROKEN. null = not a parent label.
   */
  async parentUnits(code: string, tx?: Tx): Promise<{ label: LabelRow; units: UnitLabelRow[] } | null> {
    const label = await this.repo.label(code, tx);
    if (label === null) return null;
    if (label.status !== 'ACTIVE')
      throw unprocessable('PARENT_BROKEN', `${code} is ${label.status}; scan its units instead`, { status: label.status });
    const tree = await this.repo.subtree(code, tx);
    const units = await this.deps.stockUnits.unitsOfParents(tree.map((t) => t.code), tx);
    const places = new Set(units.map((u) => `${u.warehouseId ?? '-'}|${u.binId ?? '-'}|${u.status}`));
    if (places.size > 1) throw unprocessable('PARENT_BROKEN', `Units of ${code} are in different places; scan the units instead`);
    return { label, units };
  }

  /**
   * D-75: the ACTIVE pallet label holding the live units of each (batch, bin), keyed
   * `batchId|binId` ('-' = no bin). Lots without labelled units are absent.
   */
  async palletsOf(warehouseId: string, lots: readonly { batchId: string; binId: string | null }[]): Promise<Map<string, string>> {
    const parents = await this.deps.stockUnits.parentCodesAt(warehouseId, lots);
    const pallets = new Map((await this.repo.palletsAbove(parents.map((p) => p.parentCode))).map((r) => [r.code, r.pallet]));
    const out = new Map<string, string>();
    for (const p of parents) {
      const pallet = pallets.get(p.parentCode);
      if (pallet !== undefined) out.set(`${p.batchId}|${p.binId ?? '-'}`, pallet);
    }
    return out;
  }

  /**
   * D-74 W8: CN lines that get labels (a live label job, or a hierarchy set): their put-away tasks
   * come from label completion, not from the GRN.
   */
  async labelledLines(receiptId: string, tx?: Tx): Promise<Set<number>> {
    const [c, jobs] = await Promise.all([this.repo.consignment(receiptId, tx), this.repo.jobsOfReceipts([receiptId], tx)]);
    const out = new Set(jobs.filter((j) => j.status !== 'CANCELLED').map((j) => j.lineNo));
    for (const k of Object.keys((c?.hierarchy ?? {}) as Record<string, unknown>)) out.add(Number(k));
    return out;
  }

  /** D-74 W8: label job id → receipt (unit QR → CN for put-away scans). */
  /** Label jobs of a batch (stock traceability chain). */
  async jobsOfBatch(
    receiptIds: readonly string[],
    batchId: string,
  ): Promise<{ jobNo: string; status: string; createdAt: Date; createdBy: string | null }[]> {
    return this.repo.jobsOfBatch(receiptIds, batchId);
  }

  async jobReceipts(jobIds: readonly string[]): Promise<Map<string, string>> {
    return new Map((await this.repo.jobsByIds(jobIds)).map((j) => [j.id, j.receiptId]));
  }

  /** Receiving blind scans: an ACTIVE vendor barcode map wins over GTIN / SKU. */
  async mappedVariant(code: string): Promise<{ variantId: string; vendorId: string | null } | null> {
    const m = await this.repo.activeMap(code.trim());
    return m === null ? null : { variantId: m.variantId, vendorId: m.vendorId };
  }

  // ── queue ──

  async queue(
    caller: Caller,
    q: {
      warehouseId?: string;
      status?: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED';
      q?: string;
      vendorId?: string;
      variantId?: string;
      from?: string;
      to?: string;
      cursor?: string;
      limit: number;
      /** D-78 C17 */
      grnNo?: string;
      level?: R.Level;
    },
  ) {
    if (q.warehouseId !== undefined) await this.deps.warehousesService.requireVisible(caller, q.warehouseId, 'inventory.view');
    const status: QueueStatus = q.status ?? 'PENDING';
    const c = decodeCursor(q.cursor);
    const scope = caller.access.scope('inventory.view');
    let receiptIds: string[] | undefined;
    if (q.grnNo !== undefined) {
      const hit = await this.deps.stockInbound.receiptByGrnNo(q.grnNo);
      receiptIds = hit === null ? [] : [hit];
    }
    if (q.level !== undefined) {
      const ids = await this.repo.receiptIdsWithLevel(scope, q.warehouseId, q.level);
      receiptIds = receiptIds === undefined ? ids : receiptIds.filter((x) => ids.includes(x));
    }
    const rows = await this.repo.listConsignments(scope, {
      ...(receiptIds === undefined ? {} : { receiptIds }),
      statuses: [status],
      ...istRange(q.from, q.to, status === 'COMPLETED'),
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      ...(q.q === undefined ? {} : { q: q.q }),
      ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
      ...(q.variantId === undefined ? {} : { variantId: q.variantId }),
      ...(c === null ? {} : { after: [String(c[0]), String(c[1])] as [string, string] }),
      limit: q.limit,
    });
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    return {
      items: await this.queueRows(items),
      nextCursor: rows.length > q.limit && last !== undefined ? encodeCursor([last.createdAt.toISOString(), last.receiptId]) : null,
      limit: q.limit,
    };
  }

  async queueKpis(caller: Caller, warehouseId: string | undefined) {
    if (warehouseId !== undefined) await this.deps.warehousesService.requireVisible(caller, warehouseId, 'inventory.view');
    const scope = caller.access.scope('inventory.view');
    const day = istToday();
    const [base, readyToPrint, reprintRequests, scans] = await Promise.all([
      this.repo.queueKpis(scope, warehouseId, day),
      this.repo.readyToPrint(scope, warehouseId),
      this.repo.countReprintRequests(scope, { ...(warehouseId === undefined ? {} : { warehouseId }), status: 'PENDING' }),
      this.repo.scanKpis(scope, warehouseId, day, new Date(day.getTime() + 86_400_000)),
    ]);
    const scanned = scans.verified + scans.invalid;
    return {
      ...base,
      // D-78 C17
      readyToPrint,
      printedToday: base.printed,
      reprintRequests,
      scanValidatedPct: scanned === 0 ? null : Math.round((scans.verified / scanned) * 1000) / 10,
    };
  }

  /**
   * D-78 N08 label batch history: jobs with printed / verified / reprinted counts. KPIs cover
   * the period (default the last 30 days): batches and labels of the filter, scans verified and
   * labels reprinted in the warehouse scope.
   */
  async jobs(
    caller: Caller,
    q: { warehouseId?: string; status?: string; variantId?: string; from?: string; to?: string; q?: string; page: number; limit: number },
  ) {
    if (q.warehouseId !== undefined) await this.deps.warehousesService.requireVisible(caller, q.warehouseId, 'inventory.view');
    const scope = caller.access.scope('inventory.view');
    const picked = istRange(q.from, q.to, false);
    const day = istToday();
    const from = picked.from ?? new Date(day.getTime() - 29 * 86_400_000);
    const to = picked.to ?? new Date(day.getTime() + 86_400_000);
    const f = {
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.variantId === undefined ? {} : { variantId: q.variantId }),
      ...(q.q === undefined ? {} : { q: q.q }),
      from,
      to,
    };
    const [rows, totals, scans, prints] = await Promise.all([
      this.repo.listJobs(scope, f, q.limit, (q.page - 1) * q.limit),
      this.repo.jobTotals(scope, f),
      this.repo.scanKpis(scope, q.warehouseId, from, to),
      this.repo.printKpis(scope, q.warehouseId, from, to),
    ]);
    const [views, reprints, variants, batches] = await Promise.all([
      this.jobViews(rows),
      this.repo.reprintsOfJobs(rows.map((j) => j.id)),
      this.deps.stockService.projection([...new Set(rows.map((j) => j.variantId))]),
      this.deps.stockService.batchNos([...new Set(rows.map((j) => j.batchId))]),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    return {
      kpis: { batches: totals.batches, labelsGenerated: totals.labelsGenerated, validated: scans.verified, reprints: prints.reprinted },
      items: views.map((j) => ({
        id: j.id,
        jobNo: j.jobNo,
        warehouseId: j.warehouseId,
        receiptId: j.receiptId,
        cnNo: j.cnNo,
        grnNo: j.grnNo,
        product: { variantId: j.variantId, sku: v.get(j.variantId)?.sku ?? null, name: v.get(j.variantId)?.name ?? null },
        batchNo: batches.get(j.batchId) ?? null,
        labels: j.labelCount,
        printed: j.progress.printed,
        verified: j.progress.verified,
        reprints: reprints.get(j.id) ?? 0,
        status: j.status,
        generatedAt: j.generatedAt,
        createdAt: j.createdAt,
      })),
      page: q.page,
      limit: q.limit,
      total: totals.batches,
    };
  }

  private async queueRows(items: readonly ConsignmentRow[]) {
    const ids = items.map((c) => c.receiptId);
    const [lines, jobs, heads] = await Promise.all([
      this.deps.stockInbound.cnLines(ids),
      this.repo.jobsOfReceipts(ids),
      this.deps.stockInbound.cnHeads(ids),
    ]);
    const [variants, batches, vendors] = await Promise.all([
      this.deps.stockService.projection(lines.map((l) => l.variantId)),
      this.deps.stockService.batchFacts(lines.map((l) => l.batchId)),
      this.deps.stockService.vendorNames(items.map((c) => c.vendorId)),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const b = new Map(batches.map((x) => [x.id, x]));
    return items.map((c) => {
      const h = hierarchyOf(c);
      const ls = lines.filter((l) => l.receiptId === c.receiptId && accepted(l) > 0);
      return {
        receiptId: c.receiptId,
        cnNo: c.cnNo,
        poNo: c.poNo,
        grnNo: heads.find((h) => h.id === c.receiptId)?.grnNo ?? null,
        warehouseId: c.warehouseId,
        receivingId: c.receivingId,
        vendor: c.vendorId === null ? null : (vendors.get(c.vendorId) ?? { id: c.vendorId, code: null, name: null }),
        productCount: c.productCount,
        totalQty: c.totalQty,
        labelStatus: c.status,
        labelsCount: c.labelsCount,
        createdAt: c.createdAt,
        lines: ls.map((l) => {
          const job = jobs.find((j) => j.receiptId === c.receiptId && j.lineNo === l.lineNo && OPEN_JOB.has(j.status));
          const p = v.get(l.variantId);
          return {
            lineNo: l.lineNo,
            variantId: l.variantId,
            sku: p?.sku ?? null,
            name: p?.name ?? null,
            batchId: l.batchId,
            batchNo: b.get(l.batchId)?.batchNo ?? null,
            expiryDate: ymd(b.get(l.batchId)?.expiryDate),
            qty: accepted(l),
            uom: p?.packLabel ?? null,
            levels: h[String(l.lineNo)] ?? R.DEFAULT_LEVELS,
            job: job === undefined ? null : { id: job.id, jobNo: job.jobNo, status: job.status, labelCount: job.labelCount },
          };
        }),
      };
    });
  }

  private async mustConsignment(caller: Caller, receiptId: string, key: string, tx?: Tx): Promise<ConsignmentRow> {
    const c = tx === undefined ? await this.repo.consignment(receiptId) : await this.repo.lockConsignment(tx, receiptId);
    if (c === null) throw new NotFoundError('Consignment');
    await this.deps.warehousesService.requireVisible(caller, c.warehouseId, key);
    return c;
  }

  async consignment(caller: Caller, receiptId: string) {
    const c = await this.mustConsignment(caller, receiptId, 'inventory.view');
    const [row] = await this.queueRows([c]);
    const jobs = (await this.repo.jobsOfReceipts([receiptId])).filter((j) => j.status !== 'CANCELLED');
    return { ...row, version: c.version, completedAt: c.completedAt, jobs: await this.jobViews(jobs) };
  }

  /** 02.62: hierarchy per CN line (validated against the line quantity); lines with labels are fixed. */
  async setHierarchy(
    caller: Caller,
    receiptId: string,
    input: { expectedVersion: number; lines: { lineNo: number; levels: R.LevelInput[] }[] },
  ) {
    const out = await this.deps.runInTransaction(async (tx) => {
      const c = await this.mustConsignment(caller, receiptId, 'labels.manage', tx);
      if (c.version !== input.expectedVersion) throw conflict('VERSION_CONFLICT', 'The queue row changed; reload');
      if (c.status === 'COMPLETED' || c.status === 'VOID') throw conflict('CONSIGNMENT_CLOSED', `${c.cnNo} is ${c.status}`);
      const lines = await this.deps.stockInbound.cnLines([receiptId], tx);
      const jobs = (await this.repo.jobsOfReceipts([receiptId], tx)).filter((j) => OPEN_JOB.has(j.status));
      const h = { ...hierarchyOf(c) };
      const plans = [];
      for (const [i, x] of input.lines.entries()) {
        const l = lines.find((y) => y.lineNo === x.lineNo);
        if (l === undefined || accepted(l) <= 0)
          throw new ValidationError([{ path: `body.lines.${i}.lineNo`, message: 'not a CN line with accepted stock' }]);
        if (jobs.some((j) => j.lineNo === x.lineNo))
          throw conflict('QR_ALREADY_GENERATED', `Line ${x.lineNo} already has labels; cancel that job first`);
        const plan = R.planLevels(x.levels, accepted(l), `body.lines.${i}.levels`);
        h[String(x.lineNo)] = x.levels;
        plans.push({ lineNo: x.lineNo, qty: accepted(l), counts: R.countsOf(plan), labelCount: R.labelCountOf(plan) });
      }
      await this.repo.updateConsignment(tx, receiptId, { hierarchy: h as object });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'labels.hierarchy_set',
        targetType: 'label_consignment',
        targetId: receiptId,
        after: { lines: input.lines },
      });
      return plans;
    });
    return { receiptId, lines: out };
  }

  // ── jobs ──

  async preview(caller: Caller, input: { receiptId: string; lineNo: number; levels?: R.LevelInput[] }) {
    const c = await this.mustConsignment(caller, input.receiptId, 'inventory.view');
    const l = (await this.deps.stockInbound.cnLines([input.receiptId])).find((x) => x.lineNo === input.lineNo);
    if (l === undefined) throw new NotFoundError('CN line');
    const levels = input.levels ?? hierarchyOf(c)[String(l.lineNo)] ?? R.DEFAULT_LEVELS;
    const plan = R.planLevels(levels, accepted(l));
    const labelCount = R.labelCountOf(plan);
    return { receiptId: c.receiptId, lineNo: l.lineNo, unitQty: accepted(l), levels: plan, counts: R.countsOf(plan), labelCount, async: labelCount > R.SYNC_LABEL_LIMIT };
  }

  /** Create a label job (Idempotency-Key). ≤ 500 labels: generated now (201); else 202 + queue. */
  async createJob(caller: Caller, input: { receiptId: string; lineNo: number; levels?: R.LevelInput[] }, key: string) {
    const done = await this.repo.jobByKey(key);
    if (done !== null) return { status: done.status === 'GENERATING' ? 202 : 201, job: (await this.jobViews([done]))[0] };
    const { jobId, async } = await this.deps.runInTransaction(async (tx) => {
      const c = await this.mustConsignment(caller, input.receiptId, 'labels.manage', tx);
      if (c.status === 'COMPLETED' || c.status === 'VOID') throw conflict('CONSIGNMENT_CLOSED', `${c.cnNo} is ${c.status}`);
      const again = await this.repo.jobByKey(key);
      if (again !== null) return { jobId: again.id, async: false };
      const l = (await this.deps.stockInbound.cnLines([input.receiptId], tx)).find((x) => x.lineNo === input.lineNo);
      if (l === undefined) throw new NotFoundError('CN line');
      const qty = Math.min(accepted(l), R.MAX_UNITS_PER_JOB);
      if (qty <= 0) throw conflict('NOTHING_TO_LABEL', `Line ${l.lineNo} has no accepted stock`);
      const levels = input.levels ?? hierarchyOf(c)[String(l.lineNo)] ?? R.DEFAULT_LEVELS;
      const plan = R.planLevels(levels, qty);
      const labelCount = R.labelCountOf(plan);
      const job = await this.repo.createJob(tx, {
        jobNo: await this.deps.stockService.nextDocNo(tx, 'LBL'),
        warehouseId: c.warehouseId,
        receiptId: c.receiptId,
        lineNo: l.lineNo,
        batchId: l.batchId,
        variantId: l.variantId,
        unitQty: qty,
        levels: levels as object[],
        counts: R.countsOf(plan),
        labelCount,
        status: 'GENERATING',
        idempotencyKey: key,
        createdBy: caller.userId,
      });
      const queued = labelCount > R.SYNC_LABEL_LIMIT;
      if (!queued) await this.generate(tx, job);
      await this.repo.updateConsignment(tx, c.receiptId, {
        ...(c.status === 'PENDING' ? { status: 'IN_PROGRESS' } : {}),
        hierarchy: { ...hierarchyOf(c), [String(l.lineNo)]: levels } as object,
      });
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'labels.job_created',
        targetType: 'label_job',
        targetId: job.id,
        after: { jobNo: job.jobNo, cnNo: c.cnNo, lineNo: l.lineNo, labelCount, async: queued },
      });
      return { jobId: job.id, async: queued };
    });
    if (async) await this.enqueue(jobId);
    await this.bump(jobId);
    const job = await this.repo.job(jobId);
    if (job === null) throw new NotFoundError('Label job');
    return { status: job.status === 'GENERATING' ? 202 : 201, job: (await this.jobViews([job]))[0] };
  }

  /** Units claimed (batch serialized first if needed) + parent labels per level, one tx. */
  private async generate(tx: Tx, job: JobRow): Promise<void> {
    const levels = job.levels as unknown as R.LevelInput[];
    const plan0 = R.planLevels(levels, job.unitQty);
    const leaf = plan0.length >= 2 ? (plan0.at(-2) ?? null) : null;
    const n = await this.deps.stockUnits.labelLine(tx, {
      jobId: job.id,
      batchId: job.batchId,
      warehouseId: job.warehouseId,
      qty: job.unitQty,
      parentPrefix: leaf === null ? null : R.parentPrefix(leaf.level as R.ParentLevel, job.jobNo),
      leafPer: plan0.at(-1)?.qtyPerParent ?? 1,
    });
    if (n === 0) throw conflict('NOTHING_TO_LABEL', 'No unlabelled stock of this line is left on the dock');
    const plan = n === job.unitQty ? plan0 : R.planLevels(levels, n);
    for (const [i, p] of plan.slice(0, -1).entries()) {
      const up = i > 0 ? (plan[i - 1] ?? null) : null;
      await this.repo.insertLevel(tx, {
        prefix: R.parentPrefix(p.level as R.ParentLevel, job.jobNo),
        level: p.level,
        count: p.count,
        unitsPer: p.unitsPer,
        childUnits: plan[i + 1]?.unitsPer ?? 1,
        qty: n,
        parentPrefix: up === null ? null : R.parentPrefix(up.level as R.ParentLevel, job.jobNo),
        perParent: p.qtyPerParent ?? 1,
        warehouseId: job.warehouseId,
        jobId: job.id,
        receiptId: job.receiptId,
        lineNo: job.lineNo,
        batchId: job.batchId,
        variantId: job.variantId,
      });
    }
    const labelCount = R.labelCountOf(plan);
    await this.repo.updateJob(tx, job.id, {
      status: 'GENERATED',
      generatedAt: new Date(),
      unitQty: n,
      counts: R.countsOf(plan),
      labelCount,
      lastError: null,
    });
    await this.repo.updateConsignment(tx, job.receiptId, { labelsCount: { increment: labelCount } });
  }

  private async enqueue(jobId: string): Promise<void> {
    const queued = await this.deps.jobsRuntime
      .enqueue('label-job', { jobId }, `label-${jobId}-${Date.now()}`)
      .catch((err: unknown) => {
        this.deps.logger.warn({ err, jobId }, 'label job enqueue failed; running in process');
        return false;
      });
    if (!queued)
      setImmediate(() => {
        void this.runJob(jobId).catch((err: unknown) => {
          this.deps.logger.error({ err, jobId }, 'label job failed');
        });
      });
  }

  /** Queue worker: generate a GENERATING job; failures count attempts (3 → FAILED, retry route resumes). */
  async runJob(jobId: string): Promise<void> {
    try {
      await this.deps.runInTransaction(async (tx) => {
        const j = await this.repo.lockJob(tx, jobId);
        if (j?.status !== 'GENERATING') return;
        await this.generate(tx, j);
      });
      await this.bump(jobId);
    } catch (err) {
      const failed = await this.deps.runInTransaction(async (tx) => {
        const j = await this.repo.lockJob(tx, jobId);
        if (j?.status !== 'GENERATING') return true;
        const attempts = j.attempts + 1;
        const done = attempts >= R.MAX_JOB_ATTEMPTS || err instanceof ConflictError;
        await this.repo.updateJob(tx, jobId, {
          attempts,
          lastError: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          ...(done ? { status: 'FAILED' } : {}),
        });
        return done;
      });
      if (!failed) throw err;
    }
  }

  async job(caller: Caller, id: string) {
    const j = await this.mustJob(caller, id, 'inventory.view');
    return (await this.jobViews([j]))[0];
  }

  /** FAILED → GENERATING (attempts reset) and queued again. */
  async retryJob(caller: Caller, id: string) {
    await this.deps.runInTransaction(async (tx) => {
      const j = await this.mustJob(caller, id, 'labels.manage', tx);
      if (j.status !== 'FAILED') throw conflict('JOB_NOT_FAILED', `${j.jobNo} is ${j.status}`);
      await this.repo.updateJob(tx, id, { status: 'GENERATING', attempts: 0, lastError: null });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'labels.job_retried', targetType: 'label_job', targetId: id });
    });
    await this.enqueue(id);
    return this.job(caller, id);
  }

  /** Cancel before any label is printed: units back to unlabelled, parents VOID, the line is free again. */
  async cancelJob(caller: Caller, id: string, reason: string) {
    await this.deps.runInTransaction(async (tx) => {
      const j = await this.mustJob(caller, id, 'labels.manage', tx);
      if (j.status === 'CANCELLED') throw conflict('JOB_CANCELLED', `${j.jobNo} is already cancelled`);
      const c = await this.repo.lockConsignment(tx, j.receiptId);
      if (c?.status === 'COMPLETED') throw conflict('CONSIGNMENT_CLOSED', `${c.cnNo} is completed`);
      const printed = (await this.deps.stockUnits.printedOfJob(tx, id)) + (await this.repo.printedOfJob(tx, id));
      if (printed > 0) throw conflict('LABELS_PRINTED', `${printed} labels of ${j.jobNo} were sent to a printer; relabel instead`, { printed });
      await this.deps.stockUnits.release(tx, id);
      await this.repo.voidJobLabels(tx, id);
      await this.repo.updateJob(tx, id, { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: caller.userId });
      if (c !== null) {
        const open = (await this.repo.jobsOfReceipts([j.receiptId], tx)).filter((x) => x.id !== id && OPEN_JOB.has(x.status));
        await this.repo.updateConsignment(tx, j.receiptId, {
          ...(j.status === 'GENERATED' ? { labelsCount: { decrement: j.labelCount } } : {}),
          ...(open.length === 0 ? { status: 'PENDING' } : {}),
        });
      }
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'labels.job_cancelled',
        targetType: 'label_job',
        targetId: id,
        before: { status: j.status },
        reason,
      });
    });
    await this.bump(id);
    return this.job(caller, id);
  }

  private async mustJob(caller: Caller, id: string, key: string, tx?: Tx): Promise<JobRow> {
    const j = tx === undefined ? await this.repo.job(id) : await this.repo.lockJob(tx, id);
    if (j === null) throw new NotFoundError('Label job');
    await this.deps.warehousesService.requireVisible(caller, j.warehouseId, key);
    return j;
  }

  private async jobViews(jobs: readonly JobRow[]) {
    const ids = jobs.map((j) => j.id);
    const [units, parents, heads] = await Promise.all([
      this.deps.stockUnits.jobStats(ids),
      this.repo.jobStats(ids),
      this.deps.stockInbound.cnHeads([...new Set(jobs.map((j) => j.receiptId))]),
    ]);
    return jobs.map((j) => {
      const u = units.find((x) => x.labelJobId === j.id);
      const p = parents.find((x) => x.jobId === j.id);
      const total = (u?.total ?? 0) + (p?.total ?? 0);
      const printed = (u?.printed ?? 0) + (p?.printed ?? 0);
      const verified = (u?.verified ?? 0) + (p?.verified ?? 0);
      return {
        id: j.id,
        jobNo: j.jobNo,
        warehouseId: j.warehouseId,
        receiptId: j.receiptId,
        cnNo: heads.find((h) => h.id === j.receiptId)?.cnNo ?? null,
        grnNo: heads.find((h) => h.id === j.receiptId)?.grnNo ?? null,
        lineNo: j.lineNo,
        batchId: j.batchId,
        variantId: j.variantId,
        unitQty: j.unitQty,
        levels: j.levels,
        counts: j.counts,
        labelCount: j.labelCount,
        status: j.status,
        attempts: j.attempts,
        lastError: j.lastError,
        progress: { labels: total, printed, verified },
        createdAt: j.createdAt,
        generatedAt: j.generatedAt,
        cancelledAt: j.cancelledAt,
      };
    });
  }

  // ── generated labels ──

  private async jobIdsFor(caller: Caller, q: { jobId?: string; receiptId?: string; cnNo?: string }): Promise<string[]> {
    if (q.jobId !== undefined) {
      const j = await this.mustJob(caller, q.jobId, 'inventory.view');
      return j.status === 'GENERATED' ? [j.id] : [];
    }
    let receiptId = q.receiptId;
    if (receiptId === undefined && q.cnNo !== undefined) {
      const [hit] = await this.repo.listConsignments(caller.access.scope('inventory.view'), {
        statuses: ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'VOID'],
        q: q.cnNo,
        limit: 1,
      });
      if (hit?.cnNo !== q.cnNo.trim().toUpperCase()) throw new NotFoundError('Consignment');
      receiptId = hit.receiptId;
    }
    if (receiptId === undefined)
      throw new ValidationError([{ path: 'query.jobId', message: 'give jobId, receiptId or cnNo' }]);
    await this.mustConsignment(caller, receiptId, 'inventory.view');
    return (await this.repo.jobsOfReceipts([receiptId])).filter((j) => j.status === 'GENERATED').map((j) => j.id);
  }

  /** 02.63: by level (PALLET → CARTON → CASE → UNIT), then code; cursor = [level, code]. */
  async list(
    caller: Caller,
    q: {
      jobId?: string;
      receiptId?: string;
      cnNo?: string;
      level?: R.Level;
      printStatus?: string;
      scanStatus?: string;
      q?: string;
      cursor?: string;
      limit: number;
      facets?: boolean;
    },
  ) {
    const jobIds = await this.jobIdsFor(caller, q);
    const c = decodeCursor(q.cursor);
    const fromLevel = c === null ? R.LEVELS[0] : (String(c[0]) as R.Level);
    const filters = {
      ...(q.printStatus === undefined ? {} : { printStatus: q.printStatus }),
      ...(q.scanStatus === undefined ? {} : { scanStatus: q.scanStatus }),
      ...(q.q === undefined ? {} : { q: q.q }),
    };
    const page: ({ parent: LabelRow } | { unit: UnitLabelRow })[] = [];
    let more = false;
    for (const lv of R.LEVELS.slice(R.LEVELS.indexOf(fromLevel))) {
      if (q.level !== undefined && q.level !== lv) continue;
      const need = q.limit + 1 - page.length;
      const after = c !== null && lv === fromLevel ? String(c[1]) : undefined;
      const got: ({ parent: LabelRow } | { unit: UnitLabelRow })[] =
        lv === 'UNIT'
          ? (await this.deps.stockUnits.list({ jobIds, ...filters, ...(after === undefined ? {} : { after }), limit: need })).map((u) => ({ unit: u }))
          : (await this.repo.list({ jobIds, ...filters, level: lv, ...(after === undefined ? {} : { after }), limit: need })).map((p) => ({ parent: p }));
      page.push(...got);
      if (page.length > q.limit) {
        more = true;
        break;
      }
    }
    const rows = page.slice(0, q.limit);
    const lastRow = rows.at(-1);
    const items = await this.labelRows(rows);
    return {
      items,
      nextCursor:
        more && lastRow !== undefined
          ? encodeCursor('parent' in lastRow ? [lastRow.parent.level, lastRow.parent.code] : ['UNIT', lastRow.unit.qrCode])
          : null,
      limit: q.limit,
      ...(q.facets === true ? { facets: await this.facets(jobIds) } : {}),
    };
  }

  private async facets(jobIds: readonly string[]) {
    const [p, u] = await Promise.all([this.repo.facets(jobIds), this.deps.stockUnits.facets(jobIds)]);
    const add = (m: Record<string, number>, k: string | null, n: number) => {
      const key = k ?? 'NONE';
      m[key] = (m[key] ?? 0) + n;
    };
    const level: Record<string, number> = {};
    const print: Record<string, number> = {};
    const scan: Record<string, number> = {};
    for (const r of p) {
      add(level, r.level, r._count._all);
      add(print, r.printStatus, r._count._all);
      add(scan, r.scanStatus, r._count._all);
    }
    for (const r of u) {
      add(level, 'UNIT', r.n);
      add(print, r.printStatus, r.n);
      add(scan, r.scanStatus, r.n);
    }
    return { level, printStatus: print, scanStatus: scan };
  }

  /** Display rows (02.63) for parents and units, in the given order. */
  async labelRows(rows: readonly ({ parent: LabelRow } | { unit: UnitLabelRow })[]) {
    const variantIds = rows.map((r) => ('parent' in r ? r.parent.variantId : r.unit.variantId));
    const batchIds = rows.map((r) => ('parent' in r ? r.parent.batchId : r.unit.batchId));
    const [variants, batches] = await Promise.all([
      this.deps.stockService.projection(variantIds),
      this.deps.stockService.batchFacts(batchIds),
    ]);
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const b = new Map(batches.map((x) => [x.id, x]));
    return rows.map((r) => {
      const variantId = 'parent' in r ? r.parent.variantId : r.unit.variantId;
      const batchId = 'parent' in r ? r.parent.batchId : r.unit.batchId;
      const p = v.get(variantId);
      const bt = b.get(batchId);
      const common = {
        variantId,
        sku: p?.sku ?? null,
        name: p?.name ?? null,
        batchId,
        batchNo: bt?.batchNo ?? null,
        expiryDate: ymd(bt?.expiryDate),
        uom: p?.packLabel ?? null,
        gs1: R.gs1Text(p?.barcode, bt?.batchNo ?? null, bt?.expiryDate ?? null),
      };
      if ('parent' in r)
        return {
          code: r.parent.code,
          level: r.parent.level,
          parentCode: r.parent.parentCode,
          ...common,
          qtyPerLabel: r.parent.unitCount,
          childCount: r.parent.childCount,
          printStatus: r.parent.printStatus,
          printCount: r.parent.printCount,
          scanStatus: r.parent.scanStatus,
          status: r.parent.status,
          stockStatus: null,
          binId: null,
          jobId: r.parent.jobId,
        };
      return {
        code: r.unit.qrCode,
        level: 'UNIT' as const,
        parentCode: r.unit.parentCode,
        ...common,
        qtyPerLabel: 1,
        childCount: 0,
        printStatus: r.unit.printStatus,
        printCount: r.unit.printCount,
        scanStatus: r.unit.scanStatus,
        status: 'ACTIVE' as const,
        stockStatus: r.unit.status,
        binId: r.unit.binId,
        jobId: r.unit.labelJobId,
      };
    });
  }

  /** Label (parent or unit) by code; visibility = its warehouse. */
  async label(caller: Caller, code: string) {
    const hit = await this.find(code);
    if (hit === null) throw new NotFoundError('Label');
    await this.deps.warehousesService.requireVisible(caller, hit.warehouseId, 'inventory.view');
    const [row] = await this.labelRows([hit.kind === 'P' ? { parent: hit.parent } : { unit: hit.unit }]);
    const job = hit.jobId === null ? null : await this.repo.job(hit.jobId);
    const head = job === null ? undefined : (await this.deps.stockInbound.cnHeads([job.receiptId]))[0];
    return {
      ...row,
      replacesCode: hit.kind === 'P' ? hit.parent.replacesCode : null,
      job: job === null ? null : { id: job.id, jobNo: job.jobNo, receiptId: job.receiptId, cnNo: head?.cnNo ?? null, grnNo: head?.grnNo ?? null, lineNo: job.lineNo },
    };
  }

  /** Parent label or labelled / legacy unit by code. */
  async find(
    code: string,
    tx?: Tx,
  ): Promise<
    | { kind: 'P'; parent: LabelRow; warehouseId: string; jobId: string | null; receiptId: string | null }
    | { kind: 'U'; unit: UnitLabelRow; warehouseId: string; jobId: string | null; receiptId: string | null }
    | null
  > {
    const c = code.trim().toUpperCase();
    const parent = await this.repo.label(c, tx);
    if (parent !== null) return { kind: 'P', parent, warehouseId: parent.warehouseId, jobId: parent.jobId, receiptId: parent.receiptId };
    const [unit] = await this.deps.stockUnits.byCodes([c], tx);
    if (unit === undefined || unit.warehouseId === null) return null;
    const job = unit.labelJobId === null ? null : await this.repo.job(unit.labelJobId, tx);
    return { kind: 'U', unit, warehouseId: unit.warehouseId, jobId: unit.labelJobId, receiptId: job?.receiptId ?? null };
  }

  /** CSV of every label of a job (parents, then units). */
  async manifestCsv(caller: Caller, id: string): Promise<string> {
    const j = await this.mustJob(caller, id, 'inventory.view');
    const out = ['code,level,parent_code,sku,name,batch_no,expiry,qty_per_label,uom,gs1,print_status,scan_status,status'];
    const push = (rows: Awaited<ReturnType<LabelsService['labelRows']>>) => {
      for (const r of rows)
        out.push(
          [r.code, r.level, r.parentCode, r.sku, r.name, r.batchNo, r.expiryDate, r.qtyPerLabel, r.uom, r.gs1, r.printStatus, r.scanStatus, r.status]
            .map((x) => csvCell(x))
            .join(','),
        );
    };
    let after: string | undefined;
    for (;;) {
      const ps = await this.repo.list({ jobIds: [j.id], ...(after === undefined ? {} : { after }), limit: 1000 });
      if (ps.length === 0) break;
      push(await this.labelRows(ps.map((p) => ({ parent: p }))));
      after = ps.at(-1)?.code;
    }
    after = undefined;
    for (;;) {
      const us = await this.deps.stockUnits.list({ jobIds: [j.id], ...(after === undefined ? {} : { after }), limit: 1000 });
      if (us.length === 0) break;
      push(await this.labelRows(us.map((u) => ({ unit: u }))));
      after = us.at(-1)?.qrCode;
    }
    return out.join('\n');
  }

  // ── scan verify (02.64) ──

  /** Append-only scan; a VERIFIED parent verifies everything under it. */
  async scan(caller: Caller, input: { warehouseId: string; code: string; expectedReceiptId?: string }) {
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, 'labels.manage');
    const code = input.code.trim().toUpperCase();
    const out = await this.deps.runInTransaction(async (tx) => {
      const hit = await this.find(code, tx);
      const here = hit !== null && hit.warehouseId === input.warehouseId ? hit : null;
      const v = R.scanVerdict(
        here === null
          ? null
          : here.kind === 'P'
            ? { status: here.parent.status, receiptId: here.receiptId, labelled: true }
            : { status: 'ACTIVE', receiptId: here.receiptId, labelled: here.unit.labelJobId !== null },
        input.expectedReceiptId,
      );
      if (here?.kind === 'P') {
        const tree = v.result === 'VERIFIED' ? await this.repo.subtree(code, tx) : [{ code }];
        for (const t of tree) await this.repo.setScan(tx, t.code, v.result);
        if (v.result === 'VERIFIED')
          for (const u of await this.deps.stockUnits.unitsOfParents(tree.map((t) => t.code), tx))
            await this.deps.stockUnits.setScan(tx, u.qrCode, 'VERIFIED');
      } else if (here?.kind === 'U' && here.unit.labelJobId !== null) await this.deps.stockUnits.setScan(tx, code, v.result);
      await this.repo.insertScan(tx, {
        warehouseId: input.warehouseId,
        code,
        level: here === null ? null : here.kind === 'P' ? here.parent.level : 'UNIT',
        result: v.result,
        reason: v.reason,
        receiptId: here?.receiptId ?? null,
        expectedReceiptId: input.expectedReceiptId ?? null,
        scannedBy: caller.userId,
      });
      return { here, ...v };
    });
    const { here } = out;
    return {
      code,
      result: out.result,
      reason: out.reason,
      level: here === null ? null : here.kind === 'P' ? here.parent.level : 'UNIT',
      receiptId: here?.receiptId ?? null,
      label: here === null ? null : (await this.labelRows([here.kind === 'P' ? { parent: here.parent } : { unit: here.unit }]))[0],
    };
  }

  async history(caller: Caller, code: string) {
    const c = code.trim().toUpperCase();
    const hit = await this.find(c);
    if (hit === null) throw new NotFoundError('Label');
    await this.deps.warehousesService.requireVisible(caller, hit.warehouseId, 'inventory.view');
    const [prints, scans] = await Promise.all([this.repo.printJobsWithCode(c, 50), this.repo.scansOf(c, 50)]);
    return {
      code: c,
      prints: prints.map((p) => ({ printJobId: p.id, printNo: p.printNo, at: p.createdAt, by: p.createdBy, reprint: p.reprintOf !== null, reason: p.reason, status: p.status })),
      scans: scans.map((s) => ({ at: s.scannedAt, by: s.scannedBy, result: s.result, reason: s.reason })),
    };
  }

  // ── completion (02.12) ──

  async completion(caller: Caller, receiptId: string, tx?: Tx) {
    const c = await this.mustConsignment(caller, receiptId, 'inventory.view');
    return this.completionOf(c, tx);
  }

  private async completionOf(c: ConsignmentRow, tx?: Tx) {
    const [lines, jobs, s] = await Promise.all([
      this.deps.stockInbound.cnLines([c.receiptId], tx),
      this.repo.jobsOfReceipts([c.receiptId], tx),
      this.deps.stockSettings.raw(['labels.verifyRequired'], c.warehouseId),
    ]);
    const verifyRequired = (s.get('labels.verifyRequired') as boolean | undefined) ?? true;
    const open = jobs.filter((j) => OPEN_JOB.has(j.status));
    const views = await this.jobViews(open);
    const blockers: { code: string; lineNo: number; detail: string }[] = [];
    const rows = lines
      .filter((l) => accepted(l) > 0)
      .map((l) => {
        const j = views.find((x) => x.lineNo === l.lineNo);
        if (j === undefined) blockers.push({ code: 'LINE_NOT_LABELLED', lineNo: l.lineNo, detail: 'No label job yet' });
        else if (j.status === 'GENERATING') blockers.push({ code: 'JOB_RUNNING', lineNo: l.lineNo, detail: `${j.jobNo} is still generating` });
        else {
          if (j.progress.printed < j.progress.labels)
            blockers.push({ code: 'UNPRINTED', lineNo: l.lineNo, detail: `${j.progress.labels - j.progress.printed} labels not printed` });
          if (verifyRequired && j.progress.verified < j.progress.labels)
            blockers.push({ code: 'UNVERIFIED', lineNo: l.lineNo, detail: `${j.progress.labels - j.progress.verified} labels not scan-verified` });
        }
        return { lineNo: l.lineNo, qty: accepted(l), job: j === undefined ? null : { id: j.id, jobNo: j.jobNo, status: j.status }, ...(j?.progress ?? { labels: 0, printed: 0, verified: 0 }) };
      });
    const sum = (k: 'labels' | 'printed' | 'verified') => rows.reduce((a, r) => a + r[k], 0);
    return {
      receiptId: c.receiptId,
      cnNo: c.cnNo,
      status: c.status,
      verifyRequired,
      lines: rows,
      totals: { labels: sum('labels'), printed: sum('printed'), verified: sum('verified') },
      canComplete: blockers.length === 0 && c.status === 'IN_PROGRESS',
      blockers,
      completedAt: c.completedAt,
    };
  }

  /** All labels printed (+ verified when required) → COMPLETED; put-away tasks follow (§7). */
  async complete(caller: Caller, receiptId: string) {
    await this.deps.runInTransaction(async (tx) => {
      const c = await this.mustConsignment(caller, receiptId, 'labels.manage', tx);
      if (c.status !== 'IN_PROGRESS') throw conflict('CONSIGNMENT_NOT_IN_PROGRESS', `${c.cnNo} is ${c.status}`);
      const v = await this.completionOf(c, tx);
      if (v.blockers.length > 0) throw conflict('LABELS_INCOMPLETE', 'Print (and verify) every label first', { blockers: v.blockers });
      await this.repo.updateConsignment(tx, receiptId, { status: 'COMPLETED', completedAt: new Date(), completedBy: caller.userId });
      // D-74 W8: labelled lines go to put-away in the same tx.
      await this.deps.floorPutaway.createForReceipt(tx, receiptId, 'LABELS', caller.userId);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'labels.consignment_completed',
        targetType: 'label_consignment',
        targetId: receiptId,
        after: { cnNo: c.cnNo, totals: v.totals },
      });
    });
    await bumpGateVersion(this.deps.redis, (await this.repo.consignment(receiptId))?.warehouseId ?? '').catch(() => undefined);
    return this.completion(caller, receiptId);
  }

  // ── relabel (02.66) ──

  /**
   * DAMAGED / UNREADABLE / OTHER → reprint the same code. WRONG_DATA on a parent → new code
   * (`replacesCode`), old REPLACED, children re-pointed, new label printed. Unit identity never
   * changes (WRONG_DATA on a unit → 422).
   */
  async relabel(caller: Caller, code: string, input: { reasonCode: R.RelabelReason; remarks: string; format?: 'PDF' | 'ZPL'; printerId?: string }) {
    const c = code.trim().toUpperCase();
    const hit = await this.find(c);
    if (hit === null) throw new NotFoundError('Label');
    await this.deps.warehousesService.requireVisible(caller, hit.warehouseId, 'labels.manage');
    if (input.reasonCode !== 'WRONG_DATA')
      return this.deps.labelsPrint.reprint(caller, { codes: [c], reason: `RELABEL ${input.reasonCode}: ${input.remarks}`, ...(input.format === undefined ? {} : { format: input.format }), ...(input.printerId === undefined ? {} : { printerId: input.printerId }) });
    if (hit.kind === 'U')
      throw unprocessable('UNIT_IDENTITY_FIXED', 'A unit QR never changes; reprint it (DAMAGED / UNREADABLE)');
    const next = await this.deps.runInTransaction(async (tx) => {
      const old = await this.repo.label(c, tx);
      if (old === null) throw new NotFoundError('Label');
      if (old.status !== 'ACTIVE') throw conflict('LABEL_INACTIVE', `${c} is ${old.status}`);
      const base = c.replace(/-R\d+$/, '');
      const k = Number(/-R(\d+)$/.exec(c)?.[1] ?? '0') + 1;
      const fresh = `${base}-R${k}`;
      await this.repo.setStatus(tx, [c], 'REPLACED');
      await this.repo.createLabel(tx, {
        code: fresh,
        level: old.level,
        warehouseId: old.warehouseId,
        jobId: old.jobId,
        receiptId: old.receiptId,
        lineNo: old.lineNo,
        batchId: old.batchId,
        variantId: old.variantId,
        parentCode: old.parentCode,
        seq: old.seq,
        childCount: old.childCount,
        unitCount: old.unitCount,
        replacesCode: c,
      });
      await this.repo.reparentLabels(tx, c, fresh);
      await this.deps.stockUnits.reparent(tx, c, fresh);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'labels.relabelled',
        targetType: 'label',
        targetId: fresh,
        before: { code: c },
        after: { code: fresh, reasonCode: input.reasonCode },
        reason: input.remarks,
      });
      return fresh;
    });
    return this.deps.labelsPrint.reprint(caller, {
      codes: [next],
      reason: `RELABEL WRONG_DATA (replaces ${c}): ${input.remarks}`,
      firstPrint: true,
      ...(input.format === undefined ? {} : { format: input.format }),
      ...(input.printerId === undefined ? {} : { printerId: input.printerId }),
    });
  }

  // ── resolve (02.65) ──

  /** Parent label → unit QR → vendor barcode map → GS1 / GTIN / SKU. */
  async resolve(caller: Caller, code: string) {
    const r = await this.lookupCode(code);
    if (r === null || ((r.kind === 'PARENT_LABEL' || r.kind === 'UNIT') && !caller.access.can('inventory.view', r.warehouseId)))
      throw new NotFoundError('Code');
    return r;
  }

  /** `resolve` without the caller check (D-75 pick scan checks its own permission); null = unknown. */
  async lookupCode(code: string) {
    const raw = code.trim();
    const hit = await this.find(raw);
    if (hit !== null) {
      if (hit.kind === 'P')
        return { kind: 'PARENT_LABEL' as const, code: hit.parent.code, level: hit.parent.level, status: hit.parent.status, variantId: hit.parent.variantId, batchId: hit.parent.batchId, warehouseId: hit.warehouseId, receiptId: hit.receiptId, units: hit.parent.unitCount };
      return { kind: 'UNIT' as const, code: hit.unit.qrCode, level: 'UNIT', status: hit.unit.status, variantId: hit.unit.variantId, batchId: hit.unit.batchId, warehouseId: hit.warehouseId, binId: hit.unit.binId, receiptId: hit.receiptId, units: 1 };
    }
    const m = await this.mappedVariant(raw);
    if (m !== null) return { kind: 'VENDOR_BARCODE' as const, code: raw, variantId: m.variantId, vendorId: m.vendorId, batchId: null, units: 1 };
    const g = await this.deps.receivingService.resolveCode(raw);
    if (g === null) return null;
    return { kind: g.batchNo === null ? ('GTIN' as const) : ('GS1' as const), code: raw, variantId: g.variantId, batchNo: g.batchNo, expiryDate: g.expiry, batchId: null, units: 1 };
  }

  // ── vendor barcode maps (02.65) ──

  async maps(q: { status?: string; q?: string; variantId?: string; cursor?: string; limit: number }) {
    const rows = await this.repo.maps({
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.q === undefined ? {} : { q: q.q }),
      ...(q.variantId === undefined ? {} : { variantId: q.variantId }),
      ...(q.cursor === undefined ? {} : { after: q.cursor }),
      limit: q.limit,
    });
    const items = rows.slice(0, q.limit);
    return { items: await this.mapViews(items), nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null, limit: q.limit };
  }

  private async mapViews(rows: Awaited<ReturnType<LabelsService['repo']['maps']>>) {
    const [variants, vendors] = await Promise.all([
      this.deps.stockService.projection(rows.map((r) => r.variantId)),
      this.deps.stockService.vendorNames(rows.map((r) => r.vendorId)),
    ]);
    return rows.map((r) => {
      const v = variants.find((x) => x.variantId === r.variantId);
      return {
        id: r.id,
        vendorBarcode: r.vendorBarcode,
        variant: { variantId: r.variantId, sku: v?.sku ?? null, name: v?.name ?? null, gtin: R.gtin14(v?.barcode) },
        vendor: r.vendorId === null ? null : (vendors.get(r.vendorId) ?? { id: r.vendorId, code: null, name: null }),
        status: r.status,
        note: r.note,
        version: r.version,
        createdAt: r.createdAt,
        retiredAt: r.retiredAt,
      };
    });
  }

  private async mustVariant(variantId: string, path: string) {
    const [v] = await this.deps.stockService.ensureVariants([variantId]);
    if (v === undefined) throw new ValidationError([{ path, message: 'unknown variant' }]);
  }

  async createMap(caller: Caller, input: { vendorBarcode: string; variantId: string; vendorId?: string | null; note?: string | null }) {
    await this.mustVariant(input.variantId, 'body.variantId');
    const row = await this.deps.runInTransaction(async (tx) => {
      const m = await this.repo.createMap(tx, {
        vendorBarcode: input.vendorBarcode.trim(),
        variantId: input.variantId,
        vendorId: input.vendorId ?? null,
        note: input.note ?? null,
        createdBy: caller.userId,
      });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'labels.barcode_mapped', targetType: 'barcode_map', targetId: m.id, after: { vendorBarcode: m.vendorBarcode, variantId: m.variantId } });
      return m;
    });
    return (await this.mapViews([row]))[0];
  }

  async updateMap(caller: Caller, id: string, input: { expectedVersion: number; variantId?: string; vendorId?: string | null; note?: string | null }) {
    if (input.variantId !== undefined) await this.mustVariant(input.variantId, 'body.variantId');
    await this.deps.runInTransaction(async (tx) => {
      const m = await this.repo.map(id, tx);
      if (m === null) throw new NotFoundError('Barcode map');
      if (m.status !== 'ACTIVE') throw conflict('MAP_RETIRED', 'A retired map cannot change');
      const ok = await this.repo.updateMap(tx, id, input.expectedVersion, {
        ...(input.variantId === undefined ? {} : { variantId: input.variantId }),
        ...(input.vendorId === undefined ? {} : { vendorId: input.vendorId }),
        ...(input.note === undefined ? {} : { note: input.note }),
      });
      if (!ok) throw conflict('VERSION_CONFLICT', 'The map changed; reload');
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'labels.barcode_map_updated', targetType: 'barcode_map', targetId: id, before: { variantId: m.variantId }, after: input });
    });
    return this.mapById(id);
  }

  async retireMap(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    await this.deps.runInTransaction(async (tx) => {
      const m = await this.repo.map(id, tx);
      if (m === null) throw new NotFoundError('Barcode map');
      if (m.status !== 'ACTIVE') throw conflict('MAP_RETIRED', 'Already retired');
      const ok = await this.repo.updateMap(tx, id, input.expectedVersion, { status: 'RETIRED', retiredAt: new Date(), retiredBy: caller.userId });
      if (!ok) throw conflict('VERSION_CONFLICT', 'The map changed; reload');
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'labels.barcode_map_retired', targetType: 'barcode_map', targetId: id, reason: input.reason });
    });
    return this.mapById(id);
  }

  private async mapById(id: string) {
    const m = await this.repo.map(id);
    if (m === null) throw new NotFoundError('Barcode map');
    return (await this.mapViews([m]))[0];
  }

  // ── helpers ──

  private async bump(jobId: string): Promise<void> {
    const j = await this.repo.job(jobId);
    if (j !== null) await bumpGateVersion(this.deps.redis, j.warehouseId).catch(() => undefined);
  }
}
