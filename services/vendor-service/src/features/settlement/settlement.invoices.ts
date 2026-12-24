import { NotFoundError, ValidationError } from '@farmx/common/errors';
import { type Tx, advisoryXactLock, isUniqueViolation, toPage } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import { emitVendorEvent } from '../../adapters/events.js';
import type { Caller, VendorCaller } from '../../middleware/guards.js';
import type { BillRow } from './settlement.bills.repository.js';
import type { Page, TaxInvoiceRow } from './settlement.repository.js';
import {
  type ActorRef,
  actorOf,
  atVersion,
  conflict,
  found,
  inStatus,
  plain,
  samePerson,
} from './settlement.shared.js';
import { inr, invoiceView } from './settlement.vendor.js';

export interface InvoiceInput {
  number: string;
  invoiceDate: string;
  /** Daily bills of one kind and one FarmX GSTIN. */
  billIds: string[];
  units: number;
  amountPaise: number;
  receipt: string;
}

const money = (paise: bigint) => `₹${inr(paise)}`;

/** Invoice (or credit note) vs the bills it covers: equal units, total within the tolerance; null = it matches. */
export function mismatchOf(
  inv: { units: number; amountPaise: bigint },
  billed: { units: number; paise: bigint },
  tolerancePaise: number,
): string | null {
  const gaps: string[] = [];
  if (inv.units !== billed.units)
    gaps.push(`${String(inv.units)} units invoiced, ${String(billed.units)} on the bill`);
  const diff = inv.amountPaise - billed.paise;
  if ((diff < 0n ? -diff : diff) > BigInt(tolerancePaise))
    gaps.push(`${money(inv.amountPaise)} invoiced, ${money(billed.paise)} on the bill`);
  return gaps.length === 0 ? null : gaps.join('; ');
}

/**
 * Vendor tax invoices, checked against the daily bills they cover (D-84). A match releases the GST of
 * those bills; a mismatch holds nothing but that GST (the value was paid at delivery). The vendor
 * uploads a corrected invoice (it replaces the one that did not match), or finance accepts the
 * difference or sends the invoice back. Old period invoices (no bills) are only closed here.
 */
