import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { ValidationError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';
import PDFDocument from 'pdfkit';

import { istAt, istDay } from '../../adapters/clock.js';
import type { Caller } from '../../middleware/guards.js';
import type { JsonValue, Page, SettlementRepository, StatementRow } from './settlement.repository.js';
import { actorOf, assertVendor, found, pageOf, plain } from './settlement.shared.js';

export interface StatementLine {
  at: string;
  type: string;
  ref: string | null;
  qty: number | null;
  grossPaise: number;
  commissionPaise: number;
  gstPaise: number;
  amountPaise: number;
  status: string | null;
  runId: string | null;
}
export interface StatementTotals {
  vendorCode: string | null;
  vendorName: string | null;
  payablesPaise: number;
  commissionPaise: number;
  gstPaise: number;
  deductionsPaise: number;
  /** D-84; missing in statements made before it. */
  tdsPaise?: number;
  netPaise: number;
  /** Payments less the ones the bank returned. */
  paidPaise: number;
  lines: number;
  /** More than 5 000 payables or deductions in the period: narrow the dates. */
  truncated: boolean;
}

const MAX_DAYS = 92;
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

type Ledger = Awaited<ReturnType<SettlementRepository['ledger']>>;

/** Lines and totals of a period from its ledger (staff statements and the vendor's month PDF). */
export function statementOf(vendor: { code: string | null; name: string | null }, { payables, deductions, payments, returns, tds }: Ledger): { lines: StatementLine[]; totals: StatementTotals } {
  const lines: StatementLine[] = [
    ...payables.map((p) => ({
      at: (p.accruedAt ?? p.createdAt).toISOString(),
      type: p.kind,
      ref: p.refNo,
      qty: p.qty,
      grossPaise: Number(p.grossPaise),
      commissionPaise: Number(p.commissionPaise),
      gstPaise: Number(p.gstPaise),
      amountPaise: Number(p.amountPaise),
      status: p.status,
      runId: p.runId,
    })),
    ...deductions.map((d) => ({
      at: (d.appliedAt ?? d.createdAt).toISOString(),
      type: `DEDUCTION_${d.kind}`,
      ref: d.sourceNo ?? d.dedNo,
      qty: null,
      grossPaise: 0,
      commissionPaise: 0,
      gstPaise: 0,
      amountPaise: -Number(d.amountPaise),
      status: d.status,
      runId: d.runId,
    })),
    ...payments.map((p) => ({
      at: p.paidAt.toISOString(),
      type: 'PAYMENT',
      ref: p.utr,
      qty: null,
      grossPaise: 0,
      commissionPaise: 0,
      gstPaise: 0,
      amountPaise: Number(p.amountPaise),
      status: null,
      runId: p.runId,
    })),
    ...returns.map((r) => ({
      at: r.returnedAt.toISOString(),
      type: 'PAYMENT_RETURNED',
      ref: r.returnNo,
      qty: null,
      grossPaise: 0,
      commissionPaise: 0,
      gstPaise: 0,
      amountPaise: -Number(r.amountPaise),
      status: null,
      runId: r.runId,
    })),
    ...tds.map((t) => ({
      at: t.at.toISOString(),
      type: 'TDS',
      ref: t.runNo,
      qty: null,
      grossPaise: 0,
      commissionPaise: 0,
      gstPaise: 0,
      amountPaise: -Number(t.amountPaise),
      status: null,
      runId: t.runId,
    })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const add = (rows: readonly { amountPaise: bigint }[]) => rows.reduce((s, r) => s + Number(r.amountPaise), 0);
  const payablesPaise = add(payables);
  const deductionsPaise = add(deductions);
  const tdsPaise = add(tds);
  const totals: StatementTotals = {
    vendorCode: vendor.code,
    vendorName: vendor.name,
    payablesPaise,
    commissionPaise: payables.reduce((s, p) => s + Number(p.commissionPaise), 0),
    gstPaise: payables.reduce((s, p) => s + Number(p.gstPaise), 0),
    deductionsPaise,
    tdsPaise,
    netPaise: payablesPaise - deductionsPaise - tdsPaise,
    paidPaise: add(payments) - add(returns),
    lines: lines.length,
    truncated: payables.length >= 5_000 || deductions.length >= 5_000,
  };
  return { lines, totals };
}

/** CSV cell: quote, double quotes, neutralise formula injection (= + - @ tab CR). */
const csvCell = (v: string | number | null): string => {
  if (v === null) return '';
  let s = typeof v === 'string' ? v : v.toString();
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
};

const require = createRequire(import.meta.url);
const FONT = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf'));
const FONT_BOLD = readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf'));
const rupees = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (paise: number) => `₹${rupees.format(paise / 100)}`;
const dayFmt = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });

/**
 * Vendor statements: an immutable snapshot (VST-, DB trigger) of the period's priced payables,
 * applied deductions and payments (IST days, at most 92), with PDF and CSV renderings of the
 * stored rows only (re-downloads never change).
 */
export class SettlementStatements {
  constructor(private readonly deps: Pick<Cradle, 'settlementRepository' | 'runInTransaction' | 'auditService' | 'warehouseClient'>) {}

  private get repo() {
    return this.deps.settlementRepository;
  }

  async list(q: Page & { vendorId?: string }) {
    const p = pageOf(await this.repo.statements({ vendorId: q.vendorId }, q), q.limit);
    return { ...p, items: p.items.map((i) => ({ ...i, totals: i.totals as unknown as StatementTotals })) };
  }

  async get(id: string) {
    const s = plain(found(await this.repo.statement(id), 'Statement'));
    return { ...s, totals: s.totals as unknown as StatementTotals, lines: s.lines as unknown as StatementLine[] };
  }

  async create(c: Caller, input: { vendorId: string; from: string; to: string }) {
    if (input.from > input.to) throw new ValidationError([{ path: 'from', message: 'must be on or before `to`' }]);
    if (input.to > istDay()) throw new ValidationError([{ path: 'to', message: 'must not be in the future' }]);
    if ((Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 >= MAX_DAYS)
      throw new ValidationError([{ path: 'to', message: `at most ${String(MAX_DAYS)} days` }]);
    const vendor = await assertVendor(this.deps.warehouseClient, input.vendorId);
    const { lines, totals } = statementOf(vendor, await this.repo.ledger(input.vendorId, istAt(input.from, '00:00'), istAt(nextDay(input.to), '00:00')));
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.repo.createStatement(tx, {
        stmtNo: await this.repo.nextNo(tx, 'VST'),
        vendorId: input.vendorId,
        fromDay: new Date(`${input.from}T00:00:00Z`),
        toDay: new Date(`${input.to}T00:00:00Z`),
        totals: totals as unknown as JsonValue,
        lines: lines as unknown as JsonValue,
        createdBy: c.userId,
      });
      await this.deps.auditService.record(tx, actorOf(c), { action: 'statement.create', targetType: 'statement', targetId: row.id, after: { stmtNo: row.stmtNo, ...totals } });
      return { ...plain(row), totals, lines };
    });
  }

  async csv(id: string): Promise<{ name: string; body: string }> {
    const s = found(await this.repo.statement(id), 'Statement');
    const head = ['at', 'type', 'ref', 'qty', 'grossPaise', 'commissionPaise', 'gstPaise', 'amountPaise', 'status', 'runId'];
    const rows = (s.lines as unknown as StatementLine[]).map((l) =>
      [l.at, l.type, l.ref, l.qty, l.grossPaise, l.commissionPaise, l.gstPaise, l.amountPaise, l.status, l.runId].map(csvCell).join(','),
    );
    return { name: `${s.stmtNo}.csv`, body: [head.join(','), ...rows].join('\n') };
  }

  async pdf(id: string): Promise<{ name: string; body: Buffer }> {
    const s = found(await this.repo.statement(id), 'Statement');
    return { name: `${s.stmtNo}.pdf`, body: await renderStatementPdf(s) };
  }
}

