import { ValidationError } from '@farmx/common/errors';
import { type Tx, advisoryXactLock, isUniqueViolation, toPage } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { istAt, istDay, toDateColumn } from '../../adapters/clock.js';
import { emitVendorEvent } from '../../adapters/events.js';
import type { Caller, VendorCaller } from '../../middleware/guards.js';
import type { Page, TaxInvoiceRow } from './settlement.repository.js';
import { actorOf, atVersion, conflict, found, inStatus, plain } from './settlement.shared.js';
import { inr, invoiceView } from './settlement.vendor.js';

export interface InvoiceInput {
  number: string;
  invoiceDate: string;
  from: string;
  to: string;
  units: number;
  amountPaise: number;
  receipt: string;
}

const MAX_DAYS = 92;
const UNPAID = ['DRAFT', 'PENDING_APPROVAL', 'PENDING_DUAL', 'APPROVED'];
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const money = (paise: bigint) => `₹${inr(paise)}`;

/**
 * Invoice vs what FarmX recorded as sold in the period: units must be equal and the total within
 * the tolerance. Sales still waiting for a price keep the invoice CHECKING (no hold: the gap is
 * FarmX's, not the vendor's). Exported for unit tests.
 */
export function compareInvoice(
  inv: { units: number; amountPaise: bigint },
  sold: { units: number; paise: bigint; unpriced: number },
  tolerancePaise: number,
): { status: 'CHECKING' | 'MATCHED' | 'MISMATCH'; mismatch: string | null } {
  if (sold.unpriced > 0) return { status: 'CHECKING', mismatch: `${String(sold.unpriced)} sale(s) in this period are not priced yet; FarmX checks again once they are` };
  const gaps: string[] = [];
  if (inv.units !== sold.units) gaps.push(`${String(inv.units)} units invoiced, ${String(sold.units)} sold`);
  const diff = inv.amountPaise - sold.paise;
  if ((diff < 0n ? -diff : diff) > BigInt(tolerancePaise)) gaps.push(`${money(inv.amountPaise)} invoiced, ${money(sold.paise)} due for the sales`);
  return gaps.length === 0 ? { status: 'MATCHED', mismatch: null } : { status: 'MISMATCH', mismatch: gaps.join('; ') };
}

/**
 * D-79 vendor tax invoices (#84, #85, admin mismatch queue). A mismatch holds only that vendor's
 * UNPAID runs holding the period's sales and its period sales not in a run yet; later daily runs
 * keep running (they take ACCRUED payables only, so nothing is paid twice). Runs already paid get a
 * recovery task (manual deduction). Staff resolve and release by hand; nothing auto-releases.
 */
export class SettlementInvoices {
  constructor(
    private readonly deps: Pick<Cradle, 'settlementRepository' | 'runInTransaction' | 'auditService' | 'tasksService' | 'mediaFiles' | 'config' | 'logger'>,
  ) {}

  private get repo() {
    return this.deps.settlementRepository;
  }

  private async views(rows: readonly TaxInvoiceRow[]) {
    const runs = await this.repo.runNos([...new Set(rows.flatMap((r) => r.heldRunIds))]);
    const nos = new Map(runs.map((r) => [r.id, r.runNo]));
    return rows.map((r) => invoiceView(r, nos));
  }

  async vendorList(vendorId: string, q: Page) {
    const p = toPage(await this.repo.invoices({ vendorId }, q), q.limit);
    return { ...p, items: await this.views(p.items) };
  }

