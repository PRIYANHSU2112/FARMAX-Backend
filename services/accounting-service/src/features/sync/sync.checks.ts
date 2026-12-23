import type { Cradle } from '@fastify/awilix';

import { istDay, monthOf } from '../../shared/clock.js';
import type { SyncContext } from './sync.context.js';
import { undispatchedFact } from './sync.sales.js';

const HOUR_MS = 3_600_000;

interface VendorSku {
  vendorId: string;
  variantId: string;
  vendorName: string;
  sku: string | null;
  qty: number;
}

/** Things Finance must see that no single record raises. Each check opens and closes its own items. */
export class SyncChecks {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'syncRepository'
      | 'documentsRepository'
      | 'ledgerRepository'
      | 'runInTransaction'
      | 'upstreams'
      | 'logger'
    >,
  ) {}

  /** Runs every check; one that cannot reach a service leaves its items as they are. */
  async all(): Promise<void> {
    for (const check of [() => this.unsold(), () => this.rates()])
      try {
        await check();
      } catch (err) {
        this.deps.logger.warn({ err }, 'accounting check skipped');
      }
  }

  /** Sources nobody could read for hours. */
  async sources(
    late: readonly { key: string; name: string; lastOkAt: Date | null; lastError: string | null }[],
  ) {
    await this.deps.runInTransaction((tx) =>
      this.deps.syncRepository.match(
        tx,
        'SOURCE',
        late.map((s) => ({
          refKey: s.key,
          source: s.key,
          subject: `${s.name} not up to date`,
          detail:
            `Last read ${s.lastOkAt === null ? 'never' : s.lastOkAt.toISOString()}. ${s.lastError ?? ''}`.trim(),
        })),
      ),
    );
  }

  /** Goods left, but no sale is in the books. */
  async unsold(): Promise<void> {
    const rows = await this.deps.syncRepository.unsold(new Date(Date.now() - 2 * HOUR_MS), 200);
    await this.deps.runInTransaction((tx) =>
      this.deps.syncRepository.match(
        tx,
        'SALE',
        rows.map((r) => ({
          refKey: r.shipmentId,
          subject: `Shipment ${r.shipmentNo} left without a sale in the books`,
          detail:
            r.invoiceNo === ''
              ? 'It has no invoice. Issue it on the Shipments page.'
              : `Invoice ${r.invoiceNo} was not read from order-service yet.`,
        })),
      ),
    );
  }

  /** Vendor goods in stock that could not leave: no agreed rate. */
  async rates(): Promise<void> {
    const { upstreams } = this.deps;
    const stock = await upstreams.get<VendorSku[]>(
      'warehouse',
      '/internal/wms/accounting/vendor-skus',
    );
    const missing: VendorSku[] = [];
    for (let i = 0; i < stock.length; i += 500) {
      const pairs = stock.slice(i, i + 500);
      const terms = await upstreams.post<{ term: object | null }[]>(
        'vendor',
        '/internal/settlements/terms/of',
        { pairs: pairs.map(({ vendorId, variantId }) => ({ vendorId, variantId })) },
      );
      missing.push(...pairs.filter((_, n) => terms[n]?.term === null));
    }
    await this.deps.runInTransaction((tx) =>
      this.deps.syncRepository.match(
        tx,
        'RATE',
        missing.map((m) => ({
          refKey: `${m.vendorId}:${m.variantId}`,
          subject: `No vendor rate: ${m.sku ?? 'a product'} from ${m.vendorName}`,
          detail: 'In stock, but it cannot be sold: add the rate under Settlements → Vendor terms.',
        })),
      ),
    );
  }

  /** Posts the GST of invoices whose goods had not left by the end of the last `months` months. */
  async undispatched(
    months: number,
    inContext: (work: (ctx: SyncContext) => Promise<number>) => Promise<number>,
  ): Promise<number> {
    const month = monthOf(istDay());
    let posted = 0;
    for (let back = months; back >= 1; back -= 1) {
      const first = new Date(
        Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 - back, 1),
      );
      const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0));
      posted += await inContext(async (ctx) => {
        const rows = await ctx.documents.undispatched(ctx.tx, first, last);
        for (const inv of rows) ctx.post(undispatchedFact(inv));
        return rows.length;
      });
    }
    return posted;
  }
}