const M = 36;
const WIDTH = 595.28 - 2 * M;
const BOTTOM = 841.89 - M - 20;

/** A4 statement from the stored row only (deterministic: PDF dates are the creation time). */
export function renderStatementPdf(s: Pick<StatementRow, 'stmtNo' | 'vendorId' | 'fromDay' | 'toDay' | 'createdAt' | 'totals' | 'lines'>): Promise<Buffer> {
  const t = s.totals as unknown as StatementTotals;
  const lines = s.lines as unknown as StatementLine[];
  const pdf = new PDFDocument({
    size: 'A4',
    margin: M,
    info: { Title: `Vendor statement ${s.stmtNo}`, Creator: 'FarmX', Producer: 'FarmX', CreationDate: s.createdAt, ModDate: s.createdAt },
  });
  pdf.registerFont('body', FONT);
  pdf.registerFont('bold', FONT_BOLD);
  const chunks: Buffer[] = [];
  pdf.on('data', (c: Buffer) => {
    chunks.push(c);
  });
  const done = new Promise<Buffer>((resolve, reject) => {
    pdf.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    pdf.on('error', reject);
  });
  const day = (d: Date) => dayFmt.format(d);
  pdf.font('bold').fontSize(16).fillColor('#1f2937').text('VENDOR STATEMENT', M, M);
  pdf.font('body').fontSize(9).fillColor('#6b7280');
  pdf.text(`No. ${s.stmtNo} · ${day(s.fromDay)} – ${day(s.toDay)} · Issued ${day(s.createdAt)}`);
  pdf.text(`Vendor ${t.vendorName ?? s.vendorId}${t.vendorCode === null ? '' : ` (${t.vendorCode})`}`);
  pdf.moveDown();
  const total = (label: string, paise: number) => {
    const y = pdf.y;
    pdf.font('body').fontSize(9).fillColor('#1f2937').text(label, M, y, { width: WIDTH - 140 });
    pdf.text(money(paise), M + WIDTH - 140, y, { width: 140, align: 'right' });
  };
  total('Payables (after commission, with GST)', t.payablesPaise);
  total('of which commission', t.commissionPaise);
  total('of which GST', t.gstPaise);
  total('Deductions', -t.deductionsPaise);
  if (t.tdsPaise) total('TDS', -t.tdsPaise);
  total('Net', t.netPaise);
  total('Paid in the period', t.paidPaise);
  pdf.moveDown();
  const cols = [
    { w: 80, k: 'Date' },
    { w: 110, k: 'Type' },
    { w: 120, k: 'Reference' },
    { w: 40, k: 'Qty' },
    { w: WIDTH - 350, k: 'Amount' },
  ];
  const row = (cells: string[], bold = false) => {
    if (pdf.y > BOTTOM) pdf.addPage();
    const y = pdf.y;
    let x = M;
    pdf.font(bold ? 'bold' : 'body').fontSize(8).fillColor('#1f2937');
    cells.forEach((c, i) => {
      const col = cols[i] ?? { w: 60 };
      pdf.text(c, x, y, { width: col.w, align: i >= 3 ? 'right' : 'left', lineBreak: false, ellipsis: true });
      x += col.w;
    });
    pdf.y = y + 13;
  };
  row(
    cols.map((c) => c.k),
    true,
  );
  for (const l of lines) row([day(new Date(l.at)), l.type, l.ref ?? '—', l.qty === null ? '' : String(l.qty), money(l.amountPaise)]);
  if (t.truncated) row(['', 'More lines than fit: narrow the dates', '', '', '']);
  pdf.end();
  return done;
}
