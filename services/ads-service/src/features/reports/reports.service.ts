import { ConflictError, NotFoundError } from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import type { Cradle } from '@fastify/awilix';

import { addDays, istDay } from '../../adapters/clock.js';
import { emitAdsEvent } from '../../adapters/events.js';
import { rupees } from '../../adapters/money.js';
import { type Cell, type Sheet, workbook } from '../../adapters/xlsx.js';
import type { VendorActor } from '../../middleware/guards.js';
import type { SpendRow } from '../bookings/index.js';
import type { PricedCode } from '../placements/index.js';
import type { DeliveryRow, OutcomeRow, ReportScope } from '../tracking/index.js';
import { type Cadence, nextRunAt, periodBefore, previousRange, ratio } from './reports.metrics.js';
import { sheetsPdf } from './reports.pdf.js';
import type { ScheduleRow } from './reports.repository.js';

type Deps = Pick<
  Cradle,
  | 'reportsRepository'
  | 'bookingsService'
  | 'trackingService'
  | 'walletService'
  | 'placementsService'
  | 'auditService'
  | 'runInTransaction'
  | 'logger'
>;

export interface PerformanceQuery {
  from: string;
  to: string;
  campaignId?: string;
  /** One territory (district code): its mandals only. */
  territoryCode?: string;
}

export type ExportFormat = 'xlsx' | 'pdf';

const MAX_SCHEDULES = 10;
const DUE_BATCH = 100;
const NEXT_OPEN_DAYS = 5;
/** Premium placements whose next open days the overview shows (guide V-18). */
const PREMIUM: readonly PricedCode[] = ['P1_HOME_HERO', 'P5_INTERSTITIAL'];
const EMPTY_DELIVERY = { impressions: 0, clicks: 0, addToCarts: 0, farms: 0, farmDays: 0 };
const EMPTY_OUTCOME = { orders: 0, gmvPaise: 0n, leadOrders: 0, leadGmvPaise: 0n, leads: 0 };
const sumBig = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n);

interface Scope extends ReportScope {
  spend: SpendRow[];
}

/**
 * Vendor reports (D-73, V-18 / V-20 / V-21): overview, performance summary / funnel / territory
 * (cells under the audience minimum hidden, rule 29), XLSX / PDF export (audited, rule 30) and
 * weekly / monthly schedules (ads.report_ready.v1; the file is built when the link is opened).
 */
export class ReportsService {
  constructor(private readonly deps: Deps) {}

  // ── Scope: bookings, spend and the territory filter ──

  private async scope(advertiserId: string, q: PerformanceQuery): Promise<Scope> {
    let spend = await this.deps.bookingsService.reportReads.spend(
      { advertiserId, ...(q.campaignId === undefined ? {} : { campaignId: q.campaignId }) },
      q.from,
      q.to,
    );
    const prefix = q.territoryCode === undefined ? undefined : `${q.territoryCode}:`;
    if (prefix !== undefined)
      // A booking pays one seat per mandal: a territory's share of its spend is its mandal share.
      spend = spend.flatMap((r) => {
        const inside = r.seatMandals.filter((m) => m.startsWith(prefix)).length;
        if (inside === 0) return [];
        const share = (v: bigint) => (v * BigInt(inside)) / BigInt(r.seatMandals.length);
        return [
          {
            ...r,
            spentPaise: share(r.spentPaise),
            bookedPaise: share(r.bookedPaise),
            creditedPaise: share(r.creditedPaise),
          },
        ];
      });
    return {
      spend,
      bookingIds: [...new Set(spend.map((r) => r.bookingId))],
      from: q.from,
      to: q.to,
      ...(prefix === undefined ? {} : { mandalPrefix: prefix }),
    };
  }

  private async minFarms(): Promise<number> {
    return (await this.deps.placementsService.cardInForce())?.config.minAudienceFarms ?? 25;
  }

  // ── V-21 performance ──

