import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istAt, istDay } from '../../adapters/clock.js';
import type { VendorCaller } from '../../middleware/guards.js';
import { addMonths } from './insights.rules.js';

const SECTION_TIMEOUT_MS = 800;
const TTL_SECONDS = 60;
const MAX_MONTHS = 24;

interface Hit { kind: 'SKU' | 'BATCH' | 'CONSIGNMENT' | 'PO' | 'CAMPAIGN' | 'LEAD'; id: string; title: string; subtitle: string | null; consignmentId?: string | null }
type Unavailable = 'NOT_PERMITTED' | 'NOT_AVAILABLE';

const timeout = <T>(p: Promise<T>): Promise<T | null> =>
  Promise.race([p, new Promise<null>((resolve) => setTimeout(() => { resolve(null); }, SECTION_TIMEOUT_MS))]);

/** A field executive without `vendor_leads.manage` sees own leads only, so never the vendor-wide queue. */
const seesAllLeads = (vc: VendorCaller) => vc.has('vendor_leads.view') && (vc.has('vendor_leads.manage') || !vc.has('vendor_leads.field'));

/**
 * D-79 P10 vendor home (#36) and global search (#15). Every section loads in parallel with an
 * 800 ms budget; a slow or failed one is null (`unavailable.<section> = NOT_AVAILABLE`), a section the
 * user may not see is null too (`NOT_PERMITTED`). Sections are vendor-wide and cached 60 s in Redis
 * per vendor; nothing per-user is cached. Search asks each owner for ≤ 5 own records.
 */
