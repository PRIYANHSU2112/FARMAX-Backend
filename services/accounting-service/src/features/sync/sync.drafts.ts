import type { Cradle } from '@fastify/awilix';

import { UpstreamRefusal } from '../../adapters/internal-http.js';
import { omit } from '../../shared/helpers.js';
import { CannotPost } from './sync.context.js';
import { putTaxDocument } from './sync.sales.js';
import type { DraftPurchase, TaxDocumentRow } from './sync.types.js';

export interface DraftInput {
  shipmentId: string;
  shipmentNo: string;
  orderId: string;
  warehouseId: string;
  invoiceNo: string;
  lots: {
    allocationId: string;
    vendorId: string;
    variantId: string;
    batchId: string;
    sku: string | null;
    qty: number;
    unitPricePaise: number;
    vendorDiscountPaise: number;
    farmxDiscountPaise: number;
    gstRate: string | null;
    atDispatch: boolean;
  }[];
}
type Quote = { allocationId: string } & (
  | { ok: true; grossPaise: number; commissionPaise: number; gstPaise: number; amountPaise: number }
  | { ok: false; reason: string }
);

const WHY: Record<string, string> = {
  NO_TERM: 'no vendor rate',
  NO_PRICE: 'no selling price to take the margin from',
  NO_RATE: 'no GST rate',
};

/**
 * The sale and the purchases of a shipment, checked and priced while it is still in the warehouse, so
 * that both can post together the moment it leaves. An answer with `error` keeps the shipment inside.
 */
export class SyncDrafts {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'upstreams' | 'syncService' | 'syncRepository' | 'runInTransaction'
    >,
  ) {}

  async draft(input: DraftInput): Promise<{ status: 'READY' | 'ERROR'; error: string | null }> {
    const { upstreams, syncService, syncRepository } = this.deps;
    const invoice = await upstreams
      .get<TaxDocumentRow>(
        'order',
        `/internal/invoices/accounting/one?no=${encodeURIComponent(input.invoiceNo)}`,
      )
      .catch((err: unknown) => {
        if (err instanceof UpstreamRefusal && err.statusCode === 404) return null;
        throw err;
      });
    const quotes =
      input.lots.length === 0
        ? []
        : await upstreams.post<Quote[]>('vendor', '/internal/settlements/quotes', {
            lots: input.lots.map((l) => ({
              allocationId: l.allocationId,
              vendorId: l.vendorId,
              variantId: l.variantId,
              qty: l.qty,
              unitPricePaise: l.unitPricePaise,
              vendorDiscountPaise: l.vendorDiscountPaise,
              farmxDiscountPaise: l.farmxDiscountPaise,
              gstRate: l.gstRate,
            })),
          });
    const quoteOf = new Map(quotes.map((q) => [q.allocationId, q]));

    const problems = new Set<string>();
    const purchases: DraftPurchase[] = [];
    if (invoice?.shipmentId !== input.shipmentId)
      problems.add(`Invoice ${input.invoiceNo} was not found for this shipment`);
    for (const l of input.lots) {
      const q = quoteOf.get(l.allocationId);
      if (q?.ok !== true) {
        problems.add(
          `${l.sku ?? 'A product'}: ${WHY[q?.reason ?? ''] ?? 'no price from the vendor service'}`,
        );
        continue;
      }
      const amounts = omit(q, 'ok');
      purchases.push({
        ...amounts,
        vendorId: l.vendorId,
        sku: l.sku,
        qty: l.qty,
        atDispatch: l.atDispatch,
      });
    }

    await upstreams.warehouseFacts();
    return syncService.inContext(async (ctx) => {
      try {
        if (purchases.length > 0) ctx.gstinOf(input.warehouseId);
      } catch (err) {
        if (!(err instanceof CannotPost)) throw err;
        problems.add(err.message);
      }
      const error = problems.size === 0 ? null : [...problems].join('; ').slice(0, 500);
      const shipment = omit(input, 'lots');
      await syncRepository.putDraft(ctx.tx, {
        ...shipment,
        status: error === null ? 'READY' : 'ERROR',
        error,
        purchases,
      });
      if (invoice?.shipmentId === input.shipmentId) await putTaxDocument(ctx, invoice);
      if (error === null) await syncRepository.clear(ctx.tx, 'DRAFT', [input.shipmentId]);
      else
        await syncRepository.raise(ctx.tx, {
          kind: 'DRAFT',
          refKey: input.shipmentId,
          subject: `Shipment ${input.shipmentNo} cannot leave`,
          detail: error,
        });
      return { status: error === null ? ('READY' as const) : ('ERROR' as const), error };
    });
  }
}
