import { createHash } from 'node:crypto';

import { previousRange } from '@farmx/common/stats';
import type { Paginated } from '@farmx/common/types';
import type { EventEnvelope, OrderPaidV1, SupportTicketCreatedV1 } from '@farmx/infra/events';
import { adsKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import { addDays, fromDateColumn, istDay } from '../../adapters/clock.js';
import type { EventHandlerMap } from '../../adapters/events.js';
import { rupees, toPaise } from '../../adapters/money.js';
import type { InsightFilter } from '../bookings/index.js';
import { RETURN_CODES } from '../creatives/index.js';
import type { PricedCode } from '../placements/index.js';
import { ratio } from '../reports/index.js';
import {
  type AdMetrics,
  type NetRevenueMetrics,
  toAdMetrics,
  toNetRevenue,
} from './insights.metrics.js';

type Deps = Pick<
  Cradle,
  | 'insightsRepository'
  | 'bookingsService'
  | 'trackingService'
  | 'seatsService'
  | 'invoicesService'
  | 'walletService'
  | 'adjustmentsService'
  | 'creativesService'
  | 'advertisersService'
  | 'placementsService'
  | 'audiencesService'
  | 'farmClient'
  | 'redis'
  | 'logger'
  | 'config'
>;

export interface Range {
  from: string;
  to: string;
}

/** One Ad Results row: a booking's delivery and outcomes inside the range. */
export interface ResultRow {
  id: string;
  bookingNo: string;
  advertiserId: string;
  advertiser: string | null;
  placementCode: string | null;
  objective: string;
  status: string;
  startDate: string | null;
  endDate: string | null;
  makeGoodOf: string | null;
  impressions: number;
  uniqueFarms: number;
  clicks: number;
  ctr: number | null;
  addToCarts: number;
  salesCalls: number;
  orders: number;
  gmv: string;
  spend: string;
  roas: number | null;
  resultsFinal: boolean;
}

const CACHE_SECONDS = 60;
const TOP_ADVERTISERS = 5;
/** Guide thresholds (calibrate on the first 90 days of real data). */
const FILL_HIGH = 0.8;
const FILL_LOW = 0.3;
const CREDITS_HIGH = 0.05;
const CONCENTRATION_HIGH = 0.5;
/** Break-even ROAS at a 20 % margin (1 ÷ margin). */
const BREAK_EVEN_ROAS = 5;
const sumBig = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n);
const istStart = (day: string) => new Date(`${day}T00:00:00+05:30`);
const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return (
    Math.round(
      (s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2) * 100,
    ) / 100
  );
};
const hours = (seconds: number | null) =>
  seconds === null ? null : Math.round((seconds / 3600) * 10) / 10;

/**
 * Admin ads insights (D-73, guide 2.3 – 2.5, screens 4.8 / 4.9): booking and wallet stats, Ad
 * Results, Ad Revenue (take rate, fill heat grid, concentration, alerts) and Ad Health (funnel,
 * review speed, return codes, pause causes). Also keeps the platform day counters (marketplace
 * GMV, ad tickets, audience steps, opt-out share) that no ads table holds.
 */
export class InsightsService {
  constructor(private readonly deps: Deps) {}