  async summary(advertiserId: string, q: PerformanceQuery) {
    const s = await this.scope(advertiserId, q);
    const prev = await this.scope(advertiserId, { ...q, ...previousRange(q.from, q.to) });
    const [[d], [o], [pd], card] = await Promise.all([
      this.deps.trackingService.delivery(s, 'all'),
      this.deps.trackingService.outcomes(s, 'all'),
      this.deps.trackingService.delivery(prev, 'all'),
      this.deps.placementsService.cardInForce(),
    ]);
    const now = { ...EMPTY_DELIVERY, ...d };
    const before = { ...EMPTY_DELIVERY, ...pd };
    const out = { ...EMPTY_OUTCOME, ...o };
    const spent = sumBig(s.spend.map((r) => r.spentPaise));
    const gmv = out.gmvPaise + out.leadGmvPaise;
    const ctr = ratio(now.clicks, now.impressions);
    const prevCtr = ratio(before.clicks, before.impressions);
    return {
      from: q.from,
      to: q.to,
      impressions: now.impressions,
      uniqueFarms: now.farms,
      /** Views per farm per day (capped at the frequency cap). */
      frequency: ratio(now.impressions, now.farmDays, 2),
      frequencyCap: card?.config.frequencyCap ?? 3,
      clicks: now.clicks,
      ctr,
      addToCarts: now.addToCarts,
      addToCartRate: ratio(now.addToCarts, now.clicks),
      leads: out.leads,
      costPerLead: out.leads === 0 ? null : rupees(spent / BigInt(out.leads)),
      orders: out.orders,
      leadOrders: out.leadOrders,
      gmv: rupees(out.gmvPaise),
      leadGmv: rupees(out.leadGmvPaise),
      attributedGmv: rupees(gmv),
      roas: ratio(gmv, spent, 2),
      costPerOrder:
        out.orders + out.leadOrders === 0
          ? null
          : rupees(spent / BigInt(out.orders + out.leadOrders)),
      spend: rupees(spent),
      booked: rupees(sumBig(s.spend.map((r) => r.bookedPaise))),
      creditedDays: s.spend.reduce((a, r) => a + r.creditedDays, 0),
      credited: rupees(sumBig(s.spend.map((r) => r.creditedPaise))),
      change: {
        impressionsPct:
          before.impressions === 0
            ? null
            : ratio((now.impressions - before.impressions) * 100, before.impressions, 1),
        ctrPoints: ctr === null || prevCtr === null ? null : ratio((ctr - prevCtr) * 100, 1, 1),
      },
    };
  }

  async funnel(advertiserId: string, q: PerformanceQuery) {
    const s = await this.scope(advertiserId, q);
    const [[d], [o], weekly] = await Promise.all([
      this.deps.trackingService.delivery(s, 'all'),
      this.deps.trackingService.outcomes(s, 'all'),
      this.deps.trackingService.outcomes(s, 'week'),
    ]);
    const del = { ...EMPTY_DELIVERY, ...d };
    const out = { ...EMPTY_OUTCOME, ...o };
    const spendByWeek = new Map<string, bigint>();
    for (const r of s.spend)
      spendByWeek.set(r.week, (spendByWeek.get(r.week) ?? 0n) + r.spentPaise);
    const gmvByWeek = new Map(weekly.map((w) => [w.key, w]));
    const weeks = [...new Set([...spendByWeek.keys(), ...gmvByWeek.keys()])].sort();
    return {
      steps: [
        { step: 'IMPRESSIONS', count: del.impressions },
        { step: 'UNIQUE_FARMS', count: del.farms },
        { step: 'CLICKS', count: del.clicks },
        { step: 'ADD_TO_CARTS', count: del.addToCarts },
        { step: 'SALES_CALLS', count: out.leads },
        { step: 'ORDERS', count: out.orders + out.leadOrders },
      ],
      weekly: weeks.map((week) => {
        const w = gmvByWeek.get(week);
        const gmv = (w?.gmvPaise ?? 0n) + (w?.leadGmvPaise ?? 0n);
        const spend = spendByWeek.get(week) ?? 0n;
        return {
          weekStart: week,
          gmv: rupees(gmv),
          spend: rupees(spend),
          orders: (w?.orders ?? 0) + (w?.leadOrders ?? 0),
          roas: ratio(gmv, spend, 2),
        };
      }),
    };
  }

