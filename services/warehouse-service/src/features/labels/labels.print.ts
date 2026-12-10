import { AppError, ConflictError, ErrorCode, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { csvCell, decodeCursor, encodeCursor } from '../../middleware/paging.js';
import { istRange } from '../../middleware/range.js';
import type { UnitLabelRow } from '../stock/index.js';
import { renderLabelsPdf } from './labels.pdf.js';
import type { LabelRow, PrintJobRow } from './labels.repository.js';
import * as R from './labels.rules.js';

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...details } });
const unprocessable = (reason: string, message: string, details: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...details } });

export interface PrintInput {
  warehouseId: string;
  labelJobId?: string;
  receiptId?: string;
  codes?: string[];
  level?: R.Level;
  /** Only labels never sent to a printer (default true; reprints use /reprint). */
  onlyUnsent?: boolean;
  format?: 'PDF' | 'ZPL';
  printerId?: string;
}

export interface ReprintInput {
  codes: string[];
  reason: string;
  format?: 'PDF' | 'ZPL';
  printerId?: string;
  /** Relabel WRONG_DATA: the new code's first print (no reprintOf). */
  firstPrint?: boolean;
}

/**
 * D-74 W7 print jobs (02.11, 02.64): PRJ- numbers. The backend renders PDF / ZPL, the browser
 * prints and reports progress (status is client-reported; printer discovery is Future).
 * `printCount` + 1 per label when a job is created (atomic, so parallel reprints never lose one);
 * `printStatus = PRINTED` once progress reports it printed.
 */
