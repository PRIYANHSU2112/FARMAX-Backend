import type { Tx } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type SuggestionRow = Prisma.VndReplenishmentGetPayload<object>;
export type SuggestionInput = Omit<Prisma.VndReplenishmentCreateManyInput, 'vendorId' | 'runDay'>;
export type ScheduleRow = Prisma.VndReportScheduleGetPayload<object>;
const EXPORT_HEAD = {
  id: true,
  vendorId: true,
  reportKey: true,
  format: true,
  params: true,
  status: true,
  requestedBy: true,
  scheduleId: true,
  fileName: true,
  rowCount: true,
  error: true,
  attempts: true,
  expiresAt: true,
  createdAt: true,
  finishedAt: true,
} as const;
export type ExportHead = Prisma.VndReportExportGetPayload<{ select: typeof EXPORT_HEAD }>;

/** The only place that touches vendor_replenishments, vendor_report_exports and vendor_report_schedules. */
export class InsightsRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  // ── replenishment ──

  suggestions(vendorId: string, q: { status: string; cursor?: string; limit: number }): Promise<SuggestionRow[]> {
    return this.db.vndReplenishment.findMany({
      where: { vendorId, status: q.status },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: q.limit + 1,
      ...(q.cursor === undefined ? {} : { cursor: { id: q.cursor }, skip: 1 }),
    });
  }

  suggestion(vendorId: string, id: string): Promise<SuggestionRow | null> {
    return this.db.vndReplenishment.findFirst({ where: { id, vendorId } });
  }

  /** OPEN → ACCEPTED / REJECTED; false when another request decided it first (one winner). */
  async decide(tx: Tx, vendorId: string, id: string, data: { status: 'ACCEPTED' | 'REJECTED'; decidedBy: string; rejectReason?: string }): Promise<boolean> {
    const r = await tx.vndReplenishment.updateMany({ where: { id, vendorId, status: 'OPEN' }, data: { ...data, decidedAt: new Date() } });
    return r.count === 1;
  }

  setQuotation(id: string, quotationId: string) {
    return this.db.vndReplenishment.update({ where: { id }, data: { quotationId } });
  }

  /** Undo a claim whose draft quotation could not be made. */
  reopen(id: string) {
    return this.db.vndReplenishment.updateMany({ where: { id, status: 'ACCEPTED', quotationId: null }, data: { status: 'OPEN', decidedBy: null, decidedAt: null } });
  }

  /** One nightly run of one vendor: older OPEN suggestions expire, today's are added (a re-run adds nothing twice). */
  saveRun(vendorId: string, runDay: Date, rows: readonly SuggestionInput[]) {
    return this.db.$transaction([
      this.db.vndReplenishment.updateMany({ where: { vendorId, status: 'OPEN', runDay: { lt: runDay } }, data: { status: 'EXPIRED' } }),
      this.db.vndReplenishment.createMany({ data: rows.map((r) => ({ ...r, vendorId, runDay })), skipDuplicates: true }),
    ]);
  }

  // ── exports ──

  createExport(data: { vendorId: string; reportKey: string; format: string; params: object; requestedBy: string | null; scheduleId?: string | null }) {
    return this.db.vndReportExport.create({ data, select: EXPORT_HEAD });
  }

  openExports(vendorId: string): Promise<number> {
    return this.db.vndReportExport.count({ where: { vendorId, status: { in: ['QUEUED', 'RUNNING'] } } });
  }

  exportHead(id: string, vendorId?: string): Promise<ExportHead | null> {
    return this.db.vndReportExport.findFirst({ where: { id, ...(vendorId === undefined ? {} : { vendorId }) }, select: EXPORT_HEAD });
  }

  exportFile(vendorId: string, id: string) {
    return this.db.vndReportExport.findFirst({ where: { id, vendorId }, select: { status: true, reportKey: true, body: true, fileName: true, mime: true, expiresAt: true } });
  }

  /** QUEUED (or a RUNNING one left by a crash) → RUNNING, at most 3 attempts; false = someone else has it or it is done. */
  async claimExport(id: string, staleBefore: Date): Promise<boolean> {
    const r = await this.db.vndReportExport.updateMany({
      where: { id, attempts: { lt: 3 }, OR: [{ status: 'QUEUED' }, { status: 'RUNNING', startedAt: { lt: staleBefore } }] },
      data: { status: 'RUNNING', startedAt: new Date(), attempts: { increment: 1 } },
    });
    return r.count === 1;
  }

  finishExport(id: string, data: { fileName: string; mime: string; body: Uint8Array<ArrayBuffer>; rowCount: number; expiresAt: Date }) {
    return this.db.vndReportExport.update({ where: { id }, data: { ...data, status: 'READY', error: null, finishedAt: new Date() }, select: { id: true } });
  }

  failExport(id: string, error: string, final: boolean) {
    return this.db.vndReportExport.update({ where: { id }, data: { status: final ? 'FAILED' : 'QUEUED', error: error.slice(0, 300), ...(final ? { finishedAt: new Date() } : {}) }, select: { id: true } });
  }

  /** Last READY export per report of one vendor. */
  async lastRuns(vendorId: string): Promise<Map<string, Date>> {
    const rows = await this.db.vndReportExport.groupBy({ by: ['reportKey'], where: { vendorId, status: { in: ['READY', 'EXPIRED'] } }, _max: { finishedAt: true } });
    return new Map(rows.flatMap((r) => (r._max.finishedAt === null ? [] : [[r.reportKey, r._max.finishedAt] as const])));
  }

  /** Jobs the queue lost (QUEUED for 2 min) or a crashed worker left RUNNING (10 min). */
  stuckExports(queuedBefore: Date, runningBefore: Date) {
    return this.db.vndReportExport.findMany({
      where: { attempts: { lt: 3 }, OR: [{ status: 'QUEUED', createdAt: { lt: queuedBefore } }, { status: 'RUNNING', startedAt: { lt: runningBefore } }] },
      orderBy: { createdAt: 'asc' },
      take: 50,
      select: { id: true },
    });
  }

  /** Expired files: the bytes go, the row stays (last run date). */
  expireExports(now: Date) {
    return this.db.vndReportExport.updateMany({ where: { status: 'READY', expiresAt: { lt: now } }, data: { status: 'EXPIRED', body: null } });
  }

  // ── schedules ──

  schedules(vendorId: string): Promise<ScheduleRow[]> {
    return this.db.vndReportSchedule.findMany({ where: { vendorId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 50 });
  }

  schedule(vendorId: string, id: string): Promise<ScheduleRow | null> {
    return this.db.vndReportSchedule.findFirst({ where: { id, vendorId } });
  }

  countSchedules(vendorId: string): Promise<number> {
    return this.db.vndReportSchedule.count({ where: { vendorId } });
  }

  createSchedule(tx: Tx, data: Prisma.VndReportScheduleUncheckedCreateInput) {
    return tx.vndReportSchedule.create({ data });
  }

  /** Optimistic update (version); null when it changed or is gone. */
  async updateSchedule(tx: Tx, vendorId: string, id: string, version: number, data: Prisma.VndReportScheduleUpdateManyMutationInput): Promise<ScheduleRow | null> {
    const r = await tx.vndReportSchedule.updateMany({ where: { id, vendorId, version }, data: { ...data, version: { increment: 1 } } });
    return r.count === 1 ? tx.vndReportSchedule.findUnique({ where: { id } }) : null;
  }

  async deleteSchedule(tx: Tx, vendorId: string, id: string): Promise<boolean> {
    const r = await tx.vndReportSchedule.deleteMany({ where: { id, vendorId } });
    return r.count === 1;
  }

  dueSchedules(now: Date): Promise<ScheduleRow[]> {
    return this.db.vndReportSchedule.findMany({ where: { nextRunAt: { lte: now } }, orderBy: { nextRunAt: 'asc' }, take: 100 });
  }

  /** Move a due schedule to its next run (version guard: one sweeper wins). */
  async advance(id: string, version: number, nextRunAt: Date, lastRunAt: Date): Promise<boolean> {
    const r = await this.db.vndReportSchedule.updateMany({ where: { id, version }, data: { nextRunAt, lastRunAt, version: { increment: 1 } } });
    return r.count === 1;
  }
}
