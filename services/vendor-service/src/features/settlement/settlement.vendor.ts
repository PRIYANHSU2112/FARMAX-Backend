import { NotFoundError, ValidationError } from '@farmx/common/errors';
import { toPage } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istAt, istDay, toDateColumn } from '../../adapters/clock.js';
import type { Page, TaxInvoiceRow } from './settlement.repository.js';
import { assertVendor, found } from './settlement.shared.js';
import { renderStatementPdf, statementOf } from './settlement.statements.js';

/** Paise → rupees string with 2 decimals (the portal's Decimal); null stays null. */
export const inr = (paise: bigint | number): string => (Number(paise) / 100).toFixed(2);

/** Run status as the vendor sees it (no maker-checker detail). */
export const RUN_STATUS: Record<string, 'SCHEDULED' | 'PROCESSING' | 'PAID' | 'HELD' | 'FAILED'> = {
  DRAFT: 'SCHEDULED',
  PENDING_APPROVAL: 'SCHEDULED',
  PENDING_DUAL: 'SCHEDULED',
  APPROVED: 'PROCESSING',
  ON_HOLD: 'HELD',
  PAID: 'PAID',
  REJECTED: 'FAILED',
};

const DEDUCTION_LABEL: Record<string, string> = {
  WRITE_OFF: 'Write-off',
  STORAGE: 'Storage charges',
  RTV_FREIGHT: 'Return freight',
  DEBIT_NOTE: 'Debit note',
  REVERSAL: 'Payout reversal',
  OTHER: 'Other',
};

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const nextMonth = (m: string) => {
  const [y, mo] = m.split('-').map(Number) as [number, number];
  return mo === 12 ? `${String(y + 1)}-01` : `${String(y)}-${String(mo + 1).padStart(2, '0')}`;
};
/** IST month bounds [start, end). */
export const monthBounds = (month: string) => ({
  start: istAt(`${month}-01`, '00:00'),
  end: istAt(`${nextMonth(month)}-01`, '00:00'),
});
const STATEMENT_DOC = /^statement-(\d{4}-(?:0[1-9]|1[0-2]))$/;

/**
 * D-79 vendor portal settlements (#79–#86): read-only views of one vendor's own money, built from
 * the D-77 ledger. Every query takes the caller's vendorId; another vendor's id answers 404.
 * D-84: the GST part waits for the vendor's invoice; TDS as the run deducted it. TCS is always null.
 */
export class SettlementVendor {
  constructor(
    private readonly deps: Pick<Cradle, 'settlementRepository' | 'warehouseClient' | 'mediaFiles'>,
  ) {}

  private get repo() {
    return this.deps.settlementRepository;
  }

  async summary(vendorId: string) {
    const month = istDay().slice(0, 7);
    const [s, next, payee, change] = await Promise.all([
      this.repo.vendorSummary(vendorId, monthBounds(month).start),
      this.repo.nextRun(vendorId),
      this.repo.payee(vendorId),
      this.repo.lastPayeeChange(vendorId, 'PENDING'),
    ]);
    return {
      month,
      settled: inr(s.settled),
      pending: inr(s.unclaimed + s.scheduled),
      notDue: inr(s.notDue),
      inTransit: inr(s.inTransit),
      creditNotes: inr(s.reversals),
      deductions: inr(s.deductions),
      gstHeld: inr(s.gstHeld),
      account:
        payee === null ? null : { accountMasked: `XXXX${payee.last4}`, ifsc: payee.ifsc },
      accountChange:
        change === null
          ? null
          : { accountMasked: `XXXX${change.last4}`, askedAt: change.createdAt.toISOString() },
      nextPayout:
        next === null
          ? null
          : {
              date: fromDateColumn(next.runDate),
              amount: inr(next.netPaise),
              rail: null,
              accountMasked: payee === null ? null : `XXXX${payee.last4}`,
              ifsc: payee?.ifsc ?? null,
            },
    };
  }