export class HomeService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'upstreams' | 'redis' | 'liquidationService' | 'settlementVendor' | 'settlementSales' | 'licencesService' | 'catalogueService' | 'quotationsService' | 'config' | 'logger'
    >,
  ) {}

  private async section<T>(vendorId: string, key: string, load: () => Promise<T>): Promise<T | null> {
    const ck = `vendor:home:${vendorId}:${key}`;
    try {
      const hit = await this.deps.redis.get(ck);
      if (hit !== null) return JSON.parse(hit) as T;
    } catch (err) {
      this.deps.logger.warn({ err }, 'home cache unavailable');
    }
    const value = await timeout(load()).catch((err: unknown) => {
      this.deps.logger.warn({ err, section: key }, 'home section unavailable');
      return null;
    });
    if (value !== null) await this.deps.redis.set(ck, JSON.stringify(value), 'EX', TTL_SECONDS).catch(() => undefined);
    return value;
  }

  private async settlement(vendorId: string) {
    const today = istDay();
    const [s, runs] = await Promise.all([this.deps.settlementVendor.summary(vendorId), this.deps.settlementVendor.runs(vendorId, { from: today, to: today, limit: 20 })]);
    const sum = (pick: (status: string) => boolean) => runs.items.filter((r) => pick(r.status)).reduce((n, r) => n + Number(r.net), 0).toFixed(2);
    return {
      settledToday: sum((st) => st === 'PAID'),
      inTodaysRun: sum((st) => st === 'SCHEDULED' || st === 'PROCESSING'),
      deductions: s.deductions,
      nextPayout: s.nextPayout === null ? null : { at: istAt(s.nextPayout.date, this.deps.config.SETTLEMENT_CUTOFF_IST).toISOString(), amount: s.nextPayout.amount, account: s.nextPayout.accountMasked },
      runClosesAt: istAt(today, this.deps.config.SETTLEMENT_CUTOFF_IST).toISOString(),
    };
  }

  /** Units sold per month in the range against the same month a year earlier. */
  private async offtake(vendorId: string, months: readonly string[]) {
    const first = months[0] ?? istDay().slice(0, 7);
    const rows = await this.deps.settlementSales.monthTotals(vendorId, `${addMonths(first, -12)}-01`);
    const by = new Map(rows.map((r) => [fromDateColumn(r.month).slice(0, 7), r.qty]));
    return months.map((m) => ({ month: m, thisYear: by.get(m) ?? 0, lastYear: by.get(addMonths(m, -12)) ?? 0 }));
  }

  private monthsOf(q: { from?: string; to?: string }): string[] {
    const to = (q.to ?? istDay()).slice(0, 7);
    let from = (q.from ?? `${addMonths(to, -11)}-01`).slice(0, 7);
    if (from > to) from = to;
    const out: string[] = [];
    for (let m = from; m <= to && out.length < MAX_MONTHS; m = addMonths(m, 1)) out.push(m);
    return out;
  }

  async dashboard(vc: VendorCaller, q: { from?: string; to?: string }) {
    const v = vc.vendorId;
    const finance = vc.has('vendor_finance.view');
    const ads = vc.has('vendor_ads.view');
    const leads = seesAllLeads(vc);
    const months = this.monthsOf(q);
    const skip = Promise.resolve(null);
    const [position, stock, settlement, adsView, leadView, licences, offtake, checks] = await Promise.all([
      this.section(v, 'position', () => this.deps.upstreams.call<{ position: { state: string; value: string; units: number }[] }>('warehouse', 'GET', `/internal/wms/vendor-stock/${v}/position`).then((r) => r.position)),
      this.section(v, 'stock', () => this.deps.liquidationService.home(v)),
      finance ? this.section(v, 'settlement', () => this.settlement(v)) : skip,
      ads ? this.section(v, 'ads', () => this.deps.upstreams.call<{ walletBalance: string; liveBookings: number; nextPremium: unknown[] }>('ads', 'GET', `/internal/ads/advertisers/by-vendor/${v}/summary`)) : skip,
      leads ? this.section(v, 'leads', () => this.deps.upstreams.call<{ openLeads: number; leads: unknown[] }>('call', 'GET', `/internal/calls/vendors/${v}/summary`)) : skip,
      this.section(v, 'licences', () => this.deps.licencesService.expiring(v)),
      this.section(v, `offtake:${months[0] ?? ''}:${months.at(-1) ?? ''}`, () => this.offtake(v, months)),
      this.section(v, 'checks', () => this.deps.catalogueService.pendingChecks(v)),
    ]);
    const unavailable: Record<string, Unavailable> = {};
    const mark = (name: string, value: unknown, allowed = true) => {
      if (!allowed) unavailable[name] = 'NOT_PERMITTED';
      else if (value === null) unavailable[name] = 'NOT_AVAILABLE';
    };
    mark('position', position);
    mark('stock', stock);
    mark('settlement', settlement, finance);
    mark('ads', adsView, ads);
    mark('leads', leadView, leads);
    mark('licences', licences);
    mark('offtake', offtake);
    return {
      asOf: new Date().toISOString(),
      position,
      settlement,
      ads: adsView,
      flagged: stock?.flagged ?? null,
      leads: leadView?.leads ?? null,
      licences,
      stockByNode: stock?.stockByNode ?? null,
      expiry: stock?.expiry ?? null,
      projectedWriteOff: stock?.projectedWriteOff ?? null,
      offtake,
      counts: {
        ...(checks === null ? {} : { catalogueChecks: checks }),
        ...(stock === null ? {} : { flaggedBatches: stock.flaggedCount }),
        ...(leadView === null ? {} : { openLeads: leadView.openLeads }),
      },
      unavailable,
    };
  }

  /** #15 own SKUs, batches, consignments, POs, campaigns and leads (≤ 5 per owner); another vendor's never match. */
  async search(vc: VendorCaller, text: string): Promise<Hit[]> {
    const q = text.trim();
    const v = vc.vendorId;
    const ask = async (load: () => Promise<Hit[]>): Promise<Hit[]> => (await timeout(load()).catch(() => null)) ?? [];
    const enc = encodeURIComponent(q);
    const groups = await Promise.all([
      ask(async () => {
        const needle = q.toLowerCase();
        return (await this.deps.catalogueService.suppliedItems(v))
          .filter((i) => i.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(needle)) || i.name.toLowerCase().startsWith(needle))
          .slice(0, 5)
          .map((i) => ({ kind: 'SKU' as const, id: i.variantId, title: i.name, subtitle: i.pack || null }));
      }),
      ask(() => this.deps.upstreams.call<Hit[]>('warehouse', 'GET', `/internal/wms/vendor-stock/${v}/search?q=${enc}`)),
      vc.has('vendor_portal.procurement') ? ask(() => this.deps.quotationsService.searchPos(v, q)) : Promise.resolve([]),
      vc.has('vendor_ads.view') ? ask(() => this.deps.upstreams.call<Hit[]>('ads', 'GET', `/internal/ads/advertisers/by-vendor/${v}/search?q=${enc}`)) : Promise.resolve([]),
      seesAllLeads(vc) ? ask(() => this.deps.upstreams.call<Hit[]>('call', 'GET', `/internal/calls/vendors/${v}/search?q=${enc}`)) : Promise.resolve([]),
    ]);
    return groups.flat();
  }
}
