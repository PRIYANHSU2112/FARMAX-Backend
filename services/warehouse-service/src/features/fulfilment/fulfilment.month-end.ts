import type { Cradle } from '@fastify/awilix';

import type { AlertCandidate, AlertSource } from '../dashboard/index.js';
import { SYSTEM_ACTOR } from './fulfilment.flow.js';
import { INVOICEABLE, istAt, istMonth, monthEnd } from './fulfilment.rules.js';

const BATCH = 2_000;
const REASON = 'Goods had not left by the end of the month';

export interface MonthEndResult {
  voided: number;
  failed: { shipmentId: string; shipmentNo: string; warehouseId: string; error: string }[];
}

/**
 * D-84: an invoice whose goods have not left is reversed in its own GST month, and issued again when
 * they can leave. Runs every 5 minutes for the warehouses that invoice at READY_TO_DISPATCH:
 *   last day, from the cut-off   nothing is invoiced by itself (FulfilmentInvoices)
 *   last day, 23:30 to midnight  every undispatched invoice is voided, dated that day
 *   any other time               the fallback: an invoice of an earlier month is voided in this month
 * Each shipment is marked first (`invoiceVoidMonth`): from then on the gate refuses it, so a truck
 * leaves with a valid invoice or not at all. A failure leaves the mark; the next run tries it again.
 */
export class FulfilmentMonthEnd {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentControlRepository'
      | 'fulfilmentRepository'
      | 'fulfilmentSettings'
      | 'fulfilmentHandover'
      | 'fulfilmentInvoices'
      | 'shipmentFlow'
      | 'warehousesService'
      | 'orderClient'
      | 'runInTransaction'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.fulfilmentControlRepository;
  }

  /** Warehouses that invoice at READY_TO_DISPATCH, with their cut-off time. */
  private async nodes(): Promise<{ id: string; name: string; cutoff: string }[]> {
    const out: { id: string; name: string; cutoff: string }[] = [];
    for (const { id, name } of await this.deps.warehousesService.visible('ALL')) {
      const s = await this.deps.fulfilmentSettings.all(id);
      if (s['fulfilment.invoiceAt'] === 'READY_TO_DISPATCH')
        out.push({ id, name, cutoff: s['fulfilment.monthEndCutoff'] });
    }
    return out;
  }

  /** One warehouse after the other: a failure in one does not stop the rest. */
  async run(now = new Date(), warehouseId?: string): Promise<MonthEndResult> {
    const total: MonthEndResult = { voided: 0, failed: [] };
    for (const n of await this.nodes()) {
      if (warehouseId !== undefined && n.id !== warehouseId) continue;
      const m = monthEnd(now, n.cutoff);
      const rows = await this.repo.undispatchedInvoices(
        { warehouseIds: [n.id], ...(m.voiding ? {} : { before: istAt(`${m.month}-01`, '00:00') }) },
        BATCH,
      );
      for (const s of rows)
        try {
          if (await this.void(s.id, m.month)) total.voided += 1;
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          total.failed.push({
            shipmentId: s.id,
            shipmentNo: s.shipmentNo,
            warehouseId: n.id,
            error,
          });
        }
    }
    if (total.failed.length > 0)
      this.deps.logger.error(
        { failed: total.failed.slice(0, 20), count: total.failed.length },
        'month-end void failed',
      );
    return total;
  }

  private async void(id: string, month: string): Promise<boolean> {
    const { fulfilmentRepository, runInTransaction, orderClient } = this.deps;
    const s = await runInTransaction(async (tx) => {
      const cur = await fulfilmentRepository.lockShipment(tx, id);
      if (cur === null) return null;
      if (cur.invoiceDocNo === null || !INVOICEABLE.includes(cur.status)) return null;
      await this.repo.setInvoice(tx, id, { invoiceVoidMonth: month });
      return cur;
    });
    if (s === null) return false;
    const r = await orderClient.voidShipmentInvoice(s.orderId, id, { month, reason: REASON });
    await runInTransaction(async (tx) => {
      const cur = await fulfilmentRepository.lockShipment(tx, id);
      if (cur === null) return;
      if (!r.ok) {
        // The goods left, or the month changed on the way: the next run decides again.
        await this.repo.setInvoice(tx, id, {
          invoiceVoidMonth: null,
          ...(r.reason === 'INVOICE_LOCKED'
            ? {
                invoiceError:
                  `${r.message}: Finance must void ${s.invoiceDocNo ?? ''} by hand`.slice(0, 300),
                invoiceErrorAt: new Date(),
              }
            : {}),
        });
        return;
      }
      await this.deps.fulfilmentHandover.dropEwayInTx(
        tx,
        cur,
        `Invoice ${s.invoiceDocNo ?? ''} was voided at month end`,
      );
      await this.repo.setInvoice(tx, id, {
        invoiceVoidMonth: null,
        invoiceDocNo: null,
        invoiceHash: null,
        invoiceIssuedAt: null,
        invoiceReplacedDocNo: s.invoiceDocNo,
        draftInvoiceNo: null,
        invoiceDirtyAt: new Date(),
        invoiceError: null,
        invoiceErrorAt: null,
      });
      await this.deps.shipmentFlow.note(
        tx,
        cur,
        'INVOICE_VOIDED',
        SYSTEM_ACTOR,
        `${s.invoiceDocNo ?? ''}: ${REASON}`,
      );
      this.deps.fulfilmentInvoices.queue(cur.orderId, tx);
    });
    if (!r.ok && r.reason !== 'ALREADY_DISPATCHED') throw new Error(r.message);
    return r.ok;
  }

  /** What still has to leave, or be voided, in these warehouses (screen, accounting, alert). */
  async pending(now = new Date(), warehouseIds?: readonly string[]) {
    const out = [];
    for (const n of await this.nodes()) {
      if (warehouseIds !== undefined && !warehouseIds.includes(n.id)) continue;
      const m = monthEnd(now, n.cutoff);
      const start = istAt(`${m.month}-01`, '00:00');
      const rows = await this.repo.undispatchedInvoices(
        { warehouseIds: [n.id], ...(m.lastDay ? {} : { before: start }) },
        BATCH,
      );
      out.push({
        warehouseId: n.id,
        warehouseName: n.name,
        ...m,
        cutoff: n.cutoff,
        shipments: rows.map((r) => ({
          ...r,
          /** Its month is over: the credit note and the new invoice fall in this month. */
          late: r.invoiceIssuedAt !== null && r.invoiceIssuedAt < start,
          invoiceMonth: r.invoiceIssuedAt === null ? null : istMonth(r.invoiceIssuedAt),
        })),
      });
    }
    return out;
  }

  alertSources(): AlertSource[] {
    return [
      {
        types: ['INVOICE'],
        candidates: async () =>
          (await this.pending())
            .filter((n) => n.shipments.length > 0)
            .map((n): AlertCandidate => {
              const late = n.shipments.filter((s) => s.late).length;
              return {
                warehouseId: n.warehouseId,
                type: 'INVOICE',
                severity: 'HIGH',
                dedupeKey: `MONTH_END:${n.warehouseId}`,
                subject: { kind: 'WAREHOUSE', id: n.warehouseId, label: n.month },
                detail:
                  late > 0
                    ? `${String(late)} invoice(s) of last month are not voided yet; it is tried again every 5 minutes`
                    : `${String(n.shipments.length)} invoiced shipment(s) must leave today; at 23:30 their invoices are voided`,
                action: { label: 'Open shipments', kind: 'INVOICE', refId: n.warehouseId },
              };
            }),
      },
    ];
  }
}