  private async cached<T>(page: string, key: unknown, build: () => Promise<T>): Promise<T> {
    const redisKey = adsKeys.insights(
      page,
      createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32),
    );
    const hit = await this.deps.redis.get(redisKey).catch(() => null);
    if (hit !== null) return JSON.parse(hit) as T;
    const value = await build();
    await this.deps.redis
      .set(redisKey, JSON.stringify(value), 'EX', CACHE_SECONDS)
      .catch(() => undefined);
    return value;
  }

  // ── Stats on list pages ──

  async bookingStats(r: Range) {
    const reads = this.deps.bookingsService.reportReads;
    const [rows, queue] = await Promise.all([
      reads.createdStats(istStart(r.from), istStart(addDays(r.to, 1))),
      reads.queueCounts(new Date()),
    ]);
    const byStatus = Object.fromEntries(rows.map((x) => [x.status, x.n]));
    return {
      ...r,
      total: rows.reduce((a, x) => a + x.n, 0),
      byStatus,
      paidValue: rupees(sumBig(rows.map((x) => x.paidPaise))),
      refunded: rupees(sumBig(rows.map((x) => x.refundedPaise))),
      inReviewNow: queue.reduce((a, q) => a + q.waiting, 0),
      overdueNow: queue.reduce((a, q) => a + q.overdue, 0),
    };
  }

  async walletStats(r: Range) {
    const reads = this.deps.walletService.reportReads;
    const [float, flows] = await Promise.all([
      reads.float(),
      reads.flows(istStart(r.from), istStart(addDays(r.to, 1))),
    ]);
    const flow = (kind: string, bucket = 'CASH') =>
      flows.find((f) => f.kind === kind && f.bucket === bucket)?.amountPaise ?? 0n;
    return {
      ...r,
      float: {
        wallets: float.wallets,
        cash: rupees(float.cashPaise),
        bonus: rupees(float.bonusPaise),
        total: rupees(float.cashPaise + float.bonusPaise),
      },
      /** Each wallet against the balance after its last ledger entry: 0 = in step. */
      reconciliation: {
        gap: rupees(float.gapPaise),
        walletsOff: float.walletsOff,
        inStep: float.gapPaise === 0n,
      },
      topUps: rupees(flow('TOP_UP')),
      bonusGiven: rupees(flow('BONUS', 'BONUS')),
      spent: rupees(-flow('BOOKING') - flow('BOOKING', 'BONUS')),
      refundedToWallet: rupees(flow('REFUND') + flow('CREDIT') + flow('RELEASE')),
      paidOut: rupees(-flow('PAYOUT')),
      flows: flows.map((f) => ({
        kind: f.kind,
        bucket: f.bucket,
        amount: rupees(f.amountPaise),
        entries: f.entries,
      })),
    };
  }

  // ── Ad Results (one row per booking serving in the range) ──

  async results(
    query: Range & {
      advertiserId?: string;
      placementCode?: string;
      cursor?: string;
      limit: number;
    },
  ): Promise<Paginated<ResultRow>> {
    const page = await this.deps.bookingsService.reportReads.servedPage(query);
    const bookingIds = page.items.map((b) => b.id);
    const scope = { bookingIds, from: query.from, to: query.to };
    const [delivery, outcomes, spend, names] = await Promise.all([
      this.deps.trackingService.delivery(scope, 'booking'),
      this.deps.trackingService.outcomes(scope, 'booking'),
      this.deps.bookingsService.reportReads.spend({ bookingIds }, query.from, query.to),
      this.deps.advertisersService.namesOf(page.items.map((b) => b.advertiserId)),
    ]);
    const del = new Map(delivery.map((d) => [d.key, d]));
    const out = new Map(outcomes.map((o) => [o.key, o]));
    const spent = new Map<string, bigint>();
    for (const s of spend) spent.set(s.bookingId, (spent.get(s.bookingId) ?? 0n) + s.spentPaise);
    return {
      ...page,
      items: page.items.map((b) => {
        const d = del.get(b.id);
        const o = out.get(b.id);
        const gmv = (o?.gmvPaise ?? 0n) + (o?.leadGmvPaise ?? 0n);
        const cost = spent.get(b.id) ?? 0n;
        return {
          id: b.id,
          bookingNo: b.bookingNo,
          advertiserId: b.advertiserId,
          advertiser: names.get(b.advertiserId) ?? null,
          placementCode: b.placementCode,
          objective: b.objective,
          status: b.status,
          startDate: b.startDate === null ? null : fromDateColumn(b.startDate),
          endDate: b.endDate === null ? null : fromDateColumn(b.endDate),
          makeGoodOf: b.makeGoodOf,
          impressions: d?.impressions ?? 0,
          uniqueFarms: d?.farms ?? 0,
          clicks: d?.clicks ?? 0,
          ctr: ratio(d?.clicks ?? 0, d?.impressions ?? 0),
          addToCarts: d?.addToCarts ?? 0,
          salesCalls: o?.leads ?? 0,
          orders: (o?.orders ?? 0) + (o?.leadOrders ?? 0),
          gmv: rupees(gmv),
          spend: rupees(cost),
          roas: ratio(gmv, cost, 2),
          resultsFinal: b.resultsFinalAt !== null,
        };
      }),
    };
  }

  // ── Ad Revenue (platform owner, screen 4.8) ──

  revenue(r: Range) {
    // 'revenue.v2': the D-76 `delivery` totals were added; older cached copies lack them.
    return this.cached('revenue.v2', r, () => this.buildRevenue(r));
  }

  /** D-76 #68–#71 (Ads › Overview): K13 seat fill, fare vs base, views, taps, ad orders. */
  metrics(r: Range): Promise<AdMetrics> {
    return this.cached('metrics', r, async () => {
      const prev = previousRange(r);
      const [cur, before, oc, op, card] = await Promise.all([
        this.revenue(r),
        this.revenue(prev),
        this.deps.trackingService.adOrders(istStart(r.from), istStart(addDays(r.to, 1))),
        this.deps.trackingService.adOrders(istStart(prev.from), istStart(addDays(prev.to, 1))),
        this.deps.placementsService.cardInForce(),
      ]);
      const band = card === null ? null : card.config.clamp;
      return toAdMetrics(r, cur, before, { cur: oc, prev: op }, band, new Date().toISOString());
    });
  }

  /** D-76 #4 (Reports › Marketplace): net revenue; only the ad part exists today. */
  async netRevenue(r: Range): Promise<NetRevenueMetrics> {
    const [cur, before] = await Promise.all([this.revenue(r), this.revenue(previousRange(r))]);
    return toNetRevenue(r, cur, before, new Date().toISOString());
  }

  private async buildRevenue(r: Range) {
    const reads = this.deps.bookingsService.reportReads;
    const toEnd = istStart(addDays(r.to, 1));
    const [rev, sold, credits, activity, segments, fill, float, counters, card, tree] =
      await Promise.all([
        reads.revenue(r.from, r.to),
        reads.soldBookings(r.from, r.to),
        this.deps.invoicesService.reportReads.creditTotals(istStart(r.from), toEnd),
        reads.activity(toEnd),
        reads.auctionSegments(addDays(r.to, -27), r.to),
        this.deps.seatsService.reportReads.fill(r.from, r.to),
        this.deps.walletService.reportReads.float(),
        this.deps.insightsRepository.totals(r.from, r.to),
        this.deps.placementsService.cardInForce(),
        this.deps.audiencesService.territories(),
      ]);
    const of = (by: string) => rev.filter((x) => x.by === by);
    const all = of('all')[0];
    const recognised = all?.recognisedPaise ?? 0n;
    const net = recognised - credits.requestsPaise;
    const scope = { bookingIds: sold.map((s) => s.id), from: r.from, to: r.to };
    const [[delivery], outcomes] = await Promise.all([
      this.deps.trackingService.delivery(scope, 'all'),
      this.deps.trackingService.outcomes(scope, 'booking'),
    ]);

    // Median vendor ROAS: attributed GMV ÷ recognised spend per advertiser.
    const advertiserOf = new Map(sold.map((s) => [s.id, s.advertiserId]));
    const gmvOf = new Map<string, bigint>();
    for (const o of outcomes) {
      const a = advertiserOf.get(o.key);
      if (a !== undefined) gmvOf.set(a, (gmvOf.get(a) ?? 0n) + o.gmvPaise + o.leadGmvPaise);
    }
    const byAdvertiser = of('advertiser').sort((a, b) =>
      b.recognisedPaise > a.recognisedPaise ? 1 : b.recognisedPaise < a.recognisedPaise ? -1 : 0,
    );
    const roasList = byAdvertiser
      .filter((a) => a.recognisedPaise > 0n)
      .map((a) => Number(gmvOf.get(a.key) ?? 0n) / Number(a.recognisedPaise));
    const top = byAdvertiser.slice(0, TOP_ADVERTISERS);
    const names = await this.deps.advertisersService.namesOf(top.map((t) => t.key));
    const topShare = ratio(sumBig(top.map((t) => t.recognisedPaise)), recognised);
    const others = byAdvertiser.slice(TOP_ADVERTISERS);

    // Fill: seats sold ÷ seats on offer (capacity × categories in use × mandals × days in range).
    const mandals = tree.reduce((a, t) => a + t.mandals.length, 0);
    const daysIn = (week: string) => {
      let n = 0;
      for (let i = 0; i < 7; i += 1) {
        const d = addDays(week, i);
        if (d >= r.from && d <= r.to) n += 1;
      }
      return n;
    };
    const capacityOf = (code: string) => card?.config.placements[code as PricedCode]?.capacity ?? 0;
    const heat = fill
      .map((f) => {
        const offered =
          capacityOf(f.placementCode) * Math.max(1, f.scopes) * mandals * daysIn(f.week);
        return {
          placementCode: f.placementCode,
          weekStart: f.week,
          sold: f.sold,
          offered,
          fill: ratio(f.sold, offered),
        };
      })
      .sort(
        (a, b) =>
          a.placementCode.localeCompare(b.placementCode) || a.weekStart.localeCompare(b.weekStart),
      );
    const soldSeats = heat.reduce((a, h) => a + h.sold, 0);
    const offeredSeats = heat.reduce((a, h) => a + h.offered, 0);

    const placements = [...new Set(heat.map((h) => h.placementCode))];
    const alerts: { code: string; placementCode?: string; value?: number }[] = [];
    for (const p of placements) {
      const weeks = heat.filter((h) => h.placementCode === p);
      const last4 = weeks.slice(-4);
      if (last4.length === 4 && last4.every((w) => (w.fill ?? 0) >= FILL_HIGH))
        alerts.push({ code: 'RAISE_BASE_FARE', placementCode: p, value: last4.at(-1)?.fill ?? 0 });
      const avg = ratio(
        weeks.reduce((a, w) => a + w.sold, 0),
        weeks.reduce((a, w) => a + w.offered, 0),
      );
      if (avg !== null && avg < FILL_LOW)
        alerts.push({ code: 'REVIEW_PLACEMENT_PRICE', placementCode: p, value: avg });
    }
    const creditsRatio = ratio(credits.allPaise, recognised);
    if (creditsRatio !== null && creditsRatio > CREDITS_HIGH)
      alerts.push({ code: 'CHECK_CREDITS', value: creditsRatio });
    if (topShare !== null && topShare > CONCENTRATION_HIGH)
      alerts.push({ code: 'CONCENTRATION_RISK', value: topShare });
    const medianRoas = median(roasList);
    if (medianRoas !== null && medianRoas < BREAK_EVEN_ROAS)
      alerts.push({ code: 'VENDOR_ROAS_BELOW_BREAK_EVEN', value: medianRoas });
    if (segments.length > 0) alerts.push({ code: 'AUCTION_READY', value: segments.length });

    const impressions = delivery?.impressions ?? 0;
    return {
      ...r,
      /** Capped views and taps of the bookings sold in the range. */
      delivery: { impressions, clicks: delivery?.clicks ?? 0 },
      kpis: {
        /** Recognised fares of delivered slot-days minus approved credits, before GST. */
        revenue: rupees(net),
        takeRate: ratio(net, counters.gmvPaise),
        marketplaceGmv: rupees(counters.gmvPaise),
        activeAdvertisers: activity.active,
        repeatRate: ratio(activity.repeat, activity.booked),
        fillRate: ratio(soldSeats, offeredSeats),
        medianVendorRoas: medianRoas,
        walletFloat: rupees(float.cashPaise + float.bonusPaise),
        /** Average fare paid ÷ reach base (dynamic pricing works between 0.6 and 2.0). */
        realisedYield:
          all?.yield === null || all?.yield === undefined
            ? null
            : Math.round(all.yield * 100) / 100,
        revenuePer1000: impressions === 0 ? null : rupees((net * 1000n) / BigInt(impressions)),
        creditsRatio,
        top5Share: topShare,
        auctionSegments: segments.length,
      },
      weekly: of('week')
        .sort((a, b) => a.key.localeCompare(b.key))
        .map((w) => ({
          weekStart: w.key,
          revenue: rupees(w.recognisedPaise),
          soldDays: w.soldDays,
        })),
      byPlacement: of('placement')
        .sort((a, b) => a.key.localeCompare(b.key))
        .map((p) => ({
          placementCode: p.key,
          revenue: rupees(p.recognisedPaise),
          soldDays: p.soldDays,
          realisedYield: p.yield === null ? null : Math.round(p.yield * 100) / 100,
        })),
      heatGrid: heat,
      topAdvertisers: [
        ...top.map((t) => ({
          advertiserId: t.key,
          name: names.get(t.key) ?? null,
          revenue: rupees(t.recognisedPaise),
          share: ratio(t.recognisedPaise, recognised),
        })),
        ...(others.length === 0
          ? []
          : [
              {
                advertiserId: null,
                name: `Others (${String(others.length)})`,
                revenue: rupees(sumBig(others.map((o) => o.recognisedPaise))),
                share: ratio(sumBig(others.map((o) => o.recognisedPaise)), recognised),
              },
            ]),
      ],
      auctionSegments: segments.slice(0, 10),
      farmerGuard: {
        optOutRate:
          counters.farms === null || counters.optedOutFarms === null
            ? null
            : ratio(counters.optedOutFarms, counters.farms + counters.optedOutFarms),
        viewsPerFarmPerDay: ratio(impressions, delivery?.farmDays ?? 0, 2),
        adCtr: ratio(delivery?.clicks ?? 0, impressions),
        // Not tracked yet (Future): farmer complaints about ads and organic CTR.
        complaints: null,
        organicCtr: null,
      },
      alerts,
    };
  }

  // ── Ad Health (product owner and review team, screen 4.9 and 2.5) ──

  health(r: Range & InsightFilter) {
    return this.cached('health', r, () => this.buildHealth(r));
  }

  private async buildHealth(r: Range & InsightFilter) {
    const { from, to, ...f } = r;
    const reads = this.deps.bookingsService.reportReads;
    const start = istStart(from);
    const end = istStart(addDays(to, 1));
    const [c, reviews, pauses, queue, underDelivery, counters] = await Promise.all([
      reads.cohort(start, end, f),
      reads.reviewEvents(start, end, f),
      reads.pauseMinutes(from, to, f),
      reads.queueCounts(new Date()),
      this.deps.adjustmentsService.reportReads.underDeliveryCount(start, end),
      this.deps.insightsRepository.totals(from, to),
    ]);
    const sources = await this.deps.creativesService.reportReads.sourceCounts(c.creativeIds);
    const filtered = Object.keys(f).length > 0;
    const steps = [
      ['STARTED', c.started],
      ['OBJECTIVE_CHOSEN', c.started],
      ['AUDIENCE_VALID', c.audienceValid],
      ['SEATS_HELD', c.held],
      ['CREATIVE_SUBMITTED', c.creative],
      ['PAID', c.paid],
      ['LIVE', c.live],
    ] as const;
    const pauseTotal = pauses.reduce((a, p) => a + p.minutes, 0);
    const studio = sources.STUDIO ?? 0;
    const upload = sources.UPLOAD ?? 0;
    return {
      from,
      to,
      filters: f,
      funnel: steps.map(([step, count]) => ({ step, count, share: ratio(count, c.started) })),
      kpis: {
        firstPassApproval: ratio(c.firstPass, c.approved),
        timeToApprovalHours: hours(c.approvalSeconds),
        paymentToLiveHours: hours(c.liveSeconds),
        holdExpiryRate: ratio(c.holdExpired, c.held),
        autoReleaseRate: ratio(c.autoReleased, c.paid),
        // Platform counters have no vendor / placement split: shown only without filters.
        blockedAudienceRate: filtered
          ? null
          : ratio(counters.audienceBlocked, counters.audienceChecks),
        ticketsPer100Bookings: filtered ? null : ratio(counters.adTickets * 100, c.started, 1),
        underDeliveryIncidents: underDelivery,
        studioAdoption: ratio(studio, studio + upload),
      },
      creatives: { studio, upload },
      returnCodes: reviews.codes.map((x) => ({
        code: x.code,
        label: (RETURN_CODES as Record<string, string>)[x.code] ?? x.code,
        count: x.n,
      })),
      pauseCauses: pauses.map((p) => ({
        cause: p.cause,
        minutes: p.minutes,
        share: ratio(p.minutes, pauseTotal),
      })),
      reviews: {
        queue: queue.map((q) => ({ status: q.status, waiting: q.waiting, overdue: q.overdue })),
        decisions: reviews.decisions,
        returnRate: ratio(reviews.returns, reviews.decisions),
        slaMet: ratio(c.slaMet, c.approved),
        clinicalEscalations: reviews.escalations,
      },
    };
  }

  // ── Platform day counters ──

  /** Audience step of a vendor (blocked = under the 25-farm minimum). Never fails the caller. */
  countAudienceStep(blocked: boolean): void {
    const day = istDay();
    const repo = this.deps.insightsRepository;
    void Promise.all([
      repo.bump(day, 'audienceChecks', 1),
      blocked ? repo.bump(day, 'audienceBlocked', 1) : undefined,
    ]).catch((err: unknown) => {
      this.deps.logger.warn({ err }, 'ads audience counter not saved');
    });
  }

  /** Day-open: all active farms and those without offers consent (opt-out rate). */
  async countFarms(day: string = istDay()): Promise<void> {
    try {
      const c = await this.deps.farmClient.audienceCount({
        territoryCodes: [],
        mandalKeys: [],
        pinCodes: [],
        ageBands: [],
        productionTypes: [],
        includeB2c: true,
      });
      await this.deps.insightsRepository.setFarms(day, c.reachable, c.optedOut);
    } catch (err) {
      this.deps.logger.warn({ err, day }, 'ads farm recount failed');
    }
  }

  eventHandlers(): EventHandlerMap {
    const repo = this.deps.insightsRepository;
    const topics = new Set(this.deps.config.ADS_SUPPORT_TOPICS.split(','));
    return {
      // Marketplace GMV for the take rate (inbox tx: counted exactly once).
      'order.paid.v1': async (event: EventEnvelope, tx) => {
        const d = event.data as OrderPaidV1;
        await repo.bump(istDay(new Date(event.occurredAt)), 'gmvPaise', toPaise(d.amount), tx);
      },
      'support.ticket_created.v1': async (event: EventEnvelope, tx) => {
        const d = event.data as SupportTicketCreatedV1;
        if (topics.has(d.topicCode))
          await repo.bump(istDay(new Date(event.occurredAt)), 'adTickets', 1, tx);
      },
    };
  }
}