  /** Rows stop at mandal level; any mandal or production type under the minimum is hidden. */
  async byTerritory(advertiserId: string, q: PerformanceQuery) {
    const s = await this.scope(advertiserId, q);
    const [mandals, mandalOut, types, typeOut, min] = await Promise.all([
      this.deps.trackingService.delivery(s, 'mandal'),
      this.deps.trackingService.outcomes(s, 'mandal'),
      this.deps.trackingService.delivery(s, 'type'),
      this.deps.trackingService.outcomes(s, 'type'),
      this.minFarms(),
    ]);
    const spendOf = new Map<string, bigint>();
    for (const r of s.spend)
      for (const m of r.seatMandals) {
        if (s.mandalPrefix !== undefined && !m.startsWith(s.mandalPrefix)) continue;
        const inScope =
          s.mandalPrefix === undefined
            ? r.seatMandals.length
            : r.seatMandals.filter((x) => x.startsWith(s.mandalPrefix ?? '')).length;
        spendOf.set(m, (spendOf.get(m) ?? 0n) + r.spentPaise / BigInt(inScope));
      }
    const totalSpend = sumBig(s.spend.map((r) => r.spentPaise));
    const totalViews = types.reduce((a, t) => a + t.impressions, 0);
    const row = (d: DeliveryRow, o: OutcomeRow | undefined, spend: bigint) => {
      const gmv = (o?.gmvPaise ?? 0n) + (o?.leadGmvPaise ?? 0n);
      return {
        impressions: d.impressions,
        farms: d.farms,
        ctr: ratio(d.clicks, d.impressions),
        salesCalls: o?.leads ?? 0,
        orders: (o?.orders ?? 0) + (o?.leadOrders ?? 0),
        gmv: rupees(gmv),
        spend: rupees(spend),
        roas: ratio(gmv, spend, 2),
      };
    };
    const split = (rows: DeliveryRow[], outs: OutcomeRow[], spend: (k: string) => bigint) => {
      const outOf = new Map(outs.map((x) => [x.key, x]));
      const shown = rows
        .filter((r) => r.key !== null && r.farms >= min)
        .sort((a, b) => b.impressions - a.impressions);
      return {
        rows: shown.map((r) => ({
          key: r.key ?? '',
          ...row(r, outOf.get(r.key ?? ''), spend(r.key ?? '')),
        })),
        hidden: rows.length - shown.length,
      };
    };
    const byMandal = split(mandals, mandalOut, (k) => spendOf.get(k) ?? 0n);
    // Spend has no production type: it is shared by views.
    const byType = split(types, typeOut, (k) =>
      totalViews === 0
        ? 0n
        : (totalSpend * BigInt(types.find((t) => t.key === k)?.impressions ?? 0)) /
          BigInt(totalViews),
    );
    return {
      minFarms: min,
      mandals: byMandal.rows.map(({ key, ...r }) => ({
        mandalKey: key,
        territoryCode: key.slice(0, key.indexOf(':')),
        mandal: key.slice(key.indexOf(':') + 1),
        ...r,
      })),
      hiddenMandals: byMandal.hidden,
      productionTypes: byType.rows.map(({ key, ...r }) => ({ productionType: key, ...r })),
      hiddenProductionTypes: byType.hidden,
    };
  }

  // ── Export (rule 30: every export is audited) ──

  async export(vendor: VendorActor, q: PerformanceQuery, format: ExportFormat) {
    const [summary, funnel, territory] = await Promise.all([
      this.summary(vendor.advertiserId, q),
      this.funnel(vendor.advertiserId, q),
      this.byTerritory(vendor.advertiserId, q),
    ]);
    const sheets: Sheet[] = [
      {
        name: 'Summary',
        rows: [
          ['Metric', 'Value'],
          ['From', q.from],
          ['To', q.to],
          ['Impressions', summary.impressions],
          ['Unique farms', summary.uniqueFarms],
          ['Views per farm per day', summary.frequency],
          ['Clicks', summary.clicks],
          ['CTR %', pct(summary.ctr)],
          ['Add-to-carts', summary.addToCarts],
          ['Sales-call bookings', summary.leads],
          ['Cost per lead (₹)', num(summary.costPerLead)],
          ['Orders (ad)', summary.orders],
          ['Orders (sales call)', summary.leadOrders],
          ['Attributed GMV (₹)', num(summary.attributedGmv)],
          ['Ad spend (₹)', num(summary.spend)],
          ['ROAS', summary.roas],
          ['Cost per order (₹)', num(summary.costPerOrder)],
          ['Slot-days credited', summary.creditedDays],
          ['Credited (₹)', num(summary.credited)],
        ],
      },
      {
        name: 'Funnel',
        rows: [
          ['Step', 'Count'],
          ...funnel.steps.map((x) => [STEP_LABEL[x.step] ?? x.step, x.count]),
        ],
      },
      {
        name: 'By week',
        rows: [
          ['Week from', 'Attributed GMV (₹)', 'Ad spend (₹)', 'Orders', 'ROAS'],
          ...funnel.weekly.map((w) => [w.weekStart, num(w.gmv), num(w.spend), w.orders, w.roas]),
        ],
      },
      {
        name: 'By territory',
        rows: [
          [
            'Territory',
            'Mandal',
            'Impressions',
            'Farms',
            'CTR %',
            'Sales calls',
            'Orders',
            'GMV (₹)',
            'Spend (₹)',
            'ROAS',
          ],
          ...territory.mandals.map((m) => [
            m.territoryCode,
            m.mandal,
            m.impressions,
            m.farms,
            pct(m.ctr),
            m.salesCalls,
            m.orders,
            num(m.gmv),
            num(m.spend),
            m.roas,
          ]),
          ...(territory.hiddenMandals > 0
            ? [
                [
                  `${String(territory.hiddenMandals)} mandal(s) hidden: fewer than ${String(territory.minFarms)} farms`,
                ],
              ]
            : []),
        ],
      },
      {
        name: 'By production type',
        rows: [
          [
            'Production type',
            'Impressions',
            'Farms',
            'CTR %',
            'Orders',
            'GMV (₹)',
            'Spend share (₹)',
            'ROAS',
          ],
          ...territory.productionTypes.map((t) => [
            t.productionType,
            t.impressions,
            t.farms,
            pct(t.ctr),
            t.orders,
            num(t.gmv),
            num(t.spend),
            t.roas,
          ]),
          ...(territory.hiddenProductionTypes > 0
            ? [
                [
                  `${String(territory.hiddenProductionTypes)} type(s) hidden: fewer than ${String(territory.minFarms)} farms`,
                ],
              ]
            : []),
        ],
      },
    ];
    const at = new Date();
    const name = `ad-performance_${q.from}_${q.to}`;
    const body =
      format === 'xlsx'
        ? workbook(sheets)
        : await sheetsPdf('Ad performance', `${q.from} to ${q.to}${filterText(q)}`, sheets, at);
    await this.deps.runInTransaction((tx) =>
      this.deps.auditService.record(
        tx,
        { userId: vendor.userId, ip: vendor.ip, requestId: vendor.requestId },
        {
          action: 'report.exported',
          targetType: 'report',
          targetId: vendor.advertiserId,
          after: { format, ...q },
        },
      ),
    );
    return {
      filename: `${name}.${format}`,
      contentType:
        format === 'xlsx'
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : 'application/pdf',
      body,
    };
  }

