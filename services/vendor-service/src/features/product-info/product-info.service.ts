import { createHash } from 'node:crypto';

import { NotFoundError, ValidationError } from '@farmx/common/errors';
import { type Tx, toPage } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitVendorEvent } from '../../adapters/events.js';
import type { Caller, VendorCaller } from '../../middleware/guards.js';
import { type ActorRef, actorOf, atVersion, conflict, found } from '../../shared/helpers.js';

import type { InfoRow, UploadQuery, UploadRow } from './product-info.repository.js';
import { type Category, MAX_FILE_BYTES, cleanValues, rowsOf, validateRow } from './product-info.rules.js';
import { SheetError, readCsv, readXlsx } from './product-info.sheet.js';

const vendorActor = (vc: VendorCaller): ActorRef => ({ userId: vc.userId, ip: vc.ip, requestId: vc.requestId });
const UNDECIDED = ['GOOD', 'WAITING'];
/** Field errors as plain JSON objects (Prisma Json columns). */
const asJson = (errors: readonly { field: string; message: string }[]) => errors.map((e) => ({ field: e.field, message: e.message }));

/** Vendor view of a row: GOOD / WAITING from validation, APPROVED / REJECTED by FarmX. */
const rowView = (r: InfoRow) => ({
  rowId: r.id,
  rowNo: r.rowNo,
  product: (r.values as Record<string, string>).product_name ?? '',
  state: r.state,
  values: r.values as Record<string, string>,
  errors: r.errors as { field: string; message: string }[],
  decisionNote: r.decisionNote,
  decidedAt: r.decidedAt,
  version: r.version,
});

/**
 * D-79 P5 product information (#42–46). The vendor sends product facts as CSV / XLSX; a job parses
 * and validates every row (price columns are never read). Staff approve good rows by hand; the
 * catalogue team then builds or matches the listing in product-service (manual, user rule).
 */
export class ProductInfoService {
  constructor(
    private readonly deps: Pick<Cradle, 'productInfoRepository' | 'runInTransaction' | 'auditService' | 'tasksService' | 'jobsRuntime' | 'profilesRepository' | 'vendorMaster' | 'teamService' | 'logger'>,
  ) {}

  private get repo() {
    return this.deps.productInfoRepository;
  }

  /** The vendor's approved categories with names (all categories when the profile lists none yet). */
  private async categories(vendorId: string): Promise<Category[]> {
    const all = (await this.deps.vendorMaster.categories()).map((c) => ({ id: c.code, name: c.label }));
    const mine = (await this.deps.profilesRepository.find(vendorId))?.categoryIds ?? [];
    return mine.length === 0 ? all : all.filter((c) => mine.includes(c.id));
  }

  private uploadView(u: UploadRow, names?: Map<string, string>) {
    return {
      uploadId: u.id,
      fileName: u.fileName,
      format: u.format,
      uploadedAt: u.createdAt,
      uploadedBy: names?.get(u.uploadedBy) ?? 'Team member',
      status: u.status,
      failReason: u.failReason,
      ignoredColumns: u.ignoredColumns,
      rowsTotal: u.rowsTotal,
      rowsGood: u.rowsGood + u.rowsApproved,
      rowsWaiting: u.rowsWaiting,
      rowsApproved: u.rowsApproved,
      rowsRejected: u.rowsRejected,
      version: u.version,
    };
  }

  // ── vendor ──

