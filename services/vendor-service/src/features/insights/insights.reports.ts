import { ForbiddenError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import { istAt, istDay } from '../../adapters/clock.js';
import { renderDocPdf } from '../../adapters/doc-pdf.js';
import { emitVendorEvent } from '../../adapters/events.js';
import { type Cell, workbook } from '../../adapters/xlsx.js';
import type { VendorCaller } from '../../middleware/guards.js';
import { conflict, found } from '../../shared/helpers.js';
import type { ExportHead, ScheduleRow } from './insights.repository.js';
import { EXPORT_MAX_ROWS, EXPORT_TTL_MS, type Frequency, addDays, companyDomain, disallowedRecipients, nextRunAt, periodOf } from './insights.rules.js';

type Period = 'MONTH' | 'RANGE' | 'NONE';
interface ReportDef {
  key: string;
  name: string;
  description: string;
  /** Vendor permission needed on top of vendor_portal.reports. */
  permission: string;
  period: Period;
}

/** The reports vendor-service owns (#101). Stock, expiry, leads and ads exports live on their own screens. */
export const REPORTS: readonly ReportDef[] = [
  { key: 'sales-by-sku', name: 'Sales by SKU', description: 'Units sold, orders and sales value per pack (your price, incl. GST; returns netted)', permission: 'vendor_finance.view', period: 'RANGE' },
  { key: 'settlement-statement', name: 'Settlement statement', description: 'Opening, sales, credit notes, deductions, payouts and closing for one month, with sales by product', permission: 'vendor_finance.view', period: 'MONTH' },
  { key: 'payouts', name: 'Payout runs', description: 'Daily payout runs: orders, gross, deductions, net, status and UTR', permission: 'vendor_finance.view', period: 'RANGE' },
  { key: 'deductions', name: 'Deductions', description: 'Ads, storage and other amounts taken from payouts in one month', permission: 'vendor_finance.view', period: 'MONTH' },
  { key: 'quotations', name: 'Quotations and POs', description: 'Your quotations with status, value and the PO request each became (latest 1,000)', permission: 'vendor_portal.procurement', period: 'NONE' },
  { key: 'scorecard', name: 'Scorecard', description: 'The latest monthly scorecard: seven measures with target and six-month trend', permission: 'vendor_portal.view', period: 'NONE' },
];

const FORMATS = ['XLSX', 'PDF'] as const;
type Format = (typeof FORMATS)[number];
const MIME: Record<Format, string> = { XLSX: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', PDF: 'application/pdf' };
const MAX_OPEN = 5;
const MAX_SCHEDULES = 20;
const RANGE_MAX_DAYS = 366;
const FREQ_LABEL: Record<string, string> = { DAILY: 'Daily', WEEKLY: 'Weekly', MONTHLY: 'Monthly' };

interface Params {
  from?: string;
  to?: string;
  month?: string;
}
interface Doc {
  title: string;
  subtitle: string;
  facts: [string, string | number | null][];
  columns: { label: string; width: number; align?: 'left' | 'right' }[];
  rows: Cell[][];
}

const num = (v: string | number | null | undefined): number | null => (v === null || v === undefined || v === '' ? null : Number(v));
const vendorActor = (vc: VendorCaller) => ({ userId: vc.userId, ip: vc.ip, requestId: vc.requestId });

const exportView = (e: ExportHead) => ({
  jobId: e.id,
  reportKey: e.reportKey,
  format: e.format,
  status: e.status === 'EXPIRED' ? 'FAILED' : e.status,
  downloadUrl: e.status === 'READY' ? `/v1/vendor/reports/exports/${e.id}/download` : null,
  expiresAt: e.status === 'READY' ? e.expiresAt : null,
  error: e.status === 'EXPIRED' ? 'This file has expired (files are kept 24 hours); export it again' : e.status === 'FAILED' ? 'The report could not be made; try again' : null,
  rowCount: e.rowCount,
  params: e.params,
  createdAt: e.createdAt,
});

const scheduleView = (s: ScheduleRow) => ({
  scheduleId: s.id,
  reportKey: s.reportKey,
  reportName: REPORTS.find((r) => r.key === s.reportKey)?.name ?? s.reportKey,
  frequency: s.frequency,
  format: s.format,
  recipients: s.recipients,
  bounced: s.bounced,
  nextRunAt: s.nextRunAt,
  lastRunAt: s.lastRunAt,
  version: s.version,
});

/**
 * D-79 P10 reports (#101–107). An export is a background job (BullMQ, the 15-minute sweeper is the
 * net); the file stays in Postgres for 24 hours and is only streamed through the authenticated,
 * vendor- and permission-checked download route (never a storage URL). Schedules make the same
 * export at 07:00 IST and tell the recipients that are portal users (in-app + email) to download it.
 */
export class ReportsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'insightsRepository'
      | 'settlementSales'
      | 'settlementVendor'
      | 'quotationsService'
      | 'scorecardService'
      | 'catalogueService'
      | 'teamService'
      | 'profilesService'
      | 'jobsRuntime'
      | 'runInTransaction'
      | 'auditService'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.insightsRepository;
  }

  private def(vc: VendorCaller, key: string): ReportDef {
    const d = REPORTS.find((r) => r.key === key);
    if (d === undefined) throw new NotFoundError('Report');
    if (!vc.has(d.permission)) throw new ForbiddenError('You do not have access to this report');
    return d;
  }

  /** #101 reports this user may run, with the schedule frequency and the last run. */
  async catalogue(vc: VendorCaller) {
    const [last, schedules] = await Promise.all([this.repo.lastRuns(vc.vendorId), this.repo.schedules(vc.vendorId)]);
    return REPORTS.filter((r) => vc.has(r.permission)).map((r) => {
      const freq = [...new Set(schedules.filter((s) => s.reportKey === r.key).map((s) => FREQ_LABEL[s.frequency] ?? s.frequency))];
      return { reportKey: r.key, name: r.name, description: r.description, frequency: freq.length === 0 ? 'On demand' : freq.join(', '), lastRunAt: last.get(r.key) ?? null, formats: [...FORMATS], period: r.period };
    });
  }

  /** The period an export covers; defaults: last full month (MONTH) / last 30 days (RANGE). */
  private params(d: ReportDef, body: Params, frequency: Frequency | 'ON_DEMAND'): Params {
    const today = istDay();
    if (d.period === 'NONE') return {};
    if (d.period === 'MONTH') {
      const month = body.month ?? periodOf(frequency === 'ON_DEMAND' ? 'MONTHLY' : frequency, today).month;
      if (month > today.slice(0, 7)) throw new ValidationError([{ path: 'month', message: 'must not be in the future' }]);
      return { month };
    }
    const def = periodOf(frequency === 'ON_DEMAND' ? 'ON_DEMAND' : frequency, today);
    const from = body.from ?? def.from;
    // `to` is inclusive for callers and kept exclusive here.
    const to = body.to === undefined ? def.to : addDays(body.to, 1);
    if (from >= to) throw new ValidationError([{ path: 'to', message: 'must be after from' }]);
    if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > RANGE_MAX_DAYS) throw new ValidationError([{ path: 'from', message: `the range is at most ${String(RANGE_MAX_DAYS)} days` }]);
    return { from, to };
  }

  /** #102 queue an export (≤ 5 running per vendor). */
  async export(vc: VendorCaller, key: string, body: Params & { format: Format }) {
    const d = this.def(vc, key);
    const params = this.params(d, body, 'ON_DEMAND');
    if ((await this.repo.openExports(vc.vendorId)) >= MAX_OPEN) throw conflict('TOO_MANY_EXPORTS', `At most ${String(MAX_OPEN)} exports can run at once; wait for one to finish`);
    const e = await this.repo.createExport({ vendorId: vc.vendorId, reportKey: key, format: body.format, params, requestedBy: vc.userId });
    await this.deps.runInTransaction((tx) => this.deps.auditService.record(tx, vendorActor(vc), { action: 'report.export_requested', targetType: 'report_export', targetId: e.id, after: { vendorId: vc.vendorId, reportKey: key, format: body.format, ...params } }));
    await this.deps.jobsRuntime.schedule({ name: 'report-export', data: { exportId: e.id } }, new Date(), e.id);
    return exportView(e);
  }

  /** #103 status (+ download link while the file is kept). */
  async status(vc: VendorCaller, id: string) {
    const e = found(await this.repo.exportHead(id, vc.vendorId), 'Export');
    this.def(vc, e.reportKey);
    return exportView(e);
  }

  /** The file, streamed (READY and not expired; the report's permission is checked again). */
  async download(vc: VendorCaller, id: string): Promise<{ body: Buffer; mime: string; fileName: string }> {
    const f = found(await this.repo.exportFile(vc.vendorId, id), 'Export');
    this.def(vc, f.reportKey);
    if (f.status === 'EXPIRED' || (f.expiresAt !== null && f.expiresAt < new Date())) throw conflict('EXPORT_EXPIRED', 'This file has expired (files are kept 24 hours); export it again');
    if (f.status !== 'READY' || f.body === null) throw conflict('EXPORT_NOT_READY', 'The file is not ready yet');
    return { body: Buffer.from(f.body), mime: f.mime ?? 'application/octet-stream', fileName: f.fileName ?? 'farmx-report' };
  }

  // ── job ──

  /** Build and store one export; a failure is retried twice (sweeper), then FAILED. */
  async run(id: string): Promise<void> {
    if (!(await this.repo.claimExport(id, new Date(Date.now() - 10 * 60_000)))) return;
    const e = await this.repo.exportHead(id);
    if (e === null) return;
    try {
      const doc = await this.build(e.vendorId, e.reportKey, e.params as Params);
      const format = e.format as Format;
      const stamp = istDay();
      const file =
        format === 'XLSX'
          ? workbook([{ name: doc.title.slice(0, 31).replace(/[[\]:*?/\\]/g, ' '), rows: [doc.columns.map((c) => c.label), ...doc.rows] }])
          : await renderDocPdf({ kicker: 'FarmX vendor portal', title: doc.title, subtitle: doc.subtitle, facts: doc.facts, columns: doc.columns, rows: doc.rows, at: new Date() });
      await this.repo.finishExport(id, {
        fileName: `farmx-${e.reportKey}-${stamp}.${format === 'XLSX' ? 'xlsx' : 'pdf'}`,
        mime: MIME[format],
        body: new Uint8Array(file),
        rowCount: doc.rows.length,
        expiresAt: new Date(Date.now() + EXPORT_TTL_MS),
      });
      await this.notifyReady(e, doc.title);
    } catch (err) {
      this.deps.logger.error({ err, exportId: id, reportKey: e.reportKey }, 'report export failed');
      await this.repo.failExport(id, err instanceof Error ? err.message : 'failed', e.attempts + 1 >= 3);
    }
  }

  /** "Your report is ready": the requester, or a schedule's recipients that are portal users. No data in the message. */
  private async notifyReady(e: ExportHead, title: string): Promise<void> {
    let userIds: string[] = e.requestedBy === null ? [] : [e.requestedBy];
    if (e.scheduleId !== null) {
      const s = await this.repo.schedule(e.vendorId, e.scheduleId);
      const members = await this.deps.teamService.members(e.vendorId).catch(() => []);
      const wanted = new Set((s?.recipients ?? []).map((r) => r.toLowerCase()));
      userIds = members.filter((m) => wanted.has(m.email)).map((m) => m.userId);
    }
    if (userIds.length === 0) return;
    const d = REPORTS.find((r) => r.key === e.reportKey);
    await this.deps.runInTransaction((tx) =>
      emitVendorEvent(
        tx,
        'vendor.notice.v1',
        {
          vendorId: e.vendorId,
          kind: 'report',
          permission: d?.permission ?? 'vendor_portal.reports',
          ref: e.id,
          key: `report.ready:${e.id}`,
          userIds: userIds.slice(0, 100),
          vars: { title: `${title} is ready`, body: 'Open Reports in the vendor portal to download it. The file is kept for 24 hours.', link: '/reports', high: 0 },
        },
        e.id,
      ),
    );
  }

  private async names(vendorId: string): Promise<Map<string, { name: string; pack: string }>> {
    try {
      return new Map((await this.deps.catalogueService.suppliedItems(vendorId)).map((i) => [i.variantId, i]));
    } catch {
      return new Map();
    }
  }

  /** The rows of one report (≤ 10,000). */
  private async build(vendorId: string, key: string, p: Params): Promise<Doc> {
    const sv = this.deps.settlementVendor;
    switch (key) {
      case 'sales-by-sku': {
        const [rows, names] = await Promise.all([this.deps.settlementSales.salesBySku(vendorId, istAt(p.from ?? istDay(), '00:00'), istAt(p.to ?? istDay(), '00:00')), this.names(vendorId)]);
        const body = rows.map((r) => [names.get(r.variantId)?.name ?? r.variantId, names.get(r.variantId)?.pack ?? '', r.units, r.orders, Number(r.grossPaise) / 100]);
        return {
          title: 'Sales by SKU',
          subtitle: `${p.from ?? ''} to ${addDays(p.to ?? istDay(), -1)} (IST)`,
          facts: [['Packs', body.length], ['Units', rows.reduce((n, r) => n + r.units, 0)], ['Sales value (Rs)', (rows.reduce((n, r) => n + Number(r.grossPaise), 0) / 100).toFixed(2)]],
          columns: [{ label: 'Item', width: 200 }, { label: 'Pack', width: 90 }, { label: 'Units', width: 70, align: 'right' }, { label: 'Orders', width: 60, align: 'right' }, { label: 'Sales value (Rs)', width: 100, align: 'right' }],
          rows: body,
        };
      }
      case 'settlement-statement': {
        const s = await sv.statement(vendorId, p.month ?? istDay().slice(0, 7));
        return {
          title: 'Settlement statement',
          subtitle: `Month ${s.month}`,
          facts: [['Opening (Rs)', s.opening], ['Sales', s.sales], ['Credit notes', s.reversals], ['Deductions', s.deductions], ['Payouts', s.payouts], ['Closing', s.closing]],
          columns: [{ label: 'Product', width: 380 }, { label: 'Sales (Rs)', width: 140, align: 'right' }],
          rows: s.byProduct.map((b) => [b.product, num(b.sales)]),
        };
      }
      case 'payouts': {
        const out: Cell[][] = [];
        let cursor: string | undefined;
        do {
          const page = await sv.runs(vendorId, { from: p.from, to: p.to === undefined ? undefined : addDays(p.to, -1), limit: 100, ...(cursor === undefined ? {} : { cursor }) });
          for (const r of page.items) out.push([r.runNo, r.runDate, r.orders, r.units, num(r.gross), num(r.deductions), num(r.net), r.status, r.utr]);
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined && out.length < EXPORT_MAX_ROWS);
        return {
          title: 'Payout runs',
          subtitle: `${p.from ?? ''} to ${addDays(p.to ?? istDay(), -1)} (IST)`,
          facts: [['Runs', out.length], ['Net (Rs)', out.reduce((n, r) => n + Number(r[6] ?? 0), 0).toFixed(2)]],
          columns: [{ label: 'Run', width: 70 }, { label: 'Date', width: 60 }, { label: 'Orders', width: 45, align: 'right' }, { label: 'Units', width: 45, align: 'right' }, { label: 'Gross', width: 65, align: 'right' }, { label: 'Deduct.', width: 55, align: 'right' }, { label: 'Net', width: 65, align: 'right' }, { label: 'Status', width: 55 }, { label: 'UTR', width: 63 }],
          rows: out.slice(0, EXPORT_MAX_ROWS),
        };
      }
      case 'deductions': {
        const rows = await sv.deductions(vendorId, p.month ?? istDay().slice(0, 7));
        return {
          title: 'Deductions',
          subtitle: `Month ${p.month ?? ''}`,
          facts: [['Deductions', rows.length], ['Total (Rs)', rows.reduce((n, r) => n + Number(r.amount), 0).toFixed(2)]],
          columns: [{ label: 'No.', width: 70 }, { label: 'What', width: 150 }, { label: 'Reason', width: 150 }, { label: 'Amount (Rs)', width: 70, align: 'right' }, { label: 'Status', width: 80 }],
          rows: rows.map((r) => [r.dedNo, r.label, r.reason, num(r.amount), r.status]),
        };
      }
      case 'quotations': {
        const out: Cell[][] = [];
        let cursor: string | undefined;
        do {
          const page = await this.deps.quotationsService.list({ vendorId, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
          for (const q of page.items) out.push([q.number, q.source, q.status, q.lineCount, num(q.value), q.validUntil, q.createdAt.toISOString().slice(0, 10), q.poRequestNo]);
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined && out.length < 1_000);
        return {
          title: 'Quotations and POs',
          subtitle: `As of ${istDay()} (IST)`,
          facts: [['Quotations', out.length]],
          columns: [{ label: 'Number', width: 75 }, { label: 'Source', width: 60 }, { label: 'Status', width: 75 }, { label: 'Lines', width: 40, align: 'right' }, { label: 'Value (Rs)', width: 70, align: 'right' }, { label: 'Valid until', width: 65 }, { label: 'Created', width: 65 }, { label: 'PO request', width: 73 }],
          rows: out.slice(0, 1_000),
        };
      }
      case 'scorecard': {
        const s = await this.deps.scorecardService.vendorScorecard({ userId: '', vendorId, ip: null, requestId: 'report', has: () => false });
        return {
          title: 'Scorecard',
          subtitle: s.period === null ? 'No scorecard yet' : `Latest month: ${s.period}`,
          facts: [['Score', s.score], ['Grade', s.grade]],
          columns: [{ label: 'Measure', width: 180 }, { label: 'Value', width: 60, align: 'right' }, { label: 'Target', width: 60, align: 'right' }, { label: 'Unit', width: 50 }, { label: 'Six-month trend (oldest first)', width: 173 }],
          rows: s.measures.map((m) => [m.label, m.value, m.target, m.unit, m.trend.map((t) => (t === null ? '–' : String(t))).join(' · ')]),
        };
      }
      default:
        throw new Error(`unknown report ${key}`);
    }
  }

  // ── schedules ──

  /** Recipients must be this vendor's portal users or at its company email domain (not free mail). */
  private async checkRecipients(vendorId: string, recipients: readonly string[]): Promise<string[]> {
    const clean = [...new Set(recipients.map((r) => r.trim().toLowerCase()))];
    const [members, profile] = await Promise.all([this.deps.teamService.members(vendorId), this.deps.profilesService.require(vendorId)]);
    const bad = disallowedRecipients(clean, new Set(members.map((m) => m.email)), companyDomain(profile.email));
    if (bad.length > 0) throw new ValidationError(bad.map((b) => ({ path: 'recipients', message: `${b} is not a portal user of your company or at your company email domain` })));
    return clean;
  }

  /** #104 */
  async schedules(vc: VendorCaller) {
    return (await this.repo.schedules(vc.vendorId)).filter((s) => REPORTS.some((r) => r.key === s.reportKey && vc.has(r.permission))).map(scheduleView);
  }

  /** #105 at most 20 per vendor; first run at the next 07:00 IST slot of the frequency. */
  async createSchedule(vc: VendorCaller, body: { reportKey: string; frequency: Frequency; format: Format; recipients: string[] }) {
    this.def(vc, body.reportKey);
    if ((await this.repo.countSchedules(vc.vendorId)) >= MAX_SCHEDULES) throw conflict('TOO_MANY_SCHEDULES', `At most ${String(MAX_SCHEDULES)} scheduled reports per vendor`);
    const recipients = await this.checkRecipients(vc.vendorId, body.recipients);
    const s = await this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.createSchedule(tx, { vendorId: vc.vendorId, reportKey: body.reportKey, frequency: body.frequency, format: body.format, recipients, nextRunAt: nextRunAt(body.frequency), createdBy: vc.userId });
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'report.schedule_created', targetType: 'report_schedule', targetId: row.id, after: { vendorId: vc.vendorId, reportKey: body.reportKey, frequency: body.frequency, recipients: recipients.length } });
      return row;
    });
    return scheduleView(s);
  }

  /** #106 (optimistic: `expectedVersion` when given). */
  async updateSchedule(vc: VendorCaller, id: string, body: { reportKey?: string; frequency?: Frequency; format?: Format; recipients?: string[]; expectedVersion?: number }) {
    const cur = found(await this.repo.schedule(vc.vendorId, id), 'Schedule');
    this.def(vc, cur.reportKey);
    if (body.reportKey !== undefined) this.def(vc, body.reportKey);
    const recipients = body.recipients === undefined ? undefined : await this.checkRecipients(vc.vendorId, body.recipients);
    const frequency = body.frequency ?? (cur.frequency as Frequency);
    const s = await this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.updateSchedule(tx, vc.vendorId, id, body.expectedVersion ?? cur.version, {
        ...(body.reportKey === undefined ? {} : { reportKey: body.reportKey }),
        ...(body.format === undefined ? {} : { format: body.format }),
        ...(recipients === undefined ? {} : { recipients, bounced: [] }),
        ...(body.frequency === undefined || body.frequency === cur.frequency ? {} : { frequency, nextRunAt: nextRunAt(frequency) }),
      });
      if (row === null) throw conflict('STALE_VERSION', 'This schedule changed; reload and try again');
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'report.schedule_updated', targetType: 'report_schedule', targetId: id, after: { vendorId: vc.vendorId, reportKey: row.reportKey, frequency: row.frequency, recipients: row.recipients.length } });
      return row;
    });
    return scheduleView(s);
  }

  /** #107 */
  async deleteSchedule(vc: VendorCaller, id: string) {
    const cur = found(await this.repo.schedule(vc.vendorId, id), 'Schedule');
    this.def(vc, cur.reportKey);
    await this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.deleteSchedule(tx, vc.vendorId, id))) throw new NotFoundError('Schedule');
      await this.deps.auditService.record(tx, vendorActor(vc), { action: 'report.schedule_deleted', targetType: 'report_schedule', targetId: id, after: { vendorId: vc.vendorId, reportKey: cur.reportKey } });
    });
    return { scheduleId: id, deleted: true };
  }

  /** Sweeper (every 15 min): due schedules → exports, lost / crashed exports → run again, expired files dropped. */
  async sweep(now: Date = new Date()): Promise<void> {
    for (const s of await this.repo.dueSchedules(now)) {
      try {
        if (!(await this.repo.advance(s.id, s.version, nextRunAt(s.frequency as Frequency, now), now))) continue;
        const d = REPORTS.find((r) => r.key === s.reportKey);
        if (d === undefined) continue;
        const e = await this.repo.createExport({ vendorId: s.vendorId, reportKey: s.reportKey, format: s.format, params: this.params(d, {}, s.frequency as Frequency), requestedBy: null, scheduleId: s.id });
        await this.deps.jobsRuntime.schedule({ name: 'report-export', data: { exportId: e.id } }, now, e.id);
      } catch (err) {
        this.deps.logger.error({ err, scheduleId: s.id }, 'scheduled report not started');
      }
    }
    for (const e of await this.repo.stuckExports(new Date(now.getTime() - 2 * 60_000), new Date(now.getTime() - 10 * 60_000))) await this.run(e.id);
    await this.repo.expireExports(now);
  }
}