  // ── V-18 overview ──

  async overview(vendor: VendorActor) {
    const today = istDay();
    const month = today.slice(0, 7);
    const reads = this.deps.bookingsService.reportReads;
    const [statuses, monthSpend, lastMonth, wallet, nextOpen] = await Promise.all([
      reads.statusCounts(vendor.advertiserId),
      reads.spend({ advertiserId: vendor.advertiserId }, `${month}-01`, today),
      reads.spend({ advertiserId: vendor.advertiserId }, addDays(today, -30), addDays(today, -1)),
      this.deps.walletService.view(vendor.advertiserId),
      this.nextOpenDays(vendor, today),
    ]);
    const byStatus = Object.fromEntries(statuses.map((r) => [r.status, r.n]));
    const daily = sumBig(lastMonth.map((r) => r.spentPaise)) / 30n;
    return {
      month,
      spend: rupees(sumBig(monthSpend.map((r) => r.spentPaise))),
      bookings: {
        total: statuses.reduce((a, r) => a + r.n, 0),
        byStatus,
        live: byStatus.LIVE ?? 0,
        paused: byStatus.PAUSED ?? 0,
        inReview:
          (byStatus.PENDING_AUTHORIZATION ?? 0) +
          (byStatus.PENDING_VALIDATION ?? 0) +
          (byStatus.PENDING_CLINICAL ?? 0),
        returned: byStatus.RETURNED ?? 0,
        scheduled: byStatus.SCHEDULED ?? 0,
      },
      wallet,
      averageDailySpend: rupees(daily),
      /** Wallet cash ÷ average daily spend (last 30 days); null with no spend. */
      runwayDays: daily === 0n ? null : Number(BigInt(wallet.cashPaise) / daily),
      nextOpenDays: nextOpen,
    };
  }

  /** Next open days of P1 / P5 for the vendor's last audience (none yet → empty, with a reason). */
  private async nextOpenDays(vendor: VendorActor, today: string) {
    const [last] = await this.deps.bookingsService.recentAudiences(vendor.advertiserId);
    if (last === undefined)
      return PREMIUM.map((placementCode) => ({ placementCode, days: [], reason: 'NO_AUDIENCE' }));
    const months = [today.slice(0, 7), addDays(`${today.slice(0, 7)}-28`, 7).slice(0, 7)];
    return Promise.all(
      PREMIUM.map(async (placementCode) => {
        try {
          const cals = await Promise.all(
            months.map((m) =>
              this.deps.bookingsService.calendar(vendor, placementCode, m, last.bookingId),
            ),
          );
          const days = cals
            .flatMap((c) => c.days)
            .filter((d) => d.available)
            .slice(0, NEXT_OPEN_DAYS)
            .map((d) => ({ day: d.day, fare: d.fare, seatsLeft: d.seatsLeft }));
          return { placementCode, days, reason: null };
        } catch (err) {
          // The objective may not allow the placement, or no rate card is in force.
          const reason =
            err instanceof ConflictError
              ? ((err.details as { reason?: string } | undefined)?.reason ?? 'NOT_AVAILABLE')
              : 'NOT_AVAILABLE';
          if (!(err instanceof ConflictError))
            this.deps.logger.warn({ err }, 'next open days failed');
          return { placementCode, days: [], reason };
        }
      }),
    );
  }