  async upload(vc: VendorCaller, input: InvoiceInput) {
    const today = istDay();
    if (input.from > input.to) throw new ValidationError([{ path: 'from', message: 'must be on or before `to`' }]);
    if (input.to > today) throw new ValidationError([{ path: 'to', message: 'must not be in the future' }]);
    if (input.invoiceDate > today) throw new ValidationError([{ path: 'invoiceDate', message: 'must not be in the future' }]);
    if ((Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 >= MAX_DAYS) throw new ValidationError([{ path: 'to', message: `at most ${String(MAX_DAYS)} days` }]);
    const file = this.deps.mediaFiles.verify(input.receipt, vc.userId, 'receipt', 'vendor_document');
    const number = input.number.trim().toUpperCase();
    const from = istAt(input.from, '00:00');
    const to = istAt(nextDay(input.to), '00:00');
    try {
      const row = await this.deps.runInTransaction(async (tx) => {
        // Two uploads of one vendor check one after the other (holds see each other's rows).
        await advisoryXactLock(tx, `vendor-invoice:${vc.vendorId}`);
        const sold = await this.repo.soldIn(tx, vc.vendorId, from, to);
        const verdict = compareInvoice({ units: input.units, amountPaise: BigInt(input.amountPaise) }, sold, this.deps.config.SETTLEMENT_INVOICE_TOLERANCE_PAISE);
        const invNo = await this.repo.nextNo(tx, 'VIN');
        const { holdNote, heldRunIds, paidRunIds, heldPayables } = await this.hold(tx, vc.vendorId, `Invoice ${number} (${invNo})`, from, to, verdict);
        const inv = await this.repo.createInvoice(tx, {
          invNo,
          vendorId: vc.vendorId,
          number,
          invoiceDate: toDateColumn(input.invoiceDate),
          fromDay: toDateColumn(input.from),
          toDay: toDateColumn(input.to),
          units: input.units,
          amountPaise: BigInt(input.amountPaise),
          fileKey: file.key,
          fileName: file.fileName,
          fileSha256: file.sha256,
          status: verdict.status,
          soldUnits: sold.units,
          soldPaise: sold.paise,
          unpriced: sold.unpriced,
          mismatch: verdict.mismatch,
          holdNote,
          heldRunIds,
          heldPayables,
          paidRunIds,
          uploadedBy: vc.userId,
          checkedAt: new Date(),
        });
        await this.deps.auditService.record(tx, { userId: vc.userId, ip: vc.ip, requestId: vc.requestId }, {
          action: 'invoice.upload',
          targetType: 'tax_invoice',
          targetId: inv.id,
          after: { invNo, status: inv.status, units: inv.units, amountPaise: inv.amountPaise.toString(), soldUnits: sold.units, soldPaise: sold.paise.toString(), heldRuns: heldRunIds.length, heldPayables, paidRuns: paidRunIds.length },
        });
        if (holdNote !== null) await this.afterHold(tx, inv);
        await emitVendorEvent(tx, 'vendor.notice.v1', this.notice(inv), inv.id);
        return inv;
      });
      const [view] = await this.views([row]);
      return view;
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('DUPLICATE_INVOICE', 'This invoice number is already uploaded');
      throw err;
    }
  }

  /** D-79 P4 scorecard: invoices that matched the sales vs those checked (RESOLVED = was a mismatch). */
  async matchCounts(vendorId: string, from: Date, to: Date): Promise<{ matched: number; checked: number }> {
    const c = await this.deps.settlementRepository.invoiceStatusCounts(vendorId, from, to);
    const matched = c.MATCHED ?? 0;
    return { matched, checked: matched + (c.MISMATCH ?? 0) + (c.RESOLVED ?? 0) };
  }

  // ── staff ──

  async list(q: Page & { status?: string; vendorId?: string }) {
    const rows = await this.repo.invoices({ vendorId: q.vendorId, status: q.status === undefined ? undefined : [q.status] }, q);
    const p = toPage(rows, q.limit);
    return { ...p, items: p.items.map((r) => ({ ...plain(r), fileKey: undefined })) };
  }

  async get(id: string) {
    const r = found(await this.repo.invoice(id), 'Tax invoice');
    const [view] = await this.views([r]);
    return { ...plain(r), fileKey: undefined, heldRunNos: view?.heldRuns ?? [] };
  }

  async file(id: string) {
    const r = found(await this.repo.invoice(id), 'Tax invoice');
    const f = await this.deps.mediaFiles.read(r.fileKey);
    return { name: r.fileName ?? r.invNo, ...f };
  }

  /** CHECKING → compare again once the period's sales are priced (a mismatch then holds, as on upload). */
  recheck(c: Caller, id: string, input: { expectedVersion: number }) {
    return this.deps.runInTransaction(async (tx) => {
      const before = inStatus(atVersion((await this.repo.lock(tx, 'invoice', id)) ? await this.repo.invoice(id, tx) : null, input.expectedVersion, 'Tax invoice'), ['CHECKING']);
      await advisoryXactLock(tx, `vendor-invoice:${before.vendorId}`);
      const from = istAt(before.fromDay.toISOString().slice(0, 10), '00:00');
      const to = istAt(nextDay(before.toDay.toISOString().slice(0, 10)), '00:00');
      const sold = await this.repo.soldIn(tx, before.vendorId, from, to);
      const verdict = compareInvoice(before, sold, this.deps.config.SETTLEMENT_INVOICE_TOLERANCE_PAISE);
      const { holdNote, heldRunIds, paidRunIds, heldPayables } = await this.hold(tx, before.vendorId, `Invoice ${before.number} (${before.invNo})`, from, to, verdict);
      const row = await this.repo.updateInvoice(tx, id, {
        status: verdict.status,
        soldUnits: sold.units,
        soldPaise: sold.paise,
        unpriced: sold.unpriced,
        mismatch: verdict.mismatch,
        holdNote,
        heldRunIds,
        heldPayables,
        paidRunIds,
        checkedAt: new Date(),
      });
      await this.deps.auditService.record(tx, actorOf(c), {
        action: 'invoice.recheck',
        targetType: 'tax_invoice',
        targetId: id,
        before: { status: before.status },
        after: { status: row.status, heldRuns: heldRunIds.length, heldPayables, paidRuns: paidRunIds.length },
      });
      if (holdNote !== null) await this.afterHold(tx, row);
      if (row.status !== 'CHECKING') await emitVendorEvent(tx, 'vendor.notice.v1', this.notice(row), id);
      return { ...plain(row), fileKey: undefined };
    });
  }

  /**
   * MISMATCH → RESOLVED with a reason (a corrected invoice, a credit note, or an accepted gap).
   * `releaseRuns` gives back exactly what this invoice held (runs to their previous status,
   * payables to ACCRUED); runs paid meanwhile stay paid. Manual, audited.
   */
  resolve(c: Caller, id: string, input: { expectedVersion: number; note: string; releaseRuns: boolean }) {
    return this.deps.runInTransaction(async (tx) => {
      const before = inStatus(atVersion((await this.repo.lock(tx, 'invoice', id)) ? await this.repo.invoice(id, tx) : null, input.expectedVersion, 'Tax invoice'), ['MISMATCH']);
      await advisoryXactLock(tx, `vendor-invoice:${before.vendorId}`);
      const released = input.releaseRuns && before.holdNote !== null ? await this.repo.releaseHeld(tx, before.vendorId, before.heldRunIds, before.holdNote) : { runs: 0, payables: 0 };
      const row = await this.repo.updateInvoice(tx, id, { status: 'RESOLVED', resolvedBy: c.userId, resolvedAt: new Date(), resolveNote: input.note });
      await this.deps.auditService.record(tx, actorOf(c), {
        action: 'invoice.resolve',
        targetType: 'tax_invoice',
        targetId: id,
        before: { status: before.status },
        after: { status: 'RESOLVED', releasedRuns: released.runs, releasedPayables: released.payables },
        reason: input.note,
      });
      await emitVendorEvent(tx, 'vendor.notice.v1', this.notice(row, released.runs + released.payables > 0), id);
      return { ...plain(row), fileKey: undefined, released };
    });
  }

  /** A mismatch holds the period's unpaid runs and its sales not in a run yet; paid runs are only listed. */
  private async hold(tx: Tx, vendorId: string, ref: string, from: Date, to: Date, verdict: { status: string; mismatch: string | null }) {
    if (verdict.status !== 'MISMATCH') return { holdNote: null, heldRunIds: [], paidRunIds: [], heldPayables: 0 };
    const holdNote = `${ref} does not match: ${verdict.mismatch ?? ''}`.slice(0, 300);
    const runs = await this.repo.lockRunsOfSales(tx, vendorId, from, to);
    const heldRunIds = runs.filter((r) => UNPAID.includes(r.status)).map((r) => r.id);
    const paidRunIds = runs.filter((r) => r.status === 'PAID').map((r) => r.id);
    if (heldRunIds.length > 0) await this.repo.holdRuns(tx, heldRunIds, holdNote);
    const heldPayables = await this.repo.holdUnclaimed(tx, vendorId, from, to, holdNote);
    return { holdNote, heldRunIds, paidRunIds, heldPayables };
  }

  /** Recovery task for paid runs; a finance alert at SETTLEMENT_HELD_ALERT held runs (nothing auto-blocked). */
  private async afterHold(tx: Tx, inv: TaxInvoiceRow) {
    if (inv.paidRunIds.length > 0)
      await this.deps.tasksService.open(tx, {
        kind: 'INVOICE_RECOVERY',
        vendorId: inv.vendorId,
        refId: inv.id,
        dedupeKey: `invoice-recovery:${inv.id}`,
        title: `Invoice ${inv.number} (${inv.invNo}) does not match sales already paid in ${String(inv.paidRunIds.length)} run(s): recover by a manual deduction if needed`,
        payload: { invoiceId: inv.id, paidRunIds: inv.paidRunIds, mismatch: inv.mismatch },
      });
    const held = await this.repo.heldRunCount(tx, inv.vendorId);
    if (held < this.deps.config.SETTLEMENT_HELD_ALERT) return;
    await this.deps.tasksService.open(tx, {
      kind: 'HELD_RUNS',
      vendorId: inv.vendorId,
      dedupeKey: `held-runs:${inv.vendorId}`,
      title: `${String(held)} payout runs of this vendor are on hold: review the vendor's invoices`,
      payload: { held },
    });
  }

  private notice(inv: TaxInvoiceRow, released = false) {
    const ref = `Invoice ${inv.number}`;
    const text: Record<string, { title: string; body: string }> = {
      MATCHED: { title: `${ref} matches your sales`, body: 'No action needed. Payouts continue as usual.' },
      MISMATCH: {
        title: `${ref} does not match your sales`,
        body: `${inv.mismatch ?? ''}. Unpaid payouts for ${inv.fromDay.toISOString().slice(0, 10)} to ${inv.toDay.toISOString().slice(0, 10)} are on hold until FarmX finance reviews it. Upload a corrected invoice if yours is wrong.`,
      },
      CHECKING: { title: `${ref} received`, body: 'Some sales in this period are still being priced; FarmX checks the invoice once they are.' },
      RESOLVED: { title: `${ref} reviewed by FarmX finance`, body: released ? 'The payouts held for it are released.' : 'FarmX finance closed the review.' },
    };
    const t = text[inv.status] ?? { title: `${ref} updated`, body: '' };
    return {
      vendorId: inv.vendorId,
      kind: 'tax_invoice',
      permission: 'vendor_finance.view',
      ref: inv.id,
      key: `invoice:${inv.id}:${inv.status}`,
      vars: { title: t.title, body: t.body.slice(0, 500), link: '/settlements', high: inv.status === 'MISMATCH' ? 1 : 0 },
    };
  }
}
