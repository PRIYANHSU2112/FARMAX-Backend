import { NotFoundError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { csvCell, decodeCursor, encodeCursor } from '../../middleware/paging.js';
import { istRange } from '../../middleware/range.js';
import type { AlertRow } from './dashboard.repository.js';
import {
  ALERT_TYPES,
  type AlertCandidate,
  type AlertSource,
  type AlertStatus,
  type AlertType,
} from './dashboard.types.js';

const KEY = 'inventory.view';
const EXPORT_CAP = 50_000;

const deepLink = (
  a: Pick<AlertRow, 'actionKind' | 'actionRefId' | 'warehouseId'>,
): string | null => {
  const id = a.actionRefId ?? '';
  switch (a.actionKind) {
    case 'RESTOCK_PREFILL':
      return `/stock/restock-requests/prefill?warehouseId=${a.warehouseId}&variantId=${id}`;
    case 'FEFO_ALLOCATE':
      return `/stock/batches/${id}`;
    case 'TASK_PRIORITY':
      return `/fulfilment/shipments/${id}`;
    case 'EXCEPTION':
      return `/fulfilment/exceptions/${id}`;
    case 'GATE_DOCUMENTS':
      return `/gate/entries/${id}/documents`;
    case 'COUNT':
      return `/counts/${id}`;
    case 'INVOICE':
      return `/fulfilment/shipments/${id}/documents`;
    case 'PACK_MATERIAL':
      return `/fulfilment/pack-materials/stock?warehouseId=${a.warehouseId}`;
    case 'SHIPMENT':
      return `/fulfilment/shipments/${id}/delivery-attempts`;
    case 'VEHICLE_SERVICE':
      return `/dispatch/vehicles/${id}/maintenance`;
    default:
      return null;
  }
};

/**
 * D-74 W1 alerts (01.09). The `alerts-sweep` job (every 5 min) asks every source for its live
 * conditions, inserts the new ones (one live alert per dedupeKey, ON CONFLICT DO NOTHING) and
 * resolves the ones whose condition is gone (AUTO) — only for sources that answered. HIGH /
 * CRITICAL new alerts go out as `warehouse.alert_raised.v1` (outbox) → notification-service.
 */
export class DashboardAlerts {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'dashboardRepository'
      | 'runInTransaction'
      | 'auditService'
      | 'logger'
      | 'warehousesService'
      | 'stockRollups'
      | 'fulfilmentJobs'
      | 'fulfilmentInvoices'
      | 'fulfilmentMonthEnd'
      | 'gateJobs'
      | 'countsService'
      | 'fulfilmentPackingSetup'
      | 'fulfilmentHandover'
      | 'dispatchFleet'
    >,
  ) {}

  private get repo() {
    return this.deps.dashboardRepository;
  }

  private sources(): AlertSource[] {
    return [
      ...this.deps.stockRollups.alertSources(),
      ...this.deps.fulfilmentJobs.alertSources(),
      ...this.deps.fulfilmentInvoices.alertSources(),
      ...this.deps.fulfilmentMonthEnd.alertSources(),
      ...this.deps.gateJobs.alertSources(),
      ...this.deps.countsService.alertSources(),
      ...this.deps.fulfilmentPackingSetup.alertSources(),
      ...this.deps.fulfilmentHandover.alertSources(),
      ...this.deps.dispatchFleet.alertSources(),
    ];
  }

  async sweep(): Promise<{ live: number; raised: number; resolved: number }> {
    const sources = this.sources();
    const results = await Promise.allSettled(sources.map((s) => s.candidates()));
    const live = new Map<string, AlertCandidate>();
    const covered: AlertType[] = [];
    results.forEach((r, i) => {
      const src = sources[i];
      if (src === undefined) return;
      if (r.status === 'rejected') {
        this.deps.logger.warn(
          { err: r.reason as unknown, types: src.types },
          'alert source failed; its alerts stay as they are',
        );
        return;
      }
      covered.push(...src.types);
      for (const c of r.value) live.set(c.dedupeKey, c);
    });
    // Several sources may share a type: one of them failed = none of its alerts may be resolved.
    const failed = new Set(
      results.flatMap((r, i) => (r.status === 'rejected' ? (sources[i]?.types ?? []) : [])),
    );
    return this.deps.runInTransaction(async (tx) => {
      const raised = await this.repo.raise(tx, [...live.values()]);
      const resolved = await this.repo.resolveMissing(
        tx,
        covered.filter((t) => !failed.has(t)),
        [...live.keys()],
      );
      for (const a of raised.filter((x) => x.severity === 'HIGH' || x.severity === 'CRITICAL'))
        await emitWarehouseEvent(
          tx,
          'warehouse.alert_raised.v1',
          {
            alertId: a.id,
            warehouseId: a.warehouseId,
            type: a.type,
            severity: a.severity as 'HIGH' | 'CRITICAL',
            title: a.subjectLabel,
            detail: a.detail,
            deepLink: deepLink(a),
            raisedAt: a.raisedAt.toISOString(),
          },
          a.id,
        );
      return { live: live.size, raised: raised.length, resolved };
    });
  }

  async list(
    caller: Caller,
    f: {
      warehouseId?: string;
      status?: string;
      type?: string;
      severity?: string;
      from?: string;
      to?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    if (f.warehouseId !== undefined) caller.access.require(KEY, f.warehouseId);
    const statuses = (f.status?.split(',') ?? ['OPEN', 'ACKNOWLEDGED']) as AlertStatus[];
    const range = istRange(f.from, f.to, statuses.includes('RESOLVED'));
    const after = decodeCursor(f.cursor) as [string, string] | null;
    const rows = await this.repo.list({
      warehouseIds: caller.access.scope(KEY),
      statuses,
      limit: f.limit,
      ...(f.warehouseId === undefined ? {} : { warehouseId: f.warehouseId }),
      ...(f.type === undefined ? {} : { types: f.type.split(',') as AlertType[] }),
      ...(f.severity === undefined ? {} : { severity: f.severity }),
      ...(range.from === undefined ? {} : { from: range.from, to: range.to }),
      ...(after === null ? {} : { after }),
    });
    const page = rows.slice(0, f.limit);
    const last = page.at(-1);
    return {
      items: await this.views(page),
      nextCursor:
        rows.length > f.limit && last !== undefined
          ? encodeCursor([last.raisedAt.toISOString(), last.id])
          : null,
      limit: f.limit,
    };
  }

  async counts(caller: Caller, warehouseId?: string) {
    if (warehouseId !== undefined) caller.access.require(KEY, warehouseId);
    const rows = await this.repo.counts(caller.access.scope(KEY), warehouseId);
    const sum = (f: (r: (typeof rows)[number]) => boolean) =>
      rows.filter(f).reduce((a, r) => a + r.n, 0);
    return {
      total: sum(() => true),
      byStatus: {
        OPEN: sum((r) => r.status === 'OPEN'),
        ACKNOWLEDGED: sum((r) => r.status === 'ACKNOWLEDGED'),
      },
      byType: Object.fromEntries(ALERT_TYPES.map((t) => [t, sum((r) => r.type === t)])),
      bySeverity: Object.fromEntries(
        ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].map((s) => [s, sum((r) => r.severity === s)]),
      ),
    };
  }

  async acknowledge(caller: Caller, id: string) {
    const a = await this.repo.get(id);
    if (a === null || !caller.access.can(KEY, a.warehouseId)) throw new NotFoundError('Alert');
    caller.access.require('inventory.exception_raise', a.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      if (await this.repo.acknowledge(tx, id, caller.userId))
        await this.deps.auditService.record(
          tx,
          { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
          {
            action: 'alert.acknowledged',
            targetType: 'alert',
            targetId: id,
            after: { type: a.type, dedupeKey: a.dedupeKey },
          },
        );
    });
    const [view] = await this.views([(await this.repo.get(id)) ?? a]);
    return view;
  }

  async *exportCsv(
    caller: Caller,
    f: {
      warehouseId?: string;
      status?: string;
      type?: string;
      severity?: string;
      from?: string;
      to?: string;
    },
  ) {
    yield 'Raised at,Warehouse,Type,Severity,Subject,Detail,Status,Acknowledged at,Resolved at\n';
    let cursor: string | undefined;
    let n = 0;
    do {
      const page = await this.list(caller, {
        ...f,
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const a of page.items)
        yield [
          a.raisedAt,
          a.warehouse.code,
          a.type,
          a.severity,
          a.subject.label,
          a.detail,
          a.status,
          a.acknowledgedAt,
          a.resolvedAt,
        ]
          .map(csvCell)
          .join(',') + '\n';
      n += page.items.length;
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined && n < EXPORT_CAP);
  }

  private async views(rows: readonly AlertRow[]) {
    const whs = new Map(
      (
        await this.deps.warehousesService.findMany([...new Set(rows.map((r) => r.warehouseId))])
      ).map((w) => [w.id, w]),
    );
    return rows.map((a) => ({
      id: a.id,
      type: a.type,
      severity: a.severity,
      subject: { kind: a.subjectKind, id: a.subjectId, label: a.subjectLabel },
      detail: a.detail,
      warehouse: {
        id: a.warehouseId,
        code: whs.get(a.warehouseId)?.code ?? null,
        name: whs.get(a.warehouseId)?.name ?? null,
      },
      raisedAt: a.raisedAt.toISOString(),
      status: a.status,
      acknowledgedAt: a.acknowledgedAt?.toISOString() ?? null,
      resolvedAt: a.resolvedAt?.toISOString() ?? null,
      action:
        a.actionKind === null
          ? null
          : {
              label: a.actionLabel,
              kind: a.actionKind,
              refId: a.actionRefId,
              deepLink: deepLink(a),
            },
    }));
  }
}
