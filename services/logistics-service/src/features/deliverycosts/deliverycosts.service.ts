import { NotFoundError } from '@farmx/common/errors';
import type { DeliveryRates } from '@farmx/infra/delivery';
import { logisticsKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import type { OrderFee } from '../../adapters/order-client.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { CostingUnit } from '../../adapters/warehouse-client.js';
import { type Caller, actorOf } from '../../middleware/guards.js';
import { conflict, indiaToday, toDate, ymd } from '../../middleware/http.js';
import type { GroupBy, MarginRow, SuggestionRow } from './deliverycosts.repository.js';
import {
  type TripCostRow,
  monthToMeasure,
  suggestionOf,
  tripCostOf,
} from './deliverycosts.rules.js';

const DAY_MS = 86_400_000;
/** Expenses are typed in after the trip: the last two weeks are read again every night. */
const REREAD_DAYS = 14;
const FIRST_RUN_DAYS = 60;
/** Statements settle and are approved later still. */
const PAID_DAYS = 45;
const PAGE_SIZE = { TRIP: 20, COURIER: 50 } as const;
const FEES_PER_CALL = 100;
/** The rows change once a night. */
const REPORT_TTL_S = 3_600;

const view = (s: SuggestionRow) => ({
  suggestionId: s.id,
  month: ymd(s.month)?.slice(0, 7) ?? null,
  warehouseId: s.warehouseId,
  warehouseName: s.warehouseName ?? null,
  vehicleTypeId: s.vehicleTypeId,
  vehicleName: s.vehicleName ?? null,
  trips: s.trips,
  stops: s.stops,
  routeKm: s.routeKm,
  drops: s.drops,
  costPerDropPaise: s.costPerDropPaise,
  avgFeePaise: s.avgFeePaise,
  currentRouteShareBp: s.currentRouteShareBp,
  suggestedRouteShareBp: s.routeShareBp,
  currentBasePaise: s.currentBasePaise,
  suggestedBasePaise: s.suggestedBasePaise,
  suggestedMinDrops: s.suggestedMinDrops,
  status: s.status,
  decidedBy: s.decidedBy,
  decidedAt: s.decidedAt?.toISOString() ?? null,
  decisionReason: s.decisionReason,
  createdAt: s.createdAt.toISOString(),
});

const marginView = (r: MarginRow) => ({
  orders: r.orders,
  deliveries: r.deliveries,
  trips: r.trips,
  fullFeePaise: r.fullFeePaise,
  discountPaise: r.fullFeePaise - r.collectedPaise,
  collectedPaise: r.collectedPaise,
  tripCostPaise: r.tripCostPaise,
  splitCostPaise: r.splitCostPaise,
  marginPaise: r.collectedPaise - r.tripCostPaise,
  tripsWithoutCost: r.tripsWithoutCost,
});

/** The warehouse's own row of a vehicle type, else the all-warehouse one. */
const rowFor = <T extends { vehicleTypeId: string; warehouseId: string | null }>(
  rows: readonly T[],
  vehicleTypeId: string,
  warehouseId: string,
): T | undefined => {
  const mine = rows.filter((r) => r.vehicleTypeId === vehicleTypeId);
  return (
    mine.find((r) => r.warehouseId === warehouseId) ?? mine.find((r) => r.warehouseId === null)
  );
};

/**
 * D-80 P8 real delivery cost. A nightly job copies completed trips and courier parcels from the
 * warehouse with each order's delivery fee; the margin report and the monthly rate suggestions read
 * only those rows. Nothing here changes a price: an applied suggestion edits the draft rates, which
 * a second admin still has to publish.
 */
export class DeliveryCostsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'deliveryCostsRepository'
      | 'deliveryRatesService'
      | 'deliveryRatesAdminService'
      | 'warehouseClient'
      | 'orderClient'
      | 'auditService'
      | 'runInTransaction'
      | 'cache'
    >,
  ) {}

  // ── Nightly job ──

  /** Idempotent: a second run (or a retry after a failure) ends with the same rows. */
  async run(now = new Date()) {
    const trips = await this.pull('TRIP', now);
    const courier = await this.pull('COURIER', now);
    const paid = await this.deps.deliveryCostsRepository.fillPaid(
      indiaToday(new Date(now.getTime() - PAID_DAYS * DAY_MS)),
    );
    return { trips, courier, paid, suggestions: await this.suggest(now) };
  }

  private async pull(kind: TripCostRow['kind'], now: Date): Promise<number> {
    const { deliveryCostsRepository: repo, deliveryRatesService, warehouseClient } = this.deps;
    const [newest, rates] = await Promise.all([
      repo.newest(kind),
      deliveryRatesService.publishedRates(),
    ]);
    const since = new Date(
      newest === null
        ? now.getTime() - FIRST_RUN_DAYS * DAY_MS
        : newest.getTime() - REREAD_DAYS * DAY_MS,
    );
    const limit = PAGE_SIZE[kind];
    let after: { at: string; id: string } | null = null;
    let done = 0;
    for (;;) {
      const units: CostingUnit[] = await warehouseClient.costing({ kind, since, after, limit });
      if (units.length > 0) await this.store(kind, units, rates);
      done += units.length;
      const last = units.at(-1);
      if (last === undefined || units.length < limit) return done;
      after = { at: last.completedAt, id: last.id };
    }
  }

  private async store(
    kind: TripCostRow['kind'],
    units: readonly CostingUnit[],
    rates: DeliveryRates | null,
  ): Promise<void> {
    const { deliveryCostsRepository: repo, orderClient } = this.deps;
    const pairs = new Map(
      units.flatMap((u) =>
        u.shipments.flatMap((s) =>
          s.pinCode === null
            ? []
            : [[`${u.warehouseId}|${s.pinCode}`, { w: u.warehouseId, p: s.pinCode }] as const],
        ),
      ),
    );
    const lanes = await repo.laneKm([...pairs.values()]);
    const orderIds = [...new Set(units.flatMap((u) => u.shipments.map((s) => s.orderId)))];
    const fees: OrderFee[] = [];
    for (let i = 0; i < orderIds.length; i += FEES_PER_CALL)
      fees.push(...(await orderClient.deliveryFees(orderIds.slice(i, i + FEES_PER_CALL))));
    const rows = units.map((u) => tripCostOf(kind, u, (w, p) => lanes.get(`${w}|${p}`), rates));
    const facts = units.flatMap((u, i) =>
      u.shipments.map((s) => ({
        tripCostId: u.id,
        shipmentId: s.shipmentId,
        orderId: s.orderId,
        day: rows[i]?.day ?? indiaToday(new Date(u.completedAt)),
        warehouseId: u.warehouseId,
        pinCode: s.pinCode ?? '000000',
      })),
    );
    await this.deps.runInTransaction((tx) => repo.save(tx, rows, facts, fees));
  }

  /** From the 3rd: last month's suggestions, once per warehouse × vehicle type. */
  private async suggest(now: Date): Promise<number> {
    const month = monthToMeasure(now);
    if (month === null) return 0;
    const { deliveryCostsRepository: repo, deliveryRatesAdminService: rates } = this.deps;
    const [measured, types, costs, cards] = await Promise.all([
      repo.measured(month.from, month.to),
      rates.vehicleTypes(),
      rates.costs(),
      rates.cards(),
    ]);
    const normal = cards.filter((c) => c.kind === 'NORMAL');
    const data = measured.flatMap((m) => {
      const type = types.find((t) => t.code === m.vehicleTypeCode);
      if (type === undefined) return [];
      const cost = rowFor(costs, type.id, m.warehouseId);
      const card = rowFor(normal, type.id, m.warehouseId);
      const s = cost === undefined || card === undefined ? null : suggestionOf(m, cost, card);
      return s === null
        ? []
        : [
            {
              id: uuidv7(),
              month: toDate(month.from),
              warehouseId: m.warehouseId,
              vehicleTypeId: type.id,
              ...s,
            },
          ];
    });
    return data.length === 0 ? 0 : repo.createSuggestions(data);
  }

  // ── Admin ──

  margin(q: { from: string; to: string; groupBy: GroupBy }) {
    return this.deps.cache.getOrSet(
      logisticsKeys.metrics('delivery-margin', q.from, q.to, q.groupBy),
      REPORT_TTL_S,
      () => this.loadMargin(q),
    );
  }

  private async loadMargin(q: { from: string; to: string; groupBy: GroupBy }) {
    const { rows, costedUntil } = await this.deps.deliveryCostsRepository.margin(
      q.from,
      q.to,
      q.groupBy,
    );
    const total = rows.find((r) => r.total);
    return {
      from: q.from,
      to: q.to,
      groupBy: q.groupBy,
      costedUntil: costedUntil?.toISOString() ?? null,
      totals: total === undefined ? null : marginView(total),
      groups: rows
        .filter((r) => !r.total)
        .map((r) => ({ key: r.key, label: r.label, ...marginView(r) })),
    };
  }

  async suggestions(q: { status?: string; month?: string; cursor?: string; limit: number }) {
    const rows = await this.deps.deliveryCostsRepository.suggestions({ ...q, limit: q.limit + 1 });
    const page = rows.slice(0, q.limit);
    return {
      items: page.map(view),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /** Writes the measured values into the draft rates (`basePaise` = the admin's own price). */
  apply(caller: Caller, id: string, input: { reason: string; basePaise?: number }) {
    return this.decide(caller, id, 'APPLIED', input.reason, input.basePaise);
  }

  dismiss(caller: Caller, id: string, input: { reason: string }) {
    return this.decide(caller, id, 'DISMISSED', input.reason);
  }

  private decide(
    caller: Caller,
    id: string,
    status: 'APPLIED' | 'DISMISSED',
    reason: string,
    basePaise?: number,
  ) {
    const { deliveryCostsRepository: repo, deliveryRatesAdminService, auditService } = this.deps;
    return this.deps.runInTransaction(async (tx) => {
      const s = await repo.lockSuggestion(tx, id);
      if (s === null) throw new NotFoundError('Rate suggestion');
      if (s.status !== 'OPEN')
        throw conflict('ALREADY_DECIDED', `This suggestion is already ${s.status}`);
      const values = {
        vehicleTypeId: s.vehicleTypeId,
        warehouseId: s.warehouseId,
        routeKm: s.routeKm,
        drops: s.drops,
        routeShareBp: s.routeShareBp,
        basePaise: basePaise ?? s.suggestedBasePaise,
      };
      if (status === 'APPLIED') await deliveryRatesAdminService.applyMeasured(tx, caller, values);
      const row = await repo.decide(tx, id, {
        status,
        decidedBy: caller.userId,
        decisionReason: reason,
      });
      await auditService.record(tx, actorOf(caller), {
        action: `delivery_rates.suggestion_${status.toLowerCase()}`,
        targetType: 'delivery_rates',
        targetId: id,
        warehouseId: s.warehouseId,
        after: status === 'APPLIED' ? { status, ...values } : { status },
        reason,
      });
      return view(row);
    });
  }
}
