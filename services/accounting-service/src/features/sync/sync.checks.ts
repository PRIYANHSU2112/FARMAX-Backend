import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, lastDayOf, monthOf, toDateColumn } from '../../shared/clock.js';
import { ruleOn } from '../rules/index.js';
import type { SyncContext } from './sync.context.js';
import { gatewayIssues } from './sync.gateway.js';
import { undispatchedFact } from './sync.sales.js';
import type { GatewayAttention, GatewaySummary } from './sync.types.js';

const HOUR_MS = 3_600_000;

type InContext = (work: (ctx: SyncContext) => Promise<number>) => Promise<number>;

/** The last `count` finished months, oldest first. */
const pastMonths = (count: number): string[] => {
  const now = monthOf(istDay());
  return Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(Number(now.slice(0, 4)), Number(now.slice(5, 7)) - 1 - count + i, 1))
      .toISOString()
      .slice(0, 7),
  );
};

/** Input GST of a purchase must be given back when it is unpaid for 180 days: warn a month before. */
const UNPAID_DAYS = 150;

/** A returned unit or lost goods should be decided within these days. */
const UNDECIDED_DAYS = 3;

/** What waits for a person in a warehouse, so a vendor is neither paid nor charged. */
export interface Waiting {
  kind: 'RETURN' | 'LOSS' | 'COUNT';
  key: string;
  no: string;
  about: string;
  warehouseName: string;
  since: string;
  units: number;
}
const WAITING: Record<Waiting['kind'], (w: Waiting) => { subject: string; detail: string }> = {
  RETURN: (w) => ({
    subject: `Return ${w.no}: ${String(w.units)} units not decided`,
    detail: `Back at ${w.warehouseName} since ${istDay(new Date(w.since))} (shipment ${w.about}). The vendor is neither paid nor charged for them until the warehouse decides who bears them: Returns page, or the quality hold.`,
  }),
  LOSS: (w) => ({
    subject: `Loss case ${w.no}: ${String(w.units)} units missing`,
    detail: `Shipment ${w.about}, ${w.warehouseName}, open since ${istDay(new Date(w.since))}. Their vendor payable stays "not due" until a second person confirms who bears the loss.`,
  }),
  COUNT: (w) => ({
    subject: `Batch ${w.no}: ${String(w.units)} vendor units less after counts`,
    detail: `Stock of ${w.about} at ${w.warehouseName}, first taken off on ${istDay(new Date(w.since))}. No loss is booked and the vendor is not paid for them. If they are gone, add them back and write them off, so that who bears it is on record.`,
  }),
};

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
      | 'ledgerPosting'
      | 'rulesService'
      | 'runInTransaction'
      | 'upstreams'
      | 'logger'
    >,
  ) {}

  /** The checks nobody waits for: every night. */
  all(): Promise<void> {
    return this.each([
      () => this.unsold(),
      () => this.rates(),
      () => this.unpaid(),
      () => this.waiting(),
    ]);
  }

  /** With every hourly read. */
  hourly(): Promise<void> {
    return this.each([() => this.gateway()]);
  }

  /** One that cannot reach a service leaves its items as they are. */
  private async each(checks: readonly (() => Promise<void>)[]): Promise<void> {
    for (const check of checks)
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

  /** Vendor goods bought long ago and not paid (on hold, never confirmed as delivered), and old bills. */
  async unpaid(): Promise<void> {
    const since = new Date(Date.now() - UNPAID_DAYS * 24 * HOUR_MS);
    const before = since.toISOString();
    const rows = await this.deps.upstreams.get<
      { vendorId: string; since: string; amountPaise: number; payables: number }[]
    >('vendor', `/internal/settlements/accounting/unpaid-since?before=${before}`);
    await this.deps.runInTransaction(async (tx) => {
      const items = [];
      for (const r of rows) {
        const party = await this.deps.ledgerPosting.party(tx, {
          type: 'VENDOR',
          refId: r.vendorId,
        });
        const [vendor] = await this.deps.ledgerRepository.parties(tx, [party]);
        items.push({
          refKey: `unpaid:${r.vendorId}`,
          subject: `${vendor?.name ?? 'A vendor'}: not paid for ${String(UNPAID_DAYS)} days`,
          detail: `₹${(r.amountPaise / 100).toLocaleString('en-IN')} for goods bought since ${istDay(new Date(r.since))} (${String(r.payables)} payables). Pay it or close it: after 180 days unpaid, its input GST must be given back.`,
        });
      }
      for (const b of await this.deps.documentsRepository.unpaidBills(tx, istDay(since)))
        items.push({
          refKey: `bill:${b.id}`,
          subject: `Bill ${b.docNo} of ${b.partyName ?? 'a supplier'}: not paid for ${String(UNPAID_DAYS)} days`,
          detail: `₹${(Number(b.duePaise - b.paidPaise) / 100).toLocaleString('en-IN')} open${b.reference === null ? '' : `, their number ${b.reference}`}, dated ${fromDateColumn(b.docDate)}. Pay it: after 180 days unpaid, its input GST must be given back.`,
        });
      await this.deps.syncRepository.match(tx, 'PAYABLE', items);
    });
  }

  /** Returned and lost goods nobody has decided about, and vendor stock that went missing in a count. */
  async waiting(): Promise<void> {
    const before = new Date(Date.now() - UNDECIDED_DAYS * 24 * HOUR_MS).toISOString();
    const rows = await this.deps.upstreams.get<Waiting[]>(
      'warehouse',
      `/internal/wms/accounting/waiting?before=${before}`,
    );
    await this.deps.runInTransaction((tx) =>
      this.deps.syncRepository.match(
        tx,
        'STOCK',
        rows.map((w) => ({
          refKey: `${w.kind.toLowerCase()}:${w.key}`,
          ...WAITING[w.kind](w),
        })),
      ),
    );
  }

  /** Money Razorpay has not paid, or paid without telling us what for. */
  async gateway(): Promise<void> {
    const { upstreams } = this.deps;
    const [summary, attention] = await Promise.all([
      upstreams.get<GatewaySummary>('payment', '/internal/payments/settlements/summary'),
      upstreams.get<GatewayAttention>('payment', '/internal/payments/settlements/attention'),
    ]);
    await this.deps.runInTransaction((tx) =>
      this.deps.syncRepository.match(tx, 'GATEWAY', gatewayIssues(summary, attention)),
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
  async undispatched(months: number, inContext: InContext): Promise<number> {
    let posted = 0;
    for (const month of pastMonths(months))
      posted += await inContext(async (ctx) => {
        const rows = await ctx.documents.undispatched(
          ctx.tx,
          toDateColumn(`${month}-01`),
          toDateColumn(lastDayOf(month)),
        );
        for (const inv of rows) ctx.post(undispatchedFact(inv));
        return rows.length;
      });
    return posted;
  }

  /**
   * When the CA counts points as a liability: at each month end the liability becomes what the
   * customers' points are worth that night. Switched off again, it goes back to zero.
   */
  async points(months: number, inContext: InContext): Promise<number> {
    const { ledgerRepository, rulesService, runInTransaction, upstreams } = this.deps;
    const rules = await rulesService.load();
    const { startsOn } = await runInTransaction((tx) => ledgerRepository.gate(tx));
    let posted = 0;
    // The liability of the months before the books began is inside the opening balances.
    for (const month of pastMonths(months).filter((m) => m >= monthOf(startsOn ?? '2000-01-01'))) {
      const last = lastDayOf(month);
      const key = `points:${month}`;
      const booked = -(await ledgerRepository.balanceOf('POINTS_LIABILITY', last));
      const on = ruleOn(rules, 'points.liability', last) === true;
      if ((!on && booked === 0) || (await ledgerRepository.journalOf(key)) !== null) continue;
      // Midnight in India is 18:30 UTC of the day before.
      const until = `${last}T18:30:00.000Z`;
      const { pointsPaise } = on
        ? await upstreams.get<{ pointsPaise: number }>(
            'wallet',
            `/internal/wallet/accounting/totals?at=${until}`,
          )
        : { pointsPaise: 0 };
      const change = pointsPaise - booked;
      posted += await inContext((ctx) => {
        ctx.post({
          key,
          type: 'POINTS',
          no: month,
          date: last,
          text: `Reward points customers hold at the end of ${month}`,
          legs: [
            { account: 'REWARDS_EXPENSE', dr: change },
            { account: 'POINTS_LIABILITY', cr: change },
          ],
        });
        return Promise.resolve(change === 0 ? 0 : 1);
      });
    }
    return posted;
  }
}
