import { ConflictError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { afterCommit } from '../../adapters/after-commit.js';
import type { Caller } from '../../middleware/guards.js';
import type { AlertCandidate, AlertSource } from '../dashboard/index.js';
import type { InvoiceCandidate } from './fulfilment.control.repository.js';
import { SYSTEM_ACTOR } from './fulfilment.flow.js';
import {
  INVOICEABLE,
  type InvoiceAt,
  invoiceLinesHash,
  invoiceLinesOf,
  invoiceLinesPlanned,
  leaveBlock,
  monthEnd,
} from './fulfilment.rules.js';

/** Job tries with a 409 refusal before the shipment records `invoiceError` (review point 15). */
const TRIES = 3;
/** Rounds inside one job while the planned lines keep changing (then the sweep takes over). */
const ROUNDS = 3;
const SWEEP_AGE_MS = 5 * 60_000;
const NO_ORDER_LINE = 'A shipment line has no order line yet';

interface Refusal {
  hash: string;
  message: string;
}
/** LATER = not now (month end); the flag stays and the sweep comes back. */
type Outcome = 'DONE' | 'CHANGED' | 'LATER' | Refusal;

type Lines = Parameters<typeof invoiceLinesPlanned>[0] & Parameters<typeof invoiceLinesOf>[0];
/** What the invoice bills: the packed lines when it is issued at READY_TO_DISPATCH, else the planned ones. */
const billedLines = (at: InvoiceAt, lines: Lines) =>
  at === 'READY_TO_DISPATCH' ? invoiceLinesOf(lines) : invoiceLinesPlanned(lines);
const billedHash = (at: InvoiceAt, lines: Lines): string => {
  const l = billedLines(at, lines);
  return l === null ? 'NO_ORDER_LINE' : invoiceLinesHash(l);
};

/**
 * D-75 invoice at confirmation. The GST invoice of a shipment is issued from its PLANNED lines
 * (order line + qty − cancelled) once it is allocated, through the D-61 order-service route
 * (idempotent per shipment + lines hash; a different hash voids the old invoice with a full
 * credit note). The trigger is `invoiceDirtyAt`, set in the same tx as every change to the planned
 * lines; one `invoice-order` job per order (jobId) clears it. Gate-out (`prepareInvoices`) replays
 * the same number, or re-issues when the packed lines differ.
 *
 * D-84 `invoiceAt` = READY_TO_DISPATCH: the same job, but from the PACKED lines of a READY shipment,
 * and the flag clears only once accounting holds a draft (sale + purchase) for that invoice. A lot
 * without a vendor rate has no draft, so its shipment shows the reason and cannot leave.
 */
export class FulfilmentInvoices {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentControlRepository'
      | 'fulfilmentRepository'
      | 'fulfilmentSettings'
      | 'shipmentFlow'
      | 'orderClient'
      | 'jobsRuntime'
      | 'runInTransaction'
      | 'auditService'
      | 'config'
      | 'logger'
      | 'fulfilmentHandover'
      | 'warehousesService'
      | 'accountingClient'
      | 'titleEvents'
    >,
  ) {}

  private get repo() {
    return this.deps.fulfilmentControlRepository;
  }

  /**
   * Queue the order's invoice job — after commit when `tx` is given. One job per order (jobId):
   * a change while it runs is picked up by its next round; one lost in between, by the sweep.
   */
  queue(orderId: string, tx?: Tx, leavesToday?: string): void {
    const go = () => {
      this.deps.jobsRuntime
        .enqueueFulfilment(
          'invoice-order',
          { orderId, ...(leavesToday === undefined ? {} : { leavesToday }) },
          `invoice-${leavesToday ?? orderId}`,
        )
        .catch((err: unknown) => {
          this.deps.logger.warn({ err, orderId }, 'invoice job not queued (sweep recovers)');
        });
    };
    if (tx === undefined) go();
    else afterCommit(tx, go);
  }

  /**
   * The `invoice-order` job. Pass 1 issues every dirty shipment (no hold, no open SHORTAGE);
   * pass 2 retries the refused ones, after pass 1 freed quantity on the others (order-service
   * checks the cumulative quantity per order line). Still refused: throw (BullMQ retries) until
   * the 3rd try, then `invoiceError` + INVOICE alert. 503 propagates (8 tries, then the sweep).
   * `leavesToday`: the shipment a person asked for; the month-end pause does not stop it.
   */
  async runOrder(
    orderId: string,
    attempt = 1,
    leavesToday?: string,
  ): Promise<{ settled: number; refused: number }> {
    const refused = new Map<string, Refusal>();
    let settled = 0;
    for (let round = 0; round < ROUNDS; round += 1) {
      const [all, shortages] = await Promise.all([
        this.repo.invoiceCandidates(orderId),
        this.repo.openShortages(orderId),
      ]);
      const rules = new Map<string, InvoiceAt>();
      for (const s of all) rules.set(s.id, await this.invoiceAt(s.warehouseId));
      const atOf = (s: InvoiceCandidate): InvoiceAt => rules.get(s.id) ?? 'CONFIRMATION';
      const work = all.filter(
        (s) =>
          !s.holdActive &&
          !shortages.has(s.id) &&
          refused.get(s.id)?.hash !== billedHash(atOf(s), s.lines),
      );
      if (work.length === 0) break;
      let changed = false;
      const again: InvoiceCandidate[] = [];
      for (const pass of [1, 2]) {
        for (const s of pass === 1 ? work : again.splice(0)) {
          const r = await this.one(s, atOf(s), s.id === leavesToday);
          if (r === 'LATER') continue;
          if (r === 'CHANGED') changed = true;
          else if (r === 'DONE') {
            refused.delete(s.id);
            settled += 1;
          } else if (pass === 1) again.push(s);
          else refused.set(s.id, r);
        }
      }
      if (!changed) break;
    }
    if (refused.size > 0 && attempt < TRIES)
      throw new ConflictError(`${String(refused.size)} invoice(s) refused; retrying`, {
        details: { reason: 'INVOICE_RETRY', orderId, attempt },
      });
    for (const [id, f] of refused) await this.fail(id, f);
    return { settled, refused: refused.size };
  }

  private invoiceAt(warehouseId: string): Promise<InvoiceAt> {
    return this.deps.fulfilmentSettings.get('fulfilment.invoiceAt', warehouseId);
  }

  /** One shipment: issue (or confirm) the invoice of its billed lines and settle the flag. */
  private async one(s: InvoiceCandidate, at: InvoiceAt, leavesToday: boolean): Promise<Outcome> {
    const ready = at === 'READY_TO_DISPATCH';
    // READY marks it again, so nothing is lost before that.
    if (at === 'GATE_OUT' || (ready && s.status !== 'READY_TO_DISPATCH'))
      return this.settle(s.id, at, null);
    if (s.invoiceVoidMonth !== null) return 'LATER';
    const lines = billedLines(at, s.lines);
    if (lines === null) return { hash: 'NO_ORDER_LINE', message: NO_ORDER_LINE };
    const hash = invoiceLinesHash(lines);
    // Nothing billable, or the cached invoice already bills these lines (and has its draft).
    if (
      lines.length === 0 ||
      (hash === s.invoiceHash &&
        s.invoiceDocNo !== null &&
        (!ready || s.draftInvoiceNo === s.invoiceDocNo))
    )
      return this.settle(s.id, at, hash);
    if (ready) {
      const cutoff = await this.deps.fulfilmentSettings.get(
        'fulfilment.monthEndCutoff',
        s.warehouseId,
      );
      const m = monthEnd(new Date(), cutoff);
      if (m.voiding || (m.paused && !leavesToday)) return 'LATER';
    }
    const r = await this.deps.orderClient.issueShipmentInvoice(s.orderId, s.id, {
      lines,
      linesHash: hash,
      by: null,
      shipFrom: await this.deps.warehousesService.shipFrom(s.warehouseId),
    });
    if (!r.ok) {
      const reason = (r.conflict.details as { reason?: string } | null)?.reason;
      // The goods left meanwhile: gate-out owns that invoice.
      if (reason === 'ALREADY_DISPATCHED') return this.settle(s.id, at, null);
      return { hash, message: r.conflict.message.slice(0, 300) };
    }
    const inv = r.invoice;
    const issued = await this.deps.runInTransaction(
      async (tx): Promise<'DONE' | 'CHANGED' | 'DRAFT'> => {
        const cur = await this.deps.fulfilmentRepository.lockShipment(tx, s.id);
        if (cur === null || !INVOICEABLE.includes(cur.status)) return 'DONE';
        // The cache always mirrors the active invoice; the flag clears only if nothing changed since.
        const same = billedHash(at, cur.lines) === hash;
        await this.repo.setInvoice(tx, s.id, {
          invoiceDocNo: inv.docNo,
          invoiceHash: hash,
          invoiceIssuedAt: new Date(inv.issuedAt),
          // The billed amount: the screens and the gate then agree on the e-way bill limit.
          value: (inv.grandTotalPaise / 100).toFixed(2),
          ...(inv.voidedDocNo === null ? {} : { invoiceReplacedDocNo: inv.voidedDocNo }),
          ...(same && !ready
            ? { invoiceDirtyAt: null, invoiceError: null, invoiceErrorAt: null }
            : {}),
        });
        // The e-way bill names the old invoice: the new one needs its own.
        if (ready && inv.voidedDocNo !== null)
          await this.deps.fulfilmentHandover.dropEwayInTx(
            tx,
            cur,
            `Invoice ${inv.voidedDocNo} was replaced`,
          );
        if (!inv.replayed)
          await this.deps.shipmentFlow.note(
            tx,
            cur,
            'INVOICE_ISSUED',
            SYSTEM_ACTOR,
            inv.voidedDocNo === null
              ? inv.docNo
              : `${inv.docNo} (replaces ${inv.voidedDocNo}, credit note issued)`,
          );
        return !same ? 'CHANGED' : ready ? 'DRAFT' : 'DONE';
      },
    );
    if (issued !== 'DRAFT') return issued;
    const draft = await this.deps.accountingClient.draft({
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      orderId: s.orderId,
      warehouseId: s.warehouseId,
      invoiceNo: inv.docNo,
      lots: await this.deps.titleEvents.draftLots(s.id),
    });
    if (!draft.ok) return { hash, message: draft.message };
    return this.deps.runInTransaction(async (tx) => {
      const cur = await this.deps.fulfilmentRepository.lockShipment(tx, s.id);
      if (cur?.status !== 'READY_TO_DISPATCH') return 'DONE';
      if (cur.invoiceDocNo !== inv.docNo || billedHash(at, cur.lines) !== hash) return 'CHANGED';
      await this.repo.setInvoice(tx, s.id, {
        draftInvoiceNo: inv.docNo,
        invoiceDirtyAt: null,
        invoiceError: null,
        invoiceErrorAt: null,
      });
      return 'DONE';
    });
  }

  /** Clears the flag under the shipment lock if the billed lines still hash to `hash` (null = always). */
  private settle(id: string, at: InvoiceAt, hash: string | null): Promise<'DONE' | 'CHANGED'> {
    return this.deps.runInTransaction(async (tx) => {
      const cur = await this.deps.fulfilmentRepository.lockShipment(tx, id);
      if (!cur?.invoiceDirtyAt) return 'DONE';
      if (hash !== null && INVOICEABLE.includes(cur.status) && billedHash(at, cur.lines) !== hash)
        return 'CHANGED';
      await this.repo.setInvoice(tx, id, {
        invoiceDirtyAt: null,
        invoiceError: null,
        invoiceErrorAt: null,
      });
      return 'DONE';
    });
  }

  /** Records the refusal, only if the billed lines are still the ones refused (else the sweep re-runs it). */
  private async fail(id: string, f: Refusal): Promise<void> {
    await this.deps.runInTransaction(async (tx) => {
      const cur = await this.deps.fulfilmentRepository.lockShipment(tx, id);
      if (!cur?.invoiceDirtyAt || !INVOICEABLE.includes(cur.status)) return;
      if (billedHash(await this.invoiceAt(cur.warehouseId), cur.lines) !== f.hash) return;
      await this.repo.setInvoice(tx, id, { invoiceError: f.message, invoiceErrorAt: new Date() });
      await this.deps.shipmentFlow.note(tx, cur, 'INVOICE_FAILED', SYSTEM_ACTOR, f.message);
    });
  }

  // ── 05.04 ──

  /** Issue now / retry: clears the error and queues the order's job (202; idempotent). */
  async retry(caller: Caller, shipmentId: string) {
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.deps.fulfilmentRepository.lockShipment(tx, shipmentId);
      if (s === null) throw new NotFoundError('Shipment');
      caller.access.require('fulfilment.manage', s.warehouseId);
      const at = await this.invoiceAt(s.warehouseId);
      if (
        !INVOICEABLE.includes(s.status) ||
        (at === 'READY_TO_DISPATCH' && s.status !== 'READY_TO_DISPATCH')
      )
        throw new ConflictError(`A ${s.status} shipment is not invoiced now`, {
          details: { reason: 'INVALID_STATE', status: s.status },
        });
      if (at === 'GATE_OUT')
        throw new ConflictError('This warehouse invoices at gate-out', {
          details: { reason: 'INVOICE_AT_GATE_OUT' },
        });
      await this.repo.setInvoice(tx, s.id, {
        invoiceDirtyAt: s.invoiceDirtyAt ?? new Date(),
        invoiceError: null,
        invoiceErrorAt: null,
      });
      await this.deps.auditService.record(
        tx,
        { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
        {
          action: 'fulfilment.invoice_retry',
          targetType: 'shipment',
          targetId: s.id,
          after: { invoiceDocNo: s.invoiceDocNo, invoiceError: s.invoiceError },
          reason: null,
        },
      );
      this.queue(s.orderId, tx, s.id);
    });
    return this.documents(caller, shipmentId);
  }

  /**
   * 05.04 payment & documents: payment block, invoice (cache; order-service is asked only for the
   * IRN, and only when the warehouse needs one), delivery note (P3), e-way bill + LR copy (P4).
   */
  async documents(caller: Caller, shipmentId: string) {
    const fr = this.deps.fulfilmentRepository;
    const s = await fr.shipment(shipmentId);
    if (s === null) throw new NotFoundError('Shipment');
    caller.access.require('fulfilment.view', s.warehouseId);
    const rules = await this.deps.fulfilmentSettings.all(s.warehouseId);
    const at = rules['fulfilment.invoiceAt'];
    const [order, docs, irn] = await Promise.all([
      fr.order(s.orderId),
      this.deps.fulfilmentHandover.documentsSection(s),
      rules['fulfilment.requireIrn'] && s.invoiceDocNo !== null
        ? this.deps.orderClient.shipmentIrn(s.orderId, s.id)
        : null,
    ]);
    if (order === null) throw new NotFoundError('Order');
    const irnMissing = irn !== null && irn.buyerGstin !== null && irn.irn === null;
    // When the invoice job works on this shipment.
    const open =
      at === 'READY_TO_DISPATCH'
        ? s.status === 'READY_TO_DISPATCH'
        : INVOICEABLE.includes(s.status);
    const drafts = at === 'READY_TO_DISPATCH';
    const hasDraft = s.invoiceDocNo !== null && s.draftInvoiceNo === s.invoiceDocNo;
    // Invoiced, but accounting refused the draft: the invoice itself is fine.
    const draftFailed = drafts && !hasDraft && s.invoiceDocNo !== null && s.invoiceError !== null;
    const status =
      s.invoiceError !== null && !draftFailed
        ? 'FAILED'
        : s.invoiceDocNo === null
          ? open && at !== 'GATE_OUT'
            ? 'PENDING'
            : 'NOT_ISSUED'
          : s.invoiceVoidMonth !== null || (s.invoiceDirtyAt !== null && open && !draftFailed)
            ? 'UPDATING'
            : 'ISSUED';
    const verified = order.paymentStatus === 'PAID' && order.paidAt !== null;
    return {
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      orderId: s.orderId,
      orderNo: order.orderNo,
      status: s.status,
      payment: {
        type: 'PREPAID',
        label: verified ? 'Prepaid · Paid in full' : 'Prepaid · Awaiting payment',
        status: order.paymentStatus,
        verified,
        paidAt: order.paidAt,
        method: order.paymentMethod,
        instrument: order.paymentInstrument,
        refMasked: order.paymentRefMasked,
        outstandingPaise: 0,
        // Future: payment-service receipt link.
        receiptUrl: null,
      },
      invoice: {
        status,
        invoiceAt: at,
        docNo: s.invoiceDocNo,
        issuedAt: s.invoiceIssuedAt,
        replacedDocNo: s.invoiceReplacedDocNo,
        error: s.invoiceError,
        errorAt: s.invoiceErrorAt,
        pdfPath: s.invoiceDocNo === null ? null : `/fulfilment/shipments/${s.id}/invoice.pdf`,
        canRetry: open && at !== 'GATE_OUT' && (status !== 'ISSUED' || draftFailed),
      },
      // D-84: the sale + purchase draft the gate asks for.
      draft: {
        status: !drafts
          ? 'NOT_USED'
          : hasDraft
            ? 'READY'
            : draftFailed
              ? 'FAILED'
              : open
                ? 'PENDING'
                : 'NOT_READY',
        error: draftFailed ? s.invoiceError : null,
      },
      /** D-84: the IRN of a B2B invoice, when this warehouse may not dispatch without it. */
      einvoice: {
        status: !rules['fulfilment.requireIrn']
          ? 'NOT_REQUIRED'
          : irn === null
            ? s.invoiceDocNo === null
              ? 'NO_INVOICE'
              : 'UNKNOWN'
            : irn.buyerGstin === null
              ? 'NOT_REQUIRED'
              : irn.irn === null
                ? 'NOT_ENTERED'
                : 'ENTERED',
        irn: irn?.irn ?? null,
        ackNo: irn?.ackNo ?? null,
        ackDate: irn?.ackDate ?? null,
      },
      /** Why the shipment cannot leave yet (null = nothing known). */
      block: leaveBlock(s, at, {
        eway: docs.ewayBill.status === 'NOT_ENTERED' || docs.ewayBill.status === 'EXPIRED',
        irn: irnMissing,
      }),
      // The delivery note (delivery challan) carries batch + expiry per line.
      deliveryNote: {
        status: 'AVAILABLE',
        pdfPath: `/fulfilment/shipments/${s.id}/manifest.pdf`,
      },
      ...docs,
    };
  }

  // ── recovery + alerts ──

  /** Sweep (b): orders dirty for over 5 min (no error, no open SHORTAGE) → queue again. */
  async recover(): Promise<number> {
    const rows = await this.repo.dirtyOrders(new Date(Date.now() - SWEEP_AGE_MS), 200);
    for (const r of rows) this.queue(r.orderId);
    return rows.length;
  }

  alertSources(): AlertSource[] {
    return [
      {
        types: ['INVOICE'],
        candidates: async () =>
          (await this.repo.invoiceErrors(2_000)).map((s): AlertCandidate => ({
            warehouseId: s.warehouseId,
            type: 'INVOICE',
            severity: 'HIGH',
            dedupeKey: `INVOICE:${s.id}`,
            subject: { kind: 'SHIPMENT', id: s.id, label: s.shipmentNo },
            detail: s.invoiceError ?? 'Invoice refused',
            action: { label: 'Retry invoice', kind: 'INVOICE', refId: s.id },
          })),
      },
      {
        // D-84: above the e-way limit nothing leaves without a valid number, on any exit.
        types: ['INVOICE'],
        candidates: async () =>
          (await this.repo.ewayMissing(this.deps.config.EWAY_BILL_THRESHOLD_PAISE, 2_000)).map(
            (s): AlertCandidate => ({
              warehouseId: s.warehouseId,
              type: 'INVOICE',
              severity: 'HIGH',
              dedupeKey: `EWAY:${s.id}`,
              subject: { kind: 'SHIPMENT', id: s.id, label: s.shipmentNo },
              detail: `Enter the e-way bill${s.invoiceDocNo === null ? '' : ` of invoice ${s.invoiceDocNo}`}: the goods cannot leave without it`,
              action: { label: 'Enter e-way bill', kind: 'INVOICE', refId: s.id },
            }),
          ),
      },
    ];
  }
}