export class SettlementInvoices {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'settlementRepository'
      | 'settlementBillsRepository'
      | 'runInTransaction'
      | 'auditService'
      | 'mediaFiles'
      | 'config'
    >,
  ) {}

  private get repo() {
    return this.deps.settlementRepository;
  }

  private get bills() {
    return this.deps.settlementBillsRepository;
  }

  private async billNos(rows: readonly TaxInvoiceRow[]) {
    const bills = await this.bills.billNos([...new Set(rows.flatMap((r) => r.billIds))]);
    return new Map(bills.map((b) => [b.id, b.billNo]));
  }

  // ── vendor ──

  async vendorList(vendorId: string, q: Page) {
    const p = toPage(await this.repo.invoices({ vendorId }, q), q.limit);
    const nos = await this.billNos(p.items);
    return { ...p, items: p.items.map((r) => invoiceView(r, nos)) };
  }

  async upload(vc: VendorCaller, input: InvoiceInput) {
    const row = await this.enter(
      { userId: vc.userId, ip: vc.ip, requestId: vc.requestId },
      vc.vendorId,
      vc.userId,
      input,
    );
    return invoiceView(row, await this.billNos([row]));
  }

  /** D-79 P4 scorecard: invoices that matched at once vs all that were checked. */
  async matchCounts(
    vendorId: string,
    from: Date,
    to: Date,
  ): Promise<{ matched: number; checked: number }> {
    const c = await this.repo.invoiceStatusCounts(vendorId, from, to);
    const matched = c.MATCHED ?? 0;
    const failed = ['MISMATCH', 'RESOLVED', 'REJECTED', 'REPLACED'].reduce(
      (n, s) => n + (c[s] ?? 0),
      0,
    );
    return { matched, checked: matched + failed };
  }

  // ── staff ──

  /** Finance enters the invoice a vendor sent by mail or on paper. */
  async enterForVendor(c: Caller, billId: string, input: Omit<InvoiceInput, 'billIds'>) {
    const bill = found(await this.bills.bill(billId), 'Bill');
    const row = await this.enter(actorOf(c), bill.vendorId, c.userId, {
      ...input,
      billIds: [billId],
    });
    return this.view(row, await this.billNos([row]));
  }

  async list(q: Page & { status?: string; vendorId?: string }) {
    const rows = await this.repo.invoices(
      { vendorId: q.vendorId, status: q.status === undefined ? undefined : [q.status] },
      q,
    );
    const p = toPage(rows, q.limit);
    const nos = await this.billNos(p.items);
    return { ...p, items: p.items.map((r) => this.view(r, nos)) };
  }

  async get(id: string) {
    const r = found(await this.repo.invoice(id), 'Tax invoice');
    return this.view(r, await this.billNos([r]));
  }

  async file(id: string) {
    const r = found(await this.repo.invoice(id), 'Tax invoice');
    const f = await this.deps.mediaFiles.read(r.fileKey);
    return { name: r.fileName ?? r.invNo, ...f };
  }

  /** The invoice behind a daily bill, for the accounting details (another service asks: base64). */
  async ofBill(billId: string) {
    const bill = found(await this.bills.bill(billId), 'Bill');
    const f = await this.file(found(bill.invoiceId, 'Invoice'));
    return { fileName: f.name, mime: f.mime, base64: f.body.toString('base64') };
  }

  /**
   * An invoice that did not match: `accept` takes the difference (its bills are closed and their GST
   * is paid), else it goes back to the vendor and the bills wait for a new one.
   */
  resolve(
    c: Caller,
    id: string,
    input: { expectedVersion: number; note: string; accept: boolean },
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const seen = found(await this.repo.invoice(id, tx), 'Tax invoice');
      await advisoryXactLock(tx, `vendor-invoice:${seen.vendorId}`);
      const locked = (await this.repo.lock(tx, 'invoice', id))
        ? await this.repo.invoice(id, tx)
        : null;
      const before = inStatus(atVersion(locked, input.expectedVersion, 'Tax invoice'), [
        'MISMATCH',
        'CHECKING',
      ]);
      if (input.accept && before.uploadedBy === c.userId)
        throw samePerson('Someone other than the person who entered it must accept the difference');
      const now = new Date();
      await this.bills.setBills(
        tx,
        { id: { in: before.billIds }, invoiceId: id },
        input.accept
          ? { status: 'ACCEPTED', invoiceId: id, settledAt: now }
          : { status: 'WAITING', invoiceId: null, settledAt: null },
      );
      if (input.accept) await this.bills.releaseGst(tx, before.billIds);
      const row = await this.repo.updateInvoice(tx, id, {
        status: input.accept ? 'RESOLVED' : 'REJECTED',
        resolvedBy: c.userId,
        resolvedAt: now,
        resolveNote: input.note,
      });
      await this.deps.auditService.record(tx, actorOf(c), {
        action: input.accept ? 'invoice.accept' : 'invoice.reject',
        targetType: 'tax_invoice',
        targetId: id,
        before: { status: before.status },
        after: { status: row.status, bills: before.billIds.length },
        reason: input.note,
      });
      await this.notice(tx, row);
      return this.view(row, await this.billNos([row]));
    });
  }

  /** One invoice for one or several daily bills, checked at once. */
  private async enter(
    actor: ActorRef,
    vendorId: string,
    userId: string,
    input: InvoiceInput,
  ): Promise<TaxInvoiceRow> {
    const today = istDay();
    if (input.invoiceDate > today)
      throw new ValidationError([{ path: 'invoiceDate', message: 'must not be in the future' }]);
    const file = this.deps.mediaFiles.verify(input.receipt, userId, 'receipt', 'vendor_document');
    const number = input.number.trim().toUpperCase();
    try {
      return await this.deps.runInTransaction(async (tx) => {
        // Uploads of one vendor and its payout run go one after the other.
        await advisoryXactLock(tx, `vendor-invoice:${vendorId}`);
        const bills = await this.bills.lockBills(tx, vendorId, input.billIds);
        this.checkBills(bills, input.billIds.length, today);
        const sign = bills[0]?.kind === 'CREDIT_NOTE' ? -1 : 1;
        const billed = {
          units: sign * bills.reduce((n, b) => n + b.units, 0),
          paise: BigInt(sign) * bills.reduce((n, b) => n + b.valuePaise + b.gstPaise, 0n),
        };
        const amountPaise = BigInt(input.amountPaise);
        const mismatch = mismatchOf(
          { units: input.units, amountPaise },
          billed,
          this.deps.config.SETTLEMENT_INVOICE_TOLERANCE_PAISE,
        );
        await this.replaceOpen(tx, vendorId, number, input.billIds);
        const days = bills.map((b) => b.billDate);
        const now = new Date();
        const inv = await this.repo.createInvoice(tx, {
          invNo: await this.repo.nextNo(tx, 'VIN'),
          vendorId,
          number,
          invoiceDate: toDateColumn(input.invoiceDate),
          fromDay: days[0] ?? toDateColumn(today),
          toDay: days.at(-1) ?? toDateColumn(today),
          billIds: input.billIds,
          units: input.units,
          amountPaise,
          fileKey: file.key,
          fileName: file.fileName,
          fileSha256: file.sha256,
          status: mismatch === null ? 'MATCHED' : 'MISMATCH',
          soldUnits: billed.units,
          soldPaise: billed.paise,
          mismatch: mismatch?.slice(0, 300) ?? null,
          uploadedBy: userId,
          checkedAt: now,
        });
        await this.bills.setBills(
          tx,
          { id: { in: input.billIds } },
          { status: inv.status, invoiceId: inv.id, settledAt: mismatch === null ? now : null },
        );
        if (mismatch === null) await this.bills.releaseGst(tx, input.billIds);
        await this.deps.auditService.record(tx, actor, {
          action: 'invoice.upload',
          targetType: 'tax_invoice',
          targetId: inv.id,
          after: {
            invNo: inv.invNo,
            status: inv.status,
            bills: bills.map((b) => b.billNo),
            units: inv.units,
            amountPaise: inv.amountPaise,
            billedUnits: billed.units,
            billedPaise: billed.paise,
          },
        });
        await this.notice(tx, inv);
        return inv;
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('DUPLICATE_INVOICE', 'This invoice number is already used');
      throw err;
    }
  }

  private checkBills(bills: readonly BillRow[], asked: number, today: string): void {
    if (bills.length !== asked) throw new NotFoundError('Bill');
    const same = (of: (b: BillRow) => string) => new Set(bills.map(of)).size === 1;
    if (!same((b) => `${b.kind}:${b.buyerGstin}`))
      throw new ValidationError([
        {
          path: 'billIds',
          message: 'One invoice covers bills of one kind and one FarmX GSTIN',
        },
      ]);
    if (bills.some((b) => fromDateColumn(b.billDate) >= today))
      throw conflict('BILL_OPEN', "Today's bill is not final yet; send its invoice tomorrow");
    const settled = bills.find((b) => b.settledAt !== null);
    if (settled !== undefined)
      throw conflict('BILL_SETTLED', `${settled.billNo} already has its invoice`);
  }

  /** The invoices that did not match and that this one corrects; bills it leaves out wait again. */
  private async replaceOpen(tx: Tx, vendorId: string, number: string, billIds: readonly string[]) {
    for (const old of await this.bills.openInvoices(tx, vendorId, number, billIds)) {
      await this.repo.updateInvoice(tx, old.id, { status: 'REPLACED' });
      await this.bills.setBills(
        tx,
        { invoiceId: old.id, settledAt: null },
        { status: 'WAITING', invoiceId: null, settledAt: null },
      );
    }
  }

  private view(r: TaxInvoiceRow, nos: ReadonlyMap<string, string>) {
    return {
      ...plain(r),
      fileKey: undefined,
      holdNote: undefined,
      heldRunIds: undefined,
      heldPayables: undefined,
      paidRunIds: undefined,
      unpriced: undefined,
      billNos: r.billIds.map((id) => nos.get(id) ?? id),
    };
  }

  private notice(tx: Tx, inv: TaxInvoiceRow): Promise<void> {
    const ref = `Invoice ${inv.number}`;
    const text: Record<string, { title: string; body: string }> = {
      MATCHED: {
        title: `${ref} matches your daily bill`,
        body: 'The GST part is paid with your next payout.',
      },
      MISMATCH: {
        title: `${ref} does not match your daily bill`,
        body: `${inv.mismatch ?? ''}. The GST part waits. Upload a corrected invoice, or FarmX finance reviews this one.`,
      },
      RESOLVED: {
        title: `${ref} accepted by FarmX finance`,
        body: 'The GST part is paid with your next payout.',
      },
      REJECTED: {
        title: `${ref} was sent back`,
        body: `${inv.resolveNote ?? ''} Upload a corrected invoice; the GST part waits until then.`,
      },
    };
    const t = text[inv.status] ?? { title: `${ref} updated`, body: '' };
    return emitVendorEvent(
      tx,
      'vendor.notice.v1',
      {
        vendorId: inv.vendorId,
        kind: 'tax_invoice',
        permission: 'vendor_finance.view',
        ref: inv.id,
        key: `invoice:${inv.id}:${inv.status}`,
        vars: {
          title: t.title,
          body: t.body.slice(0, 500),
          link: '/settlements',
          high: inv.status === 'MISMATCH' || inv.status === 'REJECTED' ? 1 : 0,
        },
      },
      inv.id,
    );
  }
}
