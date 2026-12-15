import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { decodeCursor, encodeCursor } from '../../middleware/paging.js';
import { istRange, istToday } from '../../middleware/range.js';
import * as R from './receiving.rules.js';

const ymdIst = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/**
 * D-74 W6 reports: inbound overview (02.01 / 02.114), top suppliers, vendor scorecard (02.50).
 * Overview reads are cached through the gate dashboard cache (per-warehouse version, minute
 * bucket, ETag); receiving writes bump the same version.
 */
export class ReceivingReports {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'receivingRepository'
      | 'gateDashboard'
      | 'gateAsn'
      | 'stockSettings'
      | 'warehousesService'
      | 'labelsService'
      | 'stockService'
    >,
  ) {}

  private get repo() {
    return this.deps.receivingRepository;
  }

  async overview(
    caller: Caller,
    warehouseId: string,
    ifNoneMatch?: string,
    range: { from?: string; to?: string } = {},
  ) {
    await this.deps.warehousesService.requireVisible(caller, warehouseId, 'inventory.view');
    // D-78 C13: the trend / delta period; default = the last 7 days ending today.
    const picked = istRange(range.from, range.to, false);
    return this.deps.gateDashboard.cached(
      warehouseId,
      'rcv-overview',
      { from: range.from, to: range.to },
      async () => {
        const today = istToday();
        const week = new Date(today.getTime() - 6 * 86_400_000);
        const pFrom = picked.from ?? week;
        const pTo = picked.to ?? new Date(today.getTime() + 86_400_000);
        const prevFrom = new Date(pFrom.getTime() - (pTo.getTime() - pFrom.getTime()));
        const canGate = caller.access.can('gate.view', warehouseId);
        const [days, extras, labels, mix, posted, queue, gate, asns] = await Promise.all([
          this.repo.postedTrend(warehouseId, prevFrom, pTo),
          this.repo.overviewExtras(warehouseId),
          this.deps.labelsService.queueKpis(caller, warehouseId),
          this.repo.statusMix([warehouseId], warehouseId),
          this.repo.postedSince([warehouseId], warehouseId, week),
          this.repo.queue([warehouseId], warehouseId, 5),
          canGate ? this.deps.gateDashboard.summary(caller, warehouseId) : Promise.resolve(null),
          canGate
            ? this.deps.gateAsn.list(
                caller,
                { warehouseId, from: ymdIst(today), to: ymdIst(today) },
                { limit: 5 },
              )
            : Promise.resolve(null),
        ]);
        const n = (s: string) => mix.find((m) => m.status === s)?._count._all ?? 0;
        const trend = Array.from({ length: 7 }, (_, i) => {
          const from = new Date(week.getTime() + i * 86_400_000);
          const to = new Date(from.getTime() + 86_400_000);
          return {
            day: ymdIst(from),
            grnPosted: posted.filter(
              (p) => p.grnPostedAt !== null && p.grnPostedAt >= from && p.grnPostedAt < to,
            ).length,
          };
        });
        const byDay = new Map(days.map((x) => [x.day, x]));
        const period = Array.from(
          { length: Math.round((pTo.getTime() - pFrom.getTime()) / 86_400_000) },
          (_, i) => {
            const day = ymdIst(new Date(pFrom.getTime() + i * 86_400_000));
            const x = byDay.get(day);
            return { day, receivedQty: x?.receivedQty ?? 0, consignments: x?.consignments ?? 0 };
          },
        );
        const firstDay = ymdIst(pFrom);
        const sum = (rows: readonly { consignments: number; receivedQty: number }[]) => ({
          consignments: rows.reduce((s, x) => s + x.consignments, 0),
          qty: rows.reduce((s, x) => s + x.receivedQty, 0),
        });
        const now = sum(period);
        const before = sum(days.filter((x) => x.day < firstDay));
        const g = gate?.body as
          { emptyState?: { scheduledToday: number; inProgress: number } } | undefined;
        return {
          expectedConsignments: g?.emptyState?.scheduledToday ?? null,
          atGate: g?.emptyState?.inProgress ?? null,
          inReceiving: n('QUEUED') + n('CHALLAN') + n('COUNTING') + n('REVIEW'),
          awaitingQc: n('RECEIVED'),
          grnReady: n('INSPECTED'),
          receivedGrn: trend.at(-1)?.grnPosted ?? 0,
          putawayPending: null,
          asnList: (asns as { items?: unknown[] } | null)?.items ?? [],
          queue: queue.map((q) => ({
            id: q.id,
            rcvNo: q.rcvNo,
            vendorName: q.vendorName,
            vehicleRegNo: q.vehicleRegNo,
            poNo: q.poNo,
            status: q.status,
            statusLabel: R.STATUS_LABEL[q.status],
            ageMins: Math.round((Date.now() - q.createdAt.getTime()) / 60_000),
          })),
          progressMix: mix.map((m) => ({
            status: m.status,
            label: R.STATUS_LABEL[m.status],
            count: m._count._all,
          })),
          trend7d: trend,
          // D-78 C13
          qrPending: labels.pendingConsignments,
          qcHolds: extras.qcHolds,
          discrepancies: extras.discrepancies,
          period: { from: firstDay, to: ymdIst(new Date(pTo.getTime() - 86_400_000)) },
          received: {
            ...now,
            delta: {
              previous: before.consignments,
              changePct:
                before.consignments === 0
                  ? null
                  : Math.round(
                      ((now.consignments - before.consignments) / before.consignments) * 1000,
                    ) / 10,
              basis: 'PREVIOUS_PERIOD',
            },
          },
          trend: period,
          asOf: new Date().toISOString(),
        };
      },
      ifNoneMatch,
    );
  }

  async topVendors(
    caller: Caller,
    q: { warehouseId?: string; from: string; to: string; limit: number },
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const r = istRange(q.from, q.to, true) as { from: Date; to: Date };
    const rows = await this.repo.topVendors(caller.access.scope('inventory.view'), {
      ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
      from: r.from,
      to: r.to,
      limit: q.limit,
    });
    return rows.map((x) => ({
      vendor: { id: x.vendorId, name: x.vendorName },
      receivings: x._count._all,
    }));
  }

  async scorecard(
    caller: Caller,
    q: { vendorId?: string; warehouseId?: string; from: string; to: string },
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const scope = caller.access.scope('inventory.view');
    const r = istRange(q.from, q.to, true) as { from: Date; to: Date };
    const [raw, claims, s] = await Promise.all([
      this.repo.scoreRaw(scope, {
        ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
        ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
        from: r.from,
        to: r.to,
      }),
      this.repo.claims(q.vendorId, scope),
      this.deps.stockSettings.raw(['receiving.scorecardTargets']),
    ]);
    const targets = {
      ...R.DEFAULT_TARGETS,
      ...((s.get('receiving.scorecardTargets') as Partial<R.ScoreTargets> | undefined) ?? {}),
    };
    return {
      vendorId: q.vendorId ?? null,
      from: q.from,
      to: q.to,
      receivings: raw.receivings,
      ...R.scorecard(raw, targets),
      claims,
    };
  }

  /** D-79 P4 vendor-service monthly rollup (service token): one vendor, every warehouse, one IST window. */
  async vendorScorecard(vendorId: string, from: string, to: string) {
    const r = istRange(from, to, true) as { from: Date; to: Date };
    const [raw, s] = await Promise.all([
      this.repo.scoreRaw('ALL', { vendorId, from: r.from, to: r.to }),
      this.deps.stockSettings.raw(['receiving.scorecardTargets']),
    ]);
    const targets = {
      ...R.DEFAULT_TARGETS,
      ...((s.get('receiving.scorecardTargets') as Partial<R.ScoreTargets> | undefined) ?? {}),
    };
    return { vendorId, from, to, receivings: raw.receivings, ...R.scorecard(raw, targets) };
  }

  /** D-78 N07: one scorecard row per vendor with GRNs in the range (numbered pages). */
  async scorecards(
    caller: Caller,
    q: { warehouseId?: string; from: string; to: string; page: number; limit: number },
  ) {
    if (q.warehouseId !== undefined) caller.access.require('inventory.view', q.warehouseId);
    const scope = caller.access.scope('inventory.view');
    const r = istRange(q.from, q.to, true) as { from: Date; to: Date };
    const [page, s] = await Promise.all([
      this.repo.scoreByVendor(scope, {
        ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
        from: r.from,
        to: r.to,
        limit: q.limit,
        offset: (q.page - 1) * q.limit,
      }),
      this.deps.stockSettings.raw(['receiving.scorecardTargets']),
    ]);
    const ids = page.rows.map((x) => x.vendorId);
    const [claims, vendors] = await Promise.all([
      this.repo.openClaimsByVendor(ids, scope),
      this.deps.stockService.vendorNames(ids),
    ]);
    const targets = {
      ...R.DEFAULT_TARGETS,
      ...((s.get('receiving.scorecardTargets') as Partial<R.ScoreTargets> | undefined) ?? {}),
    };
    return {
      items: page.rows.map((x) => ({
        vendor: {
          id: x.vendorId,
          code: vendors.get(x.vendorId)?.code ?? null,
          name: vendors.get(x.vendorId)?.name ?? x.vendorName,
        },
        receivings: x.receivings,
        ...R.scorecard(x, targets),
        openClaims: claims.get(x.vendorId) ?? 0,
      })),
      nextCursor: null,
      limit: q.limit,
      page: q.page,
      total: page.total,
      totalIsEstimate: false,
    };
  }

  async scorecardShipments(
    caller: Caller,
    q: { vendorId: string; from: string; to: string; cursor?: string; limit: number },
  ) {
    const r = istRange(q.from, q.to, true) as { from: Date; to: Date };
    const c = decodeCursor(q.cursor);
    const rows = await this.repo.postedForVendor(caller.access.scope('inventory.view'), {
      vendorId: q.vendorId,
      from: r.from,
      to: r.to,
      limit: q.limit,
      ...(c === null ? {} : { after: [String(c[0]), String(c[1])] as [string, string] }),
    });
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    return {
      items: items.map((x) => {
        const expected = x.lines.reduce((s, l) => s + l.expectedQty, 0);
        const counted = x.lines.reduce((s, l) => s + l.countedQty, 0);
        const damaged = x.lines.reduce((s, l) => s + l.damagedQty, 0);
        return {
          id: x.id,
          rcvNo: x.rcvNo,
          poNo: x.poNo,
          receivedAt: x.createdAt.toISOString(),
          dueAt: x.dueAt?.toISOString() ?? null,
          onTime: x.dueAt === null || x.createdAt.getTime() < x.dueAt.getTime() + 86_400_000,
          inFull: counted - damaged >= expected,
          expected,
          counted,
          damaged,
        };
      }),
      nextCursor:
        rows.length > q.limit && last !== undefined
          ? encodeCursor([last.createdAt.toISOString(), last.id])
          : null,
      limit: q.limit,
    };
  }
}