export class LabelsPrint {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'labelsRepository'
      | 'labelsService'
      | 'stockUnits'
      | 'stockService'
      | 'stockSettings'
      | 'warehousesService'
      | 'runInTransaction'
      | 'auditService'
    >,
  ) {}

  private get repo() {
    return this.deps.labelsRepository;
  }

  // ── settings ──

  async settings(caller: Caller, warehouseId: string | undefined) {
    if (warehouseId !== undefined) await this.deps.warehousesService.requireVisible(caller, warehouseId, 'inventory.view');
    const s = await this.deps.stockSettings.raw(['labels.print', 'labels.verifyRequired'], warehouseId ?? 'GLOBAL');
    return {
      scope: warehouseId ?? 'GLOBAL',
      print: { ...R.DEFAULT_PRINT, ...((s.get('labels.print') as Partial<R.PrintSettings> | undefined) ?? {}) },
      verifyRequired: (s.get('labels.verifyRequired') as boolean | undefined) ?? true,
    };
  }

  async setSettings(caller: Caller, warehouseId: string | undefined, input: { print?: Partial<R.PrintSettings>; verifyRequired?: boolean }) {
    if (warehouseId !== undefined) await this.deps.warehousesService.requireVisible(caller, warehouseId, 'labels.manage');
    else if (!caller.access.isGlobal('labels.manage')) throw new NotFoundError('Warehouse');
    const before = await this.settings(caller, warehouseId);
    const print = { ...before.print, ...(input.print ?? {}) };
    if (print.defaultPrinterId !== null && !print.printers.some((p) => p.id === print.defaultPrinterId))
      throw new ValidationError([{ path: 'body.print.defaultPrinterId', message: 'must be one of printers[].id' }]);
    await this.deps.runInTransaction(async (tx) => {
      const scope = warehouseId ?? 'GLOBAL';
      if (input.print !== undefined) await this.deps.stockSettings.setRaw(tx, 'labels.print', print, caller.userId, scope);
      if (input.verifyRequired !== undefined)
        await this.deps.stockSettings.setRaw(tx, 'labels.verifyRequired', input.verifyRequired, caller.userId, scope);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'labels.print_settings_set',
        targetType: 'stock_settings',
        targetId: warehouseId ?? 'GLOBAL',
        before: { print: before.print, verifyRequired: before.verifyRequired },
        after: input,
      });
    });
    this.deps.stockSettings.invalidate();
    return this.settings(caller, warehouseId);
  }

  // ── print jobs ──

  /** New print job from explicit codes, or the next ≤ 1,000 unsent labels of a job / CN. */
  async create(caller: Caller, input: PrintInput) {
    await this.deps.warehousesService.requireVisible(caller, input.warehouseId, 'labels.manage');
    let codes: string[];
    let labelJobId: string | null = input.labelJobId ?? null;
    let receiptId: string | null = input.receiptId ?? null;
    if (input.codes !== undefined) {
      codes = [...new Set(input.codes.map((c) => c.trim().toUpperCase()))];
      const found = await this.check(codes, input.warehouseId, false);
      labelJobId ??= found.jobIds.length === 1 ? (found.jobIds[0] ?? null) : null;
      receiptId ??= found.receiptIds.length === 1 ? (found.receiptIds[0] ?? null) : null;
    } else {
      const jobs = await this.jobsFor(input.warehouseId, input.labelJobId, input.receiptId);
      const ids = jobs.map((j) => j.id);
      receiptId ??= jobs[0]?.receiptId ?? null;
      const unsent = input.onlyUnsent ?? true;
      const parents =
        input.level === 'UNIT'
          ? []
          : await this.repo.list({ jobIds: ids, unsent, activeOnly: true, ...(input.level === undefined ? {} : { level: input.level }), limit: R.MAX_PRINT_CODES });
      const units =
        input.level === undefined || input.level === 'UNIT'
          ? await this.deps.stockUnits.list({ jobIds: ids, unsent, limit: R.MAX_PRINT_CODES - parents.length })
          : [];
      codes = [...parents.map((p) => p.code), ...units.map((u) => u.qrCode)];
    }
    if (codes.length === 0) throw conflict('NOTHING_TO_PRINT', 'Every label here was already sent to a printer; use reprint');
    return this.createJob(caller, input.warehouseId, codes, {
      labelJobId,
      receiptId,
      format: input.format,
      printerId: input.printerId,
      reprintOf: null,
      reason: null,
    });
  }

  /** Reprint (02.64 / relabel): same codes, reason required; `reprintOf` = their last print job. */
  async reprint(caller: Caller, input: ReprintInput) {
    const codes = [...new Set(input.codes.map((c) => c.trim().toUpperCase()))];
    const first = await this.deps.labelsService.find(codes[0] ?? '');
    if (first === null) throw new NotFoundError('Label');
    await this.deps.warehousesService.requireVisible(caller, first.warehouseId, 'labels.manage');
    const found = await this.check(codes, first.warehouseId, true);
    const [last] = input.firstPrint === true ? [] : await this.repo.printJobsWithCode(codes[0] ?? '', 1);
    return this.createJob(caller, first.warehouseId, codes, {
      labelJobId: found.jobIds.length === 1 ? (found.jobIds[0] ?? null) : null,
      receiptId: found.receiptIds.length === 1 ? (found.receiptIds[0] ?? null) : null,
      format: input.format,
      printerId: input.printerId,
      reprintOf: last?.id ?? null,
      reason: input.reason,
    });
  }

  private async createJob(
    caller: Caller,
    warehouseId: string,
    codes: string[],
    o: { labelJobId: string | null; receiptId: string | null; format: 'PDF' | 'ZPL' | undefined; printerId: string | undefined; reprintOf: string | null; reason: string | null },
  ) {
    const s = (await this.settings(caller, warehouseId)).print;
    const printer = s.printers.find((p) => p.id === (o.printerId ?? s.defaultPrinterId));
    if (o.printerId !== undefined && printer === undefined)
      throw new ValidationError([{ path: 'body.printerId', message: 'unknown printer (see /labels/print-settings)' }]);
    const format = o.format ?? printer?.format ?? s.defaultFormat;
    const row = await this.deps.runInTransaction(async (tx) => {
      const job = await this.repo.createPrintJob(tx, {
        printNo: await this.deps.stockService.nextDocNo(tx, 'PRJ'),
        warehouseId,
        labelJobId: o.labelJobId,
        receiptId: o.receiptId,
        codes,
        format,
        printerId: printer?.id ?? null,
        total: codes.length,
        reprintOf: o.reprintOf,
        reason: o.reason,
        createdBy: caller.userId,
      });
      await this.repo.bumpPrint(tx, codes);
      await this.deps.stockUnits.bumpPrint(tx, codes);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: o.reason === null ? 'labels.print_job_created' : 'labels.reprinted',
        targetType: 'label_print_job',
        targetId: job.id,
        after: { printNo: job.printNo, total: codes.length, format, reprintOf: o.reprintOf },
        ...(o.reason === null ? {} : { reason: o.reason }),
      });
      return job;
    });
    return this.view(row);
  }

  /** Every code exists in the warehouse; parents ACTIVE (reprint also allows BROKEN), units labelled. */
  private async check(codes: readonly string[], warehouseId: string, reprint: boolean) {
    if (codes.length > R.MAX_PRINT_CODES)
      throw new ValidationError([{ path: 'body.codes', message: `at most ${R.MAX_PRINT_CODES} codes per print job` }]);
    const [parents, units] = await Promise.all([this.repo.labels(codes), this.deps.stockUnits.byCodes(codes)]);
    const ok = new Set<string>();
    const jobIds = new Set<string>();
    const receiptIds = new Set<string>();
    for (const p of parents)
      if (p.warehouseId === warehouseId && (p.status === 'ACTIVE' || (reprint && p.status === 'BROKEN'))) {
        ok.add(p.code);
        jobIds.add(p.jobId);
        receiptIds.add(p.receiptId);
      }
    for (const u of units)
      if (u.warehouseId === warehouseId && u.labelJobId !== null) {
        ok.add(u.qrCode);
        jobIds.add(u.labelJobId);
      }
    const bad = codes.filter((c) => !ok.has(c));
    if (bad.length > 0)
      throw unprocessable('UNKNOWN_CODES', `${bad.length} codes are not printable labels of this warehouse`, { codes: bad.slice(0, 10) });
    if (receiptIds.size === 0 && jobIds.size > 0)
      for (const j of await this.repo.jobsByIds([...jobIds])) receiptIds.add(j.receiptId);
    return { jobIds: [...jobIds], receiptIds: [...receiptIds] };
  }

  private async jobsFor(warehouseId: string, labelJobId: string | undefined, receiptId: string | undefined) {
    if (labelJobId === undefined && receiptId === undefined)
      throw new ValidationError([{ path: 'body.labelJobId', message: 'give codes, labelJobId or receiptId' }]);
    const jobs =
      labelJobId !== undefined ? await this.repo.jobsByIds([labelJobId]) : await this.repo.jobsOfReceipts([receiptId ?? '']);
    const ok = jobs.filter((j) => j.warehouseId === warehouseId && j.status === 'GENERATED');
    if (ok.length === 0) throw new NotFoundError('Generated label job');
    return ok;
  }

  async get(caller: Caller, id: string) {
    return this.view(await this.mustPrintJob(caller, id, 'inventory.view'));
  }

  private async mustPrintJob(caller: Caller, id: string, key: string) {
    const p = await this.repo.printJob(id);
    if (p === null) throw new NotFoundError('Print job');
    await this.deps.warehousesService.requireVisible(caller, p.warehouseId, key);
    return p;
  }

  private view(p: Omit<PrintJobRow, 'codes'> & { codes?: string[] }) {
    return {
      id: p.id,
      printNo: p.printNo,
      warehouseId: p.warehouseId,
      labelJobId: p.labelJobId,
      receiptId: p.receiptId,
      format: p.format,
      printerId: p.printerId,
      total: p.total,
      sent: p.sent,
      printed: p.printed,
      progressLabel: `${p.printed} of ${p.total}`,
      status: p.status,
      error: p.error,
      reprintOf: p.reprintOf,
      reason: p.reason,
      createdBy: p.createdBy,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      version: p.version,
      ...(p.codes === undefined ? {} : { codes: p.codes }),
    };
  }

  /** PDF / ZPL of a print job, from label `from` (resume after a paper-out). */
  async file(caller: Caller, id: string, format: 'pdf' | 'zpl' | undefined, from = 0) {
    const p = await this.mustPrintJob(caller, id, 'inventory.view');
    const codes = p.codes.slice(from);
    const faces = await this.faces(codes);
    const s = (await this.settings(caller, p.warehouseId)).print;
    const f = format ?? (p.format === 'ZPL' ? 'zpl' : 'pdf');
    if (f === 'zpl') return { type: 'text/plain; charset=utf-8', name: `${p.printNo}.zpl`, body: R.renderZpl(faces, s) };
    return { type: 'application/pdf', name: `${p.printNo}.pdf`, body: await renderLabelsPdf(faces, s, p.printNo) };
  }

  private async faces(codes: readonly string[]): Promise<R.LabelFace[]> {
    const [parents, units] = await Promise.all([this.repo.labels(codes), this.deps.stockUnits.byCodes(codes)]);
    const byCode = new Map<string, { parent: LabelRow } | { unit: UnitLabelRow }>();
    for (const p of parents) byCode.set(p.code, { parent: p });
    for (const u of units) byCode.set(u.qrCode, { unit: u });
    const ordered = codes.map((c) => byCode.get(c)).filter((x) => x !== undefined);
    const rows = await this.deps.labelsService.labelRows(ordered);
    return rows.map((r) => ({
      code: r.code,
      level: r.level,
      sku: r.sku,
      name: r.name,
      batchNo: r.batchNo,
      expiry: r.expiryDate === null ? null : new Date(`${r.expiryDate}T00:00:00.000Z`),
      qty: r.qtyPerLabel,
      uom: r.uom,
      gs1: r.gs1,
    }));
  }

  /** Client-reported progress (monotonic): printed codes → PRINTED; error → FAILED (e.g. PAPER_OUT). */
  async progress(caller: Caller, id: string, input: { sent: number; printed: number; error?: string | null }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const p = await this.repo.lockPrintJob(tx, id);
      if (p === null) throw new NotFoundError('Print job');
      await this.deps.warehousesService.requireVisible(caller, p.warehouseId, 'labels.manage');
      if (p.status === 'DONE' || p.status === 'CANCELLED') throw conflict('PRINT_JOB_CLOSED', `${p.printNo} is ${p.status}`);
      if (input.printed > input.sent || input.sent > p.total || input.sent < p.sent || input.printed < p.printed)
        throw new ValidationError([{ path: 'body', message: `need ${p.printed} ≤ printed ≤ sent ≤ ${p.total}, sent ≥ ${p.sent}` }]);
      const newly = p.codes.slice(p.printed, input.printed);
      await this.repo.setPrinted(tx, newly);
      await this.deps.stockUnits.setPrinted(tx, newly);
      const error = input.error ?? null;
      const status = error !== null ? 'FAILED' : input.printed === p.total ? 'DONE' : 'PRINTING';
      await this.repo.updatePrintJob(tx, id, { sent: input.sent, printed: input.printed, error, status });
      if (status !== p.status && status !== 'PRINTING')
        await this.deps.auditService.record(tx, actorOf(caller), {
          action: status === 'DONE' ? 'labels.print_job_done' : 'labels.print_job_failed',
          targetType: 'label_print_job',
          targetId: id,
          after: { printed: input.printed, total: p.total, error },
        });
      return { ...p, sent: input.sent, printed: input.printed, error, status: status as typeof p.status };
    });
    return this.view({ ...row, codes: undefined });
  }

  /** FAILED → PRINTING; the client prints `file?from=<printed>` again. */
  async retry(caller: Caller, id: string) {
    await this.deps.runInTransaction(async (tx) => {
      const p = await this.repo.lockPrintJob(tx, id);
      if (p === null) throw new NotFoundError('Print job');
      await this.deps.warehousesService.requireVisible(caller, p.warehouseId, 'labels.manage');
      if (p.status !== 'FAILED') throw conflict('PRINT_JOB_NOT_FAILED', `${p.printNo} is ${p.status}`);
      await this.repo.updatePrintJob(tx, id, { status: 'PRINTING', error: null });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'labels.print_job_retried', targetType: 'label_print_job', targetId: id });
    });
    return this.get(caller, id);
  }

  // ── print log (02.64) ──

  async log(caller: Caller, q: { warehouseId?: string; from?: string; to?: string; reprints?: boolean; labelJobId?: string; cursor?: string; limit: number }) {
    if (q.warehouseId !== undefined) await this.deps.warehousesService.requireVisible(caller, q.warehouseId, 'inventory.view');
    const r = istRange(q.from, q.to, true) as { from: Date; to: Date };
    const c = decodeCursor(q.cursor);
    const rows = await this.repo.printLog(caller.access.scope('inventory.view'), {
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      from: r.from,
      to: r.to,
      ...(q.reprints === undefined ? {} : { reprints: q.reprints }),
      ...(q.labelJobId === undefined ? {} : { labelJobId: q.labelJobId }),
      ...(c === null ? {} : { after: [String(c[0]), String(c[1])] as [string, string] }),
      limit: q.limit,
    });
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    return {
      items: items.map((p) => this.view(p)),
      nextCursor: rows.length > q.limit && last !== undefined ? encodeCursor([last.createdAt.toISOString(), last.id]) : null,
      limit: q.limit,
    };
  }

  async kpis(caller: Caller, q: { warehouseId?: string; from?: string; to?: string }) {
    if (q.warehouseId !== undefined) await this.deps.warehousesService.requireVisible(caller, q.warehouseId, 'inventory.view');
    const r = istRange(q.from, q.to, true) as { from: Date; to: Date };
    const scope = caller.access.scope('inventory.view');
    const [p, s] = await Promise.all([
      this.repo.printKpis(scope, q.warehouseId, r.from, r.to),
      this.repo.scanKpis(scope, q.warehouseId, r.from, r.to),
    ]);
    return { ...p, ...s };
  }

  async logCsv(caller: Caller, q: { warehouseId?: string; from: string; to: string }): Promise<string> {
    const out = ['print_no,created_at,format,printer,total,sent,printed,status,error,reprint,reason'];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const page = await this.log(caller, { ...q, limit: 1000, ...(cursor === undefined ? {} : { cursor }) });
      for (const p of page.items)
        out.push(
          [p.printNo, p.createdAt, p.format, p.printerId, p.total, p.sent, p.printed, p.status, p.error, p.reprintOf !== null, p.reason]
            .map((x) => csvCell(x))
            .join(','),
        );
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return out.join('\n');
  }
}