  async runs(vendorId: string, q: Page & { status?: string; from?: string; to?: string }) {
    const status =
      q.status === undefined
        ? undefined
        : Object.entries(RUN_STATUS)
            .filter(([, v]) => v === q.status)
            .map(([k]) => k);
    const rows = await this.repo.runs(
      {
        vendorId,
        status,
        from: q.from === undefined ? undefined : toDateColumn(q.from),
        to: q.to === undefined ? undefined : toDateColumn(q.to),
      },
      q,
    );
    const p = toPage(rows, q.limit);
    const ids = p.items.map((r) => r.id);
    const [counts, payments] = await Promise.all([
      this.repo.runCounts(ids),
      this.repo.paymentsOf(ids),
    ]);
    const count = new Map(counts.map((c) => [c.runId, c]));
    const utr = new Map(payments.map((p) => [p.runId, p.utr]));
    const back = new Set((await this.repo.returnsOf(ids, 'APPROVED')).map((x) => x.runId));
    return {
      ...p,
      items: p.items.map((r) => ({
        runId: r.id,
        runNo: r.runNo,
        runDate: fromDateColumn(r.runDate),
        orders: count.get(r.id)?.orders ?? 0,
        units: count.get(r.id)?.units ?? 0,
        gross: inr(r.grossPaise + r.gstPaise),
        gstHeld: inr(r.gstHeldPaise),
        gstReleased: inr(r.gstReleasedPaise),
        deductions: inr(r.deductionsPaise),
        tds: inr(r.tdsPaise),
        tcs: null,
        net: inr(r.netPaise),
        rail: null,
        status: RUN_STATUS[r.status] ?? 'SCHEDULED',
        /** The bank sent the last payment back; FarmX pays this run again. */
        returned: r.status !== 'PAID' && back.has(r.id),
        utr: r.status === 'PAID' ? (utr.get(r.id) ?? null) : null,
        heldReason: r.status === 'ON_HOLD' ? r.holdReason : null,
        paidAt: r.paidAt?.toISOString() ?? null,
      })),
    };
  }