  // ── Schedules ──

  async schedules(advertiserId: string, query: { cursor?: string; limit: number }) {
    const page = await this.deps.reportsRepository.list(advertiserId, query);
    return { ...page, items: page.items.map(toScheduleView) } satisfies Paginated<unknown>;
  }

  async schedule(
    vendor: VendorActor,
    input: { cadence: Cadence; format: ExportFormat; campaignId?: string; territoryCode?: string },
  ) {
    return this.deps.runInTransaction(async (tx) => {
      if ((await this.deps.reportsRepository.countActive(tx, vendor.advertiserId)) >= MAX_SCHEDULES)
        throw new ConflictError(`At most ${String(MAX_SCHEDULES)} report schedules`, {
          details: { reason: 'TOO_MANY_SCHEDULES' },
        });
      const row = await this.deps.reportsRepository.create(tx, {
        advertiserId: vendor.advertiserId,
        userId: vendor.userId,
        cadence: input.cadence,
        format: input.format === 'xlsx' ? 'XLSX' : 'PDF',
        filters: {
          ...(input.campaignId === undefined ? {} : { campaignId: input.campaignId }),
          ...(input.territoryCode === undefined ? {} : { territoryCode: input.territoryCode }),
        },
        nextRunAt: nextRunAt(input.cadence, new Date()),
      });
      return toScheduleView(row);
    });
  }

  async unschedule(advertiserId: string, id: string): Promise<void> {
    if (!(await this.deps.reportsRepository.stop(advertiserId, id)))
      throw new NotFoundError('Report schedule');
  }

  /** Sweeper: due schedules move on and tell the vendor (ads.report_ready.v1) exactly once. */
  async sendDue(now: Date = new Date()): Promise<number> {
    let sent = 0;
    for (const row of await this.deps.reportsRepository.due(now, DUE_BATCH)) {
      const period = periodBefore(row.cadence, row.nextRunAt);
      const moved = await this.deps.runInTransaction(async (tx) => {
        if (!(await this.deps.reportsRepository.advance(tx, row, nextRunAt(row.cadence, now), now)))
          return false;
        await emitAdsEvent(
          tx,
          'ads.report_ready.v1',
          {
            scheduleId: row.id,
            advertiserId: row.advertiserId,
            userId: row.userId,
            period: `${period.from}..${period.to}`,
            format: row.format === 'XLSX' ? 'xlsx' : 'pdf',
          },
          `report:${row.id}:${period.from}`,
        );
        return true;
      });
      if (moved) sent += 1;
    }
    if (sent > 0) this.deps.logger.info({ sent }, 'ads reports sent');
    return sent;
  }
}

const STEP_LABEL: Record<string, string> = {
  IMPRESSIONS: 'Impressions',
  UNIQUE_FARMS: 'Unique farms',
  CLICKS: 'Clicks',
  ADD_TO_CARTS: 'Add-to-carts',
  SALES_CALLS: 'Sales-call bookings',
  ORDERS: 'Attributed orders',
};
const num = (v: string | null): Cell => (v === null ? null : Number(v));
const pct = (v: number | null): Cell => (v === null ? null : Math.round(v * 1000) / 10);
const filterText = (q: PerformanceQuery) =>
  [
    q.campaignId === undefined ? '' : ` · campaign ${q.campaignId}`,
    q.territoryCode === undefined ? '' : ` · territory ${q.territoryCode}`,
  ].join('');

export const toScheduleView = (r: ScheduleRow) => ({
  id: r.id,
  cadence: r.cadence,
  format: r.format === 'XLSX' ? 'xlsx' : 'pdf',
  filters: r.filters as { campaignId?: string; territoryCode?: string },
  nextRunAt: r.nextRunAt.toISOString(),
  lastRunAt: r.lastRunAt?.toISOString() ?? null,
  createdAt: r.createdAt.toISOString(),
});