  /** #43: JSON { fileName, content (base64) }. Answers VALIDATING; the job fills the rows within seconds. */
  async upload(vc: VendorCaller, body: { fileName: string; content: string }) {
    const bytes = Buffer.from(body.content, 'base64');
    if (bytes.length === 0) throw new ValidationError([{ path: 'content', message: 'The file is empty' }]);
    if (bytes.length > MAX_FILE_BYTES) throw new ValidationError([{ path: 'content', message: 'The file must be at most 2 MB' }]);
    const xlsx = /\.xlsx$/i.test(body.fileName);
    if (!xlsx && !/\.csv$/i.test(body.fileName)) throw new ValidationError([{ path: 'fileName', message: 'Upload the template as .xlsx or .csv' }]);
    if (xlsx && bytes.readUInt32LE(0) !== 0x04034b50) throw new ValidationError([{ path: 'content', message: 'This is not an XLSX file' }]);
    const u = await this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.createUpload(tx, {
        vendorId: vc.vendorId,
        fileName: body.fileName.slice(0, 200),
        format: xlsx ? 'XLSX' : 'CSV',
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
        raw: bytes,
        uploadedBy: vc.userId,
      });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'product_info.uploaded', targetType: 'product_info', targetId: row.id, after: { fileName: row.fileName, sha256: row.sha256, size: row.size } });
      return row;
    });
    await this.deps.jobsRuntime.schedule({ name: 'product-info-parse', data: { uploadId: u.id } }, new Date(), u.id);
    return this.uploadView(u, await this.deps.teamService.nameMap(vc.vendorId));
  }

  /** #44 newest first. */
  async list(vc: VendorCaller, q: { cursor?: string; limit: number }) {
    const page = toPage(await this.repo.uploads({ vendorId: vc.vendorId, ...q }), q.limit);
    const names = await this.deps.teamService.nameMap(vc.vendorId);
    return { ...page, items: page.items.map((u) => this.uploadView(u, names)) };
  }

  /** #45 with every row (at most 2000). Another vendor's upload → 404. */
  async get(vc: VendorCaller, id: string) {
    const u = found(await this.repo.upload(id, vc.vendorId), 'Upload');
    return { ...this.uploadView(u, await this.deps.teamService.nameMap(vc.vendorId)), rows: (await this.repo.rows(id)).map(rowView) };
  }

  /** #46: new values for a GOOD / WAITING row, validated again. Rows FarmX decided are final (409 ROW_DECIDED). */
  async fixRow(vc: VendorCaller, uploadId: string, rowId: string, values: Record<string, unknown>) {
    const categories = await this.categories(vc.vendorId);
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.lockRow(tx, rowId);
      if (row?.uploadId !== uploadId || row.vendorId !== vc.vendorId) throw new NotFoundError('Row');
      if (!UNDECIDED.includes(row.state)) throw conflict('ROW_DECIDED', 'FarmX has already decided this row');
      const next = { ...(row.values as Record<string, string>), ...cleanValues(values) };
      const errors = validateRow(next, categories);
      const updated = await this.repo.updateRow(tx, rowId, { values: next, errors: asJson(errors), state: errors.length === 0 ? 'GOOD' : 'WAITING' });
      await this.repo.lockUpload(tx, uploadId);
      await this.repo.updateUpload(tx, uploadId, await this.repo.recount(tx, uploadId));
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'product_info.row_fixed', targetType: 'product_info', targetId: rowId, before: { values: row.values }, after: { values: next, state: updated.state } });
      return rowView(updated);
    });
  }

  // ── job ──

  /** Parse + validate a VALIDATING upload (job, or the sweeper). A bad file ends FAILED with the reason; bytes are dropped. */
  async parse(uploadId: string): Promise<void> {
    const pending = await this.repo.upload(uploadId);
    if (pending?.status !== 'VALIDATING') return;
    const categories = await this.categories(pending.vendorId);
    await this.deps.runInTransaction(async (tx) => {
      const u = await this.repo.claimForParse(tx, uploadId);
      if (u === null) return;
      const raw = u.raw;
      if (raw === null) return;
      let parsed: ReturnType<typeof rowsOf>;
      try {
        parsed = rowsOf(u.format === 'XLSX' ? readXlsx(Buffer.from(raw)) : readCsv(Buffer.from(raw)));
      } catch (err) {
        if (!(err instanceof SheetError)) throw err;
        parsed = { error: err.message };
      }
      if ('error' in parsed) {
        await this.repo.updateUpload(tx, u.id, { status: 'FAILED', failReason: parsed.error, raw: null, parsedAt: new Date() });
        await this.notice(tx, u.vendorId, u.id, 'failed', 'Product file could not be read', parsed.error);
        return;
      }
      const rows = parsed.rows.map((r) => {
        const errors = validateRow(r.values, categories);
        return { uploadId: u.id, vendorId: u.vendorId, rowNo: r.rowNo, values: r.values, errors: asJson(errors), state: errors.length === 0 ? 'GOOD' : 'WAITING' };
      });
      await this.repo.insertRows(tx, rows);
      const good = rows.filter((r) => r.state === 'GOOD').length;
      await this.repo.updateUpload(tx, u.id, {
        status: 'DONE',
        raw: null,
        parsedAt: new Date(),
        ignoredColumns: parsed.ignored,
        rowsTotal: rows.length,
        rowsGood: good,
        rowsWaiting: rows.length - good,
      });
      if (good > 0)
        await this.deps.tasksService.open(tx, {
          kind: 'PRODUCT_INFO_REVIEW',
          vendorId: u.vendorId,
          refId: u.id,
          dedupeKey: `product-info:${u.id}`,
          title: `Review ${String(good)} product row(s) of ${u.fileName}`,
          payload: { uploadId: u.id, good, waiting: rows.length - good },
          dueOn: null,
        });
      await this.notice(
        tx,
        u.vendorId,
        u.id,
        'checked',
        `${u.fileName}: ${String(good)} good, ${String(rows.length - good)} waiting`,
        rows.length === good ? 'Every row is good. FarmX reviews them next.' : 'Fix the waiting rows in Product information; good rows go to FarmX for review.',
      );
    });
  }

  /** Sweeper net: uploads still VALIDATING after 2 minutes (job lost or jobs off). */
  async parseStuck(): Promise<void> {
    for (const id of await this.repo.stuck(new Date(Date.now() - 120_000)))
      await this.parse(id).catch((err: unknown) => {
        this.deps.logger.warn({ err, uploadId: id }, 'product-info parse failed; will retry');
      });
  }

  private notice(tx: Tx, vendorId: string, ref: string, kind: string, title: string, body: string) {
    return emitVendorEvent(
      tx,
      'vendor.notice.v1',
      { vendorId, kind: `product_info_${kind}`, permission: 'vendor_portal.manage', ref, key: `product-info:${ref}:${kind}:${String(Date.now())}`, vars: { title, body: body.slice(0, 500), link: `/product-info?upload=${ref}`, high: 0 } },
      ref,
    );
  }

  // ── staff ──

  async adminList(q: UploadQuery) {
    return toPage(await this.repo.uploads(q), q.limit);
  }

  async adminGet(id: string) {
    const u = found(await this.repo.upload(id), 'Upload');
    return { ...u, rows: (await this.repo.rows(id)).map((r) => ({ ...rowView(r), id: r.id, uploadId: r.uploadId, decidedBy: r.decidedBy, variantId: r.variantId })) };
  }

  /** Approve one GOOD row (optionally the variant it was built as / matched to). */
  async approveRow(caller: Caller, rowId: string, body: { expectedVersion: number; reason: string; variantId?: string | null }) {
    return this.decide(caller, rowId, body.expectedVersion, ['GOOD'], { state: 'APPROVED', variantId: body.variantId ?? null }, body.reason);
  }

  /** Reject a GOOD or WAITING row with the reason the vendor reads. */
  async rejectRow(caller: Caller, rowId: string, body: { expectedVersion: number; reason: string }) {
    return this.decide(caller, rowId, body.expectedVersion, UNDECIDED, { state: 'REJECTED' }, body.reason);
  }

  private async decide(caller: Caller, rowId: string, expected: number, from: readonly string[], change: { state: string; variantId?: string | null }, reason: string) {
    return this.deps.runInTransaction(async (tx) => {
      const row = atVersion(await this.repo.lockRow(tx, rowId), expected, 'Row');
      if (!from.includes(row.state)) throw conflict('BAD_STATUS', `Not allowed while ${row.state}`, { status: row.state });
      const updated = await this.repo.updateRow(tx, rowId, { ...change, decidedBy: caller.userId, decidedAt: new Date(), decisionNote: reason });
      await this.repo.lockUpload(tx, row.uploadId);
      const counts = await this.repo.recount(tx, row.uploadId);
      await this.repo.updateUpload(tx, row.uploadId, counts);
      if (counts.rowsGood === 0) await this.deps.tasksService.closeByKey(tx, `product-info:${row.uploadId}`, caller.userId, 'Every good row decided');
      await this.deps.auditService.record(tx, actorOf(caller), { action: `product_info.row_${change.state.toLowerCase()}`, targetType: 'product_info', targetId: rowId, before: { state: row.state }, after: change, reason });
      const product = (row.values as Record<string, string>).product_name ?? `row ${String(row.rowNo)}`;
      await this.notice(tx, row.vendorId, row.uploadId, change.state === 'APPROVED' ? 'approved' : 'rejected', `${product}: ${change.state === 'APPROVED' ? 'approved' : 'not accepted'}`, reason);
      return { ...rowView(updated), id: updated.id, uploadId: updated.uploadId, decidedBy: updated.decidedBy, variantId: updated.variantId };
    });
  }

  /** Approve every GOOD row of an upload in one step (one notice). */
  async approveGood(caller: Caller, uploadId: string, body: { expectedVersion: number; reason: string }) {
    return this.deps.runInTransaction(async (tx) => {
      const u = atVersion(await this.repo.lockUpload(tx, uploadId), body.expectedVersion, 'Upload');
      if (u.status !== 'DONE') throw conflict('BAD_STATUS', `Not allowed while ${u.status}`, { status: u.status });
      const approved = await this.repo.approveGood(tx, uploadId, caller.userId, body.reason);
      if (approved === 0) throw conflict('NOTHING_TO_APPROVE', 'No good rows wait for a decision');
      const updated = await this.repo.updateUpload(tx, uploadId, await this.repo.recount(tx, uploadId));
      await this.deps.tasksService.closeByKey(tx, `product-info:${uploadId}`, caller.userId, body.reason);
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'product_info.rows_approved', targetType: 'product_info', targetId: uploadId, after: { approved }, reason: body.reason });
      await this.notice(tx, u.vendorId, uploadId, 'approved', `${u.fileName}: ${String(approved)} row(s) approved`, 'FarmX builds the listings from these rows and sets the prices.');
      return { ...updated, approved };
    });
  }
}