  async run(vendorId: string, id: string) {
    const r = await this.repo.run(id);
    if (r?.vendorId !== vendorId) throw new NotFoundError('Payout run');
    const [[counts], payments, returns] = await Promise.all([
      this.repo.runCounts([id]),
      this.repo.paymentsOf([id]),
      this.repo.returnsOf([id], 'APPROVED'),
    ]);
    const paid = r.status === 'PAID' ? payments.at(-1) : undefined;
    const money = [
      ...payments.map((p) => ({
        at: p.paidAt.toISOString(),
        status: 'PAID',
        note: `UTR ${p.utr}`,
      })),
      ...returns.map((x) => ({
        at: x.returnedAt.toISOString(),
        status: 'RETURNED',
        note: 'Your bank returned the payment; FarmX pays it again',
      })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    // Status steps from the run's own timestamps (staff notes are internal and never shown).
    const timeline = [
      { at: r.createdAt.toISOString(), status: 'SCHEDULED', note: null as string | null },
      ...(r.approvedAt === null
        ? []
        : [{ at: r.approvedAt.toISOString(), status: 'PROCESSING', note: null }]),
      ...(r.status === 'ON_HOLD'
        ? [{ at: r.updatedAt.toISOString(), status: 'HELD', note: r.holdReason }]
        : []),
      ...(r.rejectedAt === null
        ? []
        : [
            {
              at: r.rejectedAt.toISOString(),
              status: 'FAILED',
              note: 'Not paid in this run; the amounts move to the next run',
            },
          ]),
      ...money,
    ];
    return {
      runId: r.id,
      runNo: r.runNo,
      runDate: fromDateColumn(r.runDate),
      orders: counts?.orders ?? 0,
      units: counts?.units ?? 0,
      gross: inr(r.grossPaise + r.gstPaise),
      gstHeld: inr(r.gstHeldPaise),
      gstReleased: inr(r.gstReleasedPaise),
      deductions: inr(r.deductionsPaise),
      tds: inr(r.tdsPaise),
      tcs: null,
      net: inr(r.netPaise),
      rail: null,
      status: RUN_STATUS[r.status] ?? 'SCHEDULED',
      returned: r.status !== 'PAID' && returns.length > 0,
      utr: paid?.utr ?? null,
      heldReason: r.status === 'ON_HOLD' ? r.holdReason : null,
      paidAt: r.paidAt?.toISOString() ?? null,
      timeline,
    };
  }

  async statement(vendorId: string, month: string) {
    if (!MONTH.test(month) || month > istDay().slice(0, 7))
      throw new ValidationError([
        { path: 'month', message: 'must be a YYYY-MM month, not in the future' },
      ]);
    const { start, end } = monthBounds(month);
    const { totals: t, byProduct } = await this.repo.monthLedger(vendorId, start, end);
    const z = 0n;
    const payouts = (t?.payouts ?? z) - (t?.returned ?? z);
    const opening =
      (t?.before ?? z) -
      (t?.dedBefore ?? z) -
      (t?.tdsBefore ?? z) -
      ((t?.paidBefore ?? z) - (t?.returnedBefore ?? z));
    const closing =
      opening +
      (t?.sales ?? z) -
      (t?.reversals ?? z) -
      (t?.deductions ?? z) -
      (t?.tds ?? z) -
      payouts;
    return {
      statementId: `statement-${month}`,
      month,
      opening: inr(opening),
      sales: inr(t?.sales ?? z),
      reversals: inr(t?.reversals ?? z),
      deductions: inr(t?.deductions ?? z),
      tds: inr(t?.tds ?? z),
      tcs: null,
      payouts: inr(payouts),
      closing: inr(closing),
      byProduct: byProduct.map((p) => ({
        product: p.product ?? 'Unnamed product',
        sales: inr(p.sales),
      })),
      creditNoteId: null,
      gstDocumentId: null,
    };
  }

  async deductions(vendorId: string, month: string) {
    if (!MONTH.test(month))
      throw new ValidationError([{ path: 'month', message: 'must be a YYYY-MM month' }]);
    const { start, end } = monthBounds(month);
    const rows = await this.repo.vendorDeductions(vendorId, start, end);
    return rows.map((d) => ({
      deductionId: d.id,
      dedNo: d.dedNo,
      type: d.kind === 'STORAGE' ? 'STORAGE' : 'OTHER',
      label: `${DEDUCTION_LABEL[d.kind] ?? 'Other'}${d.sourceNo === null ? '' : ` · ${d.sourceNo}`}`,
      reason: d.reason,
      amount: inr(d.amountPaise),
      gst: null,
      status: d.status,
      at: (d.appliedAt ?? d.createdAt).toISOString(),
      documentId: null,
    }));
  }

  /**
   * #86: `statement-YYYY-MM` (the month as a PDF), a staff-issued statement id, or a tax invoice id
   * (its uploaded file). Streamed through here: a storage URL never reaches the client.
   */
  async document(
    vendorId: string,
    id: string,
  ): Promise<{ name: string; mime: string; body: Buffer }> {
    const month = STATEMENT_DOC.exec(id)?.[1];
    if (month !== undefined) {
      if (month > istDay().slice(0, 7)) throw new NotFoundError('Document');
      const { start, end } = monthBounds(month);
      const vendor = await assertVendor(this.deps.warehouseClient, vendorId);
      const { lines, totals } = statementOf(vendor, await this.repo.ledger(vendorId, start, end));
      const lastDay = new Date(end.getTime() - 86_400_000 + 5.5 * 3_600_000)
        .toISOString()
        .slice(0, 10);
      const body = await renderStatementPdf({
        stmtNo: `VST-${month}`,
        vendorId,
        fromDay: toDateColumn(`${month}-01`),
        toDay: toDateColumn(lastDay),
        createdAt: new Date(),
        totals: totals as never,
        lines: lines as never,
      });
      return { name: `farmx-statement-${month}.pdf`, mime: 'application/pdf', body };
    }
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundError('Document');
    const stmt = await this.repo.vendorStatement(vendorId, id);
    if (stmt !== null)
      return {
        name: `${stmt.stmtNo}.pdf`,
        mime: 'application/pdf',
        body: await renderStatementPdf(stmt),
      };
    const inv = found(await this.repo.vendorInvoice(vendorId, id), 'Document');
    const file = await this.deps.mediaFiles.read(inv.fileKey);
    return { name: inv.fileName ?? inv.invNo, mime: file.mime, body: file.body };
  }
}

/** A tax invoice as the vendor sees it (bill numbers resolved by the caller). */
export const invoiceView = (i: TaxInvoiceRow, billNos: ReadonlyMap<string, string>) => ({
  invoiceId: i.id,
  invNo: i.invNo,
  number: i.number,
  invoiceDate: fromDateColumn(i.invoiceDate),
  from: fromDateColumn(i.fromDay),
  to: fromDateColumn(i.toDay),
  units: i.units,
  amount: inr(i.amountPaise),
  fileName: i.fileName ?? i.invNo,
  uploadedAt: i.createdAt.toISOString(),
  status: i.status,
  mismatch: i.mismatch,
  /** Why FarmX finance sent it back. */
  note: i.status === 'REJECTED' ? i.resolveNote : null,
  billed: { units: i.soldUnits, amount: inr(i.soldPaise) },
  bills: i.billIds.map((id) => ({ billId: id, billNo: billNos.get(id) ?? id })),
});
