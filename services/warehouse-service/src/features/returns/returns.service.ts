import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import { type Tx, advisoryXactLock } from '@farmx/database';
import { type OrderReturnApprovedV1, WAREHOUSE_EVENTS } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { HoldPosition } from '../quarantine/index.js';
import { isVendorOwned } from '../stock/index.js';
import type { WmsReturnRow, WmsReturnUpdate } from './returns.repository.js';
import {
  type BEARERS,
  type Bearer,
  type ReturnAction,
  bearerAfter,
  costBooked,
  suggestedBearer,
  takeLots,
} from './returns.rules.js';

export interface ReturnLine {
  orderLineNo: number;
  variantId: string;
  qty: number;
  receivedQty: number;
  acceptedQty: number;
}
export interface ReturnUnit {
  id: string;
  orderLineNo: number;
  variantId: string;
  batchId: string;
  positionId: string;
  qty: number;
  condition: string | null;
  grade: string | null;
  coldChainIntact: boolean | null;
  note: string | null;
  disposition: string | null;
  dispositionRef: string | null;
  /** D-84: the lot it was issued from. Absent on units received before D-84 (reversed at receipt). */
  allocationId?: string;
  /** D-84: who pays for it; null = not decided yet. */
  borneBy?: Bearer | null;
}
type Status = WmsReturnRow['status'];
/** One lot of a shipment and how many of its units are back. */
export interface LotBack {
  id: string;
  lineNo: number;
  variantId: string;
  batchId: string;
  positionId: string;
  qty: number;
  back: number;
}
export interface ShipmentFacts {
  id: string;
  shipmentNo: string;
  orderId: string;
  warehouseId: string;
  lines: {
    lineNo: number;
    orderLineNo: number | null;
    dispatchedQty: number;
    unitPrice: { toString(): string };
  }[];
}

const COLD = new Set(['CC_REF', 'CC_FRZ']);
const LABEL: Record<Status, string> = {
  EXPECTED: 'Expected',
  PICKUP_SCHEDULED: 'Pickup scheduled',
  PICKED_UP: 'Picked up',
  RECEIVED: 'Received',
  INSPECTED: 'Graded',
  CLOSED: 'Closed',
  CANCELLED: 'Cancelled',
};
/** Disposition → quality hold reason (RTV / disposal are decided through the W14 investigation). */
const HOLD_REASON: Record<string, string> = {
  HOLD: 'CUSTOMER_COMPLAINT',
  RTV: 'DAMAGE',
  DISPOSAL: 'DAMAGE',
};

const actorOf = (c: Caller) => ({ userId: c.userId, ip: c.ip, requestId: c.requestId });
const conflict = (message: string, reason: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });
const linesOf = (r: WmsReturnRow) => r.lines as unknown as ReturnLine[];
const unitsOf = (r: WmsReturnRow) => r.units as unknown as ReturnUnit[];
const json = (v: unknown) => v as never;
/** D-78: IST day range (default the last 30 days) and the equally long period before it. */
const returnPeriod = (from: string | undefined, to: string | undefined) => {
  const t = to ?? new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
  const f =
    from ?? new Date(Date.parse(`${t}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10);
  const start = new Date(`${f}T00:00:00+05:30`);
  const end = new Date(Date.parse(`${t}T00:00:00+05:30`) + 86_400_000);
  if (end <= start || end.getTime() - start.getTime() > 400 * 86_400_000)
    throw new ValidationError([
      { path: 'querystring.from', message: 'from must be on or before to, at most 400 days' },
    ]);
  return {
    from: f,
    to: t,
    start,
    end,
    prevStart: new Date(start.getTime() - (end.getTime() - start.getTime())),
  };
};

/**
 * D-77 W17.04–W17.08, warehouse side of returns. A customer return arrives approved from
 * order-service; an RTO is born when a failed delivery is returned (fulfilment, same tx). Pickup →
 * receiving into RETURNED (RT receipt, batches checked against what this shipment delivered) →
 * grading → per-unit disposition: RESTOCK (RETURNED → AVAILABLE; cold chain needs GLOBAL
 * inventory.quarantine_release) or a W14 quality hold (HOLD / RTV / DISPOSAL, decided by its
 * investigation). Every change: row lock + expectedVersion + audit + `warehouse.return_updated.v1`.
 * D-84: the disposition also settles who pays for the unit, once; the vendor's sale is touched only
 * then, never at receipt. Lock order: return row → title events → stock positions (engine).
 */
export class WmsReturns {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'wmsReturnsRepository'
      | 'fulfilmentRepository'
      | 'titleEvents'
      | 'lossCases'
      | 'stockRepository'
      | 'stockService'
      | 'stockEngine'
      | 'quarantineService'
      | 'dispatchRepository'
      | 'warehousesService'
      | 'auditService'
      | 'runInTransaction'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.wmsReturnsRepository;
  }

  // ── Events / hooks (caller's transaction) ──

  /** order.return_approved.v1 → EXPECTED at the shipment's warehouse (idempotent per return). */
  async onReturnApproved(tx: Tx, d: OrderReturnApprovedV1): Promise<void> {
    const s = await this.deps.fulfilmentRepository.shipment(d.shipmentId, tx);
    if (s === null) {
      this.deps.logger.error(
        { returnId: d.returnId, shipmentId: d.shipmentId },
        'approved return for an unknown shipment',
      );
      return;
    }
    const created = await this.repo.create(tx, {
      id: uuidv7(),
      returnNo: await this.deps.stockService.nextDocNo(tx, 'RX'),
      sourceKey: `ret:${d.returnId}`,
      type: 'CUSTOMER_RETURN',
      orderReturnId: d.returnId,
      orderReturnNo: d.returnNo,
      orderId: d.orderId,
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      warehouseId: s.warehouseId,
      biological: d.biological,
      reasonCode: d.reasonCode ?? null,
      lines: json(d.lines.map((l) => ({ ...l, receivedQty: 0, acceptedQty: 0 }))),
    });
    if (created !== null) await this.emit(tx, created, d.returnId);
  }

  /**
   * Failed delivery returned (fulfilment returnInTx): an RTO record already RECEIVED. Units that did
   * not come back open a loss case; the buyer is credited for all of them either way.
   */
  async rtoInTx(
    tx: Tx,
    caller: Caller,
    s: ShipmentFacts,
    lots: readonly LotBack[],
    buyerFault: boolean | null,
  ): Promise<void> {
    if (lots.length === 0) return;
    await this.comeBack(tx, caller, s, { type: 'RTO', sourceKey: `rto:${s.id}`, lots, buyerFault });
    await this.deps.lossCases.openInTx(
      tx,
      actorOf(caller),
      s,
      'LOST',
      lots.map((l) => ({ ...l, missing: l.qty - l.back })),
    );
  }

  /** D-84: units reported missing turned up at the warehouse (loss case). Not sent to order-service. */
  foundInTx(
    tx: Tx,
    caller: Caller,
    s: ShipmentFacts,
    sourceKey: string,
    lots: readonly LotBack[],
  ): Promise<string> {
    return this.comeBack(tx, caller, s, { type: 'FOUND', sourceKey, lots, buyerFault: null });
  }

  /** Units that never reached the buyer are back: one received unit row per lot, ready for grading. */
  private async comeBack(
    tx: Tx,
    caller: Caller,
    s: ShipmentFacts,
    d: { type: string; sourceKey: string; lots: readonly LotBack[]; buyerFault: boolean | null },
  ): Promise<string> {
    const lineOf = new Map(s.lines.map((l) => [l.lineNo, l.orderLineNo]));
    const units: ReturnUnit[] = d.lots
      .filter((a) => a.back > 0)
      .map((a) => ({
        id: uuidv7(),
        orderLineNo: lineOf.get(a.lineNo) ?? 0,
        variantId: a.variantId,
        batchId: a.batchId,
        positionId: a.positionId,
        qty: a.back,
        condition: null,
        grade: null,
        coldChainIntact: null,
        note: null,
        disposition: null,
        dispositionRef: null,
        allocationId: a.id,
        borneBy: null,
      }));
    const lines = new Map<number, ReturnLine>();
    for (const a of d.lots) {
      const orderLineNo = lineOf.get(a.lineNo) ?? 0;
      const l = lines.get(orderLineNo) ?? {
        orderLineNo,
        variantId: a.variantId,
        qty: 0,
        receivedQty: 0,
        acceptedQty: 0,
      };
      l.qty += a.qty;
      l.receivedQty += a.back;
      lines.set(orderLineNo, l);
    }
    const variants = await this.deps.stockService.projection(
      d.lots.map((a) => a.variantId),
      tx,
    );
    const now = new Date();
    const created = await this.repo.create(tx, {
      id: uuidv7(),
      returnNo: await this.deps.stockService.nextDocNo(tx, 'RX'),
      sourceKey: d.sourceKey,
      type: d.type,
      // Nothing came back: there is nothing to grade.
      ...(units.length === 0 ? { status: 'CLOSED', closedAt: now } : { status: 'RECEIVED' }),
      orderId: s.orderId,
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      warehouseId: s.warehouseId,
      biological: variants.some((v) => COLD.has(v.temperatureClass)),
      buyerFault: d.buyerFault,
      lines: json([...lines.values()]),
      units: json(units),
      receivedAt: now,
      receivedBy: caller.userId,
    });
    if (created === null)
      throw conflict('This shipment is already on a return', 'RETURN_EXISTS', { shipmentId: s.id });
    await this.emit(tx, created, caller.requestId);
    return created.id;
  }

  // ── Reads ──

  async list(
    caller: Caller,
    q: {
      warehouseId?: string;
      status?: string;
      type?: string;
      q?: string;
      from?: string;
      to?: string;
      reason?: string;
    },
    p: Paging,
  ) {
    if (q.warehouseId !== undefined) caller.access.require('returns.view', q.warehouseId);
    const after = decodeCursor(p.cursor)?.[0];
    const { from, to, reason, ...rest } = q;
    const rows = await this.repo.list(caller.access.scope('returns.view'), {
      ...rest,
      ...(from === undefined ? {} : { from: new Date(`${from}T00:00:00+05:30`) }),
      ...(to === undefined
        ? {}
        : { to: new Date(Date.parse(`${to}T00:00:00+05:30`) + 86_400_000) }),
      ...(reason === undefined
        ? {}
        : { type: 'RTO', shipmentIds: await this.repo.shipmentsWithReason(reason) }),
      ...(typeof after === 'string' ? { cursor: after } : {}),
      limit: p.limit,
    });
    const page = toPageResult(rows, { limit: p.limit }, (r) => [r.id]);
    const [facts, variants] = await Promise.all([
      this.repo.facts(page.items),
      this.deps.stockService.projection(
        page.items.flatMap((r) =>
          linesOf(r)[0] === undefined ? [] : [linesOf(r)[0]?.variantId ?? ''],
        ),
      ),
    ]);
    return {
      ...page,
      items: page.items.map((r) => ({ ...this.summary(r), ...this.extras(r, facts, variants) })),
    };
  }

  /** D-78 C51: reason (the failed delivery's, or the customer's), product summary, value; refund is order-service's. */
  private extras(
    r: WmsReturnRow,
    facts: Map<string, { reason: string | null; valuePaise: number }>,
    variants: readonly { variantId: string; name: string | null }[],
  ) {
    const lines = linesOf(r);
    const first = variants.find((v) => v.variantId === lines[0]?.variantId);
    return {
      reason: facts.get(r.id)?.reason ?? r.reasonCode,
      productSummary:
        lines.length === 0
          ? null
          : `${first?.name ?? 'Product'}${lines.length > 1 ? ` +${String(lines.length - 1)} more` : ''}`,
      valuePaise: facts.get(r.id)?.valuePaise ?? null,
      /** Future: credit notes and refunds live in order-service (admin only); not mirrored here. */
      refund: null,
    };
  }

  /** D-78 N18 returns KPIs (default the last 30 IST days) with the change against the period before. */
  async kpis(
    caller: Caller,
    warehouseId: string | undefined,
    range: { from?: string; to?: string },
  ) {
    if (warehouseId !== undefined) caller.access.require('returns.view', warehouseId);
    const scope = caller.access.scope('returns.view');
    const r = returnPeriod(range.from, range.to);
    const [rows, before] = await Promise.all([
      this.repo.periodRows(scope, warehouseId, r.start, r.end),
      this.repo.periodRows(scope, warehouseId, r.prevStart, r.start),
    ]);
    const n = (...s: string[]) => rows.filter((x) => s.includes(x.status)).length;
    return {
      from: r.from,
      to: r.to,
      total: rows.length,
      inProcess: n('PICKUP_SCHEDULED', 'PICKED_UP', 'RECEIVED', 'INSPECTED'),
      closed: n('CLOSED'),
      rejected: n('CANCELLED'),
      inTransit: n('PICKED_UP'),
      /** Future: refund / credit value is order-service data. */
      refundCreditPaise: null,
      delta: {
        previous: { total: before.length },
        changePct: {
          total:
            before.length === 0
              ? null
              : Math.round(((rows.length - before.length) / before.length) * 1000) / 10,
        },
        basis: 'PREVIOUS_PERIOD',
      },
    };
  }

  /** D-78 N19 returns analytics (default the last 30 IST days). */
  async analytics(
    caller: Caller,
    warehouseId: string | undefined,
    range: { from?: string; to?: string },
  ) {
    if (warehouseId !== undefined) caller.access.require('returns.view', warehouseId);
    const scope = caller.access.scope('returns.view');
    const r = returnPeriod(range.from, range.to);
    const [rows, delivered] = await Promise.all([
      this.repo.periodRows(scope, warehouseId, r.start, r.end),
      this.repo.delivered(scope, warehouseId, r.start, r.end),
    ]);
    const facts = await this.repo.facts(rows);
    const pctOf = (x: number, of: number) => (of === 0 ? 0 : Math.round((x / of) * 1000) / 10);
    const byDay = new Map<string, number>();
    for (const x of rows) {
      const day = new Date(x.createdAt.getTime() + 330 * 60_000).toISOString().slice(0, 10);
      byDay.set(day, (byDay.get(day) ?? 0) + 1);
    }
    const reasons = new Map<string, number>();
    for (const x of rows) {
      const k =
        x.type === 'RTO'
          ? (facts.get(x.id)?.reason ?? 'FAILED_DELIVERY')
          : (x.reasonCode ?? 'CUSTOMER_RETURN');
      reasons.set(k, (reasons.get(k) ?? 0) + 1);
    }
    const units = rows.flatMap((x) => x.units as unknown as ReturnUnit[]);
    const unitQty = units.reduce((n, u) => n + u.qty, 0);
    const damaged = units
      .filter((u) => u.condition === 'DAMAGED' || u.condition === 'PACKAGING_DAMAGED')
      .reduce((n, u) => n + u.qty, 0);
    const closed = rows.filter((x) => x.closedAt !== null);
    const disp = new Map<string, number>();
    for (const u of units) {
      const k =
        u.disposition === null
          ? 'PENDING'
          : u.disposition === 'RESTOCK'
            ? 'RESTOCK'
            : u.disposition === 'RTV'
              ? 'RETURN_TO_VENDOR'
              : u.disposition === 'DISPOSAL'
                ? 'SCRAP'
                : u.disposition;
      disp.set(k, (disp.get(k) ?? 0) + u.qty);
    }
    const stage = (...s: string[]) => rows.filter((x) => s.includes(x.status)).length;
    return {
      from: r.from,
      to: r.to,
      trend: [...byDay]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([day, count]) => ({ day, count })),
      reasons: [...reasons]
        .sort((a, b) => b[1] - a[1])
        .map(([reason, count]) => ({ reason, count, pct: pctOf(count, rows.length) })),
      insights: {
        avgCycleDays:
          closed.length === 0
            ? null
            : Math.round(
                (closed.reduce(
                  (n, x) => n + ((x.closedAt?.getTime() ?? 0) - x.createdAt.getTime()),
                  0,
                ) /
                  closed.length /
                  86_400_000) *
                  10,
              ) / 10,
        returnRatePct: delivered === 0 ? null : pctOf(rows.length, delivered),
        damageRatioPct: unitQty === 0 ? null : pctOf(damaged, unitQty),
        valueAtRiskPaise: rows
          .filter((x) => x.status !== 'CLOSED' && x.status !== 'CANCELLED')
          .reduce((n, x) => n + (facts.get(x.id)?.valuePaise ?? 0), 0),
      },
      flow: [
        { stage: 'REQUESTED', count: stage('EXPECTED') },
        { stage: 'PICKUP_SCHEDULED', count: stage('PICKUP_SCHEDULED', 'PICKED_UP') },
        { stage: 'RECEIVED', count: stage('RECEIVED') },
        { stage: 'IN_QC', count: stage('INSPECTED') },
        { stage: 'CLOSED', count: stage('CLOSED') },
      ],
      dispositions: [...disp].map(([type, count]) => ({ type, count, pct: pctOf(count, unitQty) })),
    };
  }

  async get(caller: Caller, id: string) {
    const r = await this.visible(caller, id);
    const units = unitsOf(r);
    const [variants, batches, positions, history] = await Promise.all([
      this.deps.stockService.projection(linesOf(r).map((l) => l.variantId)),
      this.deps.stockService.batchFacts(units.map((u) => u.batchId)),
      this.deps.stockRepository.positionsByIds(units.map((u) => u.positionId)),
      this.deps.auditService.forTargets([r.id], null, 100),
    ]);
    const owner = new Map(positions.map((p) => [p.id, p.ownerType]));
    const v = new Map(variants.map((x) => [x.variantId, x]));
    const b = new Map(batches.map((x) => [x.id, x]));
    return {
      ...this.summary(r),
      lines: linesOf(r).map((l) => ({
        ...l,
        sku: v.get(l.variantId)?.sku ?? null,
        name: v.get(l.variantId)?.name ?? null,
      })),
      units: units.map((u) => ({
        ...u,
        sku: v.get(u.variantId)?.sku ?? null,
        name: v.get(u.variantId)?.name ?? null,
        batchNo: b.get(u.batchId)?.batchNo ?? null,
        expiryDate: b.get(u.batchId)?.expiryDate ?? null,
        ownerType: owner.get(u.positionId) ?? null,
        borneBy: u.borneBy ?? null,
        suggestedBorneBy: suggestedBearer({ ...r, grade: u.grade }),
      })),
      pickup: {
        date: r.pickupDate,
        driverId: r.driverId,
        vehicleId: r.vehicleId,
        attempts: r.pickupAttempts,
        failReason: r.pickupFailReason,
        pickedUpAt: r.pickedUpAt,
      },
      receiptId: r.receiptId,
      receiptNo: r.receiptNo,
      evidenceKeys: r.evidenceKeys,
      receivedBy: r.receivedBy,
      inspectedAt: r.inspectedAt,
      inspectedBy: r.inspectedBy,
      cancelReason: r.cancelReason,
      history,
    };
  }

  // ── Pickup (W17.05) ──

  async schedulePickup(
    caller: Caller,
    id: string,
    input: {
      expectedVersion: number;
      pickupDate: string;
      driverId?: string | null;
      vehicleId?: string | null;
    },
  ) {
    return this.change(
      caller,
      id,
      input.expectedVersion,
      'returns.manage',
      ['EXPECTED', 'PICKUP_SCHEDULED'],
      async (tx, r) => {
        if (r.type !== 'CUSTOMER_RETURN') throw conflict('An RTO needs no pickup', 'INVALID_STATE');
        const [driver, vehicle] = await Promise.all([
          input.driverId == null ? null : this.deps.dispatchRepository.driver(input.driverId, tx),
          input.vehicleId == null
            ? null
            : this.deps.dispatchRepository.vehicle(input.vehicleId, tx),
        ]);
        if (input.driverId != null && driver?.status !== 'ACTIVE')
          throw new ValidationError([{ path: 'body.driverId', message: 'not an active driver' }]);
        if (input.vehicleId != null && vehicle?.status !== 'ACTIVE')
          throw new ValidationError([{ path: 'body.vehicleId', message: 'not an active vehicle' }]);
        return {
          data: {
            status: 'PICKUP_SCHEDULED',
            pickupDate: new Date(`${input.pickupDate}T00:00:00Z`),
            driverId: input.driverId ?? null,
            vehicleId: input.vehicleId ?? null,
            pickupFailReason: null,
          },
          action: 'return.pickup_scheduled',
          after: {
            pickupDate: input.pickupDate,
            driverId: input.driverId ?? null,
            vehicleId: input.vehicleId ?? null,
          },
        };
      },
    );
  }

  async pickedUp(caller: Caller, id: string, input: { expectedVersion: number }) {
    return this.change(
      caller,
      id,
      input.expectedVersion,
      'returns.manage',
      ['PICKUP_SCHEDULED'],
      () =>
        Promise.resolve({
          data: { status: 'PICKED_UP', pickedUpAt: new Date() },
          action: 'return.picked_up',
        }),
    );
  }

  /** Pickup failed: back to EXPECTED (reschedule), attempt counted. */
  async pickupFailed(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; reason: string },
  ) {
    return this.change(
      caller,
      id,
      input.expectedVersion,
      'returns.manage',
      ['PICKUP_SCHEDULED'],
      (_tx, r) =>
        Promise.resolve({
          data: {
            status: 'EXPECTED',
            pickupAttempts: r.pickupAttempts + 1,
            pickupFailReason: input.reason,
          },
          action: 'return.pickup_failed',
          reason: input.reason,
        }),
    );
  }

  /** Before the goods are picked up; order-service follows (its return becomes CANCELLED). */
  async cancel(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    return this.change(
      caller,
      id,
      input.expectedVersion,
      'returns.manage',
      ['EXPECTED', 'PICKUP_SCHEDULED'],
      () =>
        Promise.resolve({
          data: { status: 'CANCELLED', cancelledAt: new Date(), cancelReason: input.reason },
          action: 'return.cancelled',
          reason: input.reason,
        }),
    );
  }

  // ── Receiving (W17.06) ──

  /**
   * Units come back into RETURNED with an RT receipt. Each line names the batch scanned; it must be
   * a batch this shipment delivered for that order line, within what was delivered and approved.
   * D-84: units of one batch may belong to two owners, so each goes back to a lot it was issued from.
   */
  async receive(
    caller: Caller,
    id: string,
    input: {
      expectedVersion: number;
      lines: {
        orderLineNo: number;
        batchId: string;
        qty: number;
        condition: string;
        binId?: string | null;
      }[];
      evidenceKeys?: string[];
      notes?: string;
    },
  ) {
    return this.change(
      caller,
      id,
      input.expectedVersion,
      'inventory.receive',
      ['EXPECTED', 'PICKUP_SCHEDULED', 'PICKED_UP'],
      async (tx, r) => {
        const lines = linesOf(r);
        const allocations = (
          await this.deps.fulfilmentRepository.allocations(r.shipmentId, tx)
        ).filter((a) => a.status === 'ISSUED');
        const shipment = await this.deps.fulfilmentRepository.shipment(r.shipmentId, tx);
        const orderLine = new Map((shipment?.lines ?? []).map((l) => [l.lineNo, l.orderLineNo]));
        const perLine = new Map<number, number>();
        const perBatch = new Map<string, number>();
        const issues: { path: string; message: string }[] = [];
        for (const [i, l] of input.lines.entries()) {
          const line = lines.find((x) => x.orderLineNo === l.orderLineNo);
          perLine.set(l.orderLineNo, (perLine.get(l.orderLineNo) ?? 0) + l.qty);
          const key = `${String(l.orderLineNo)}:${l.batchId}`;
          perBatch.set(key, (perBatch.get(key) ?? 0) + l.qty);
          if (line === undefined)
            issues.push({
              path: `body.lines.${String(i)}.orderLineNo`,
              message: 'not in this return',
            });
        }
        if (issues.length > 0) throw new ValidationError(issues);
        for (const [lineNo, qty] of perLine) {
          const approved = lines.find((x) => x.orderLineNo === lineNo)?.qty ?? 0;
          if (qty > approved)
            throw conflict(
              `Line ${String(lineNo)}: only ${String(approved)} units were approved`,
              'OVER_RECEIPT',
              { orderLineNo: lineNo, approved },
            );
        }
        // Two returns of one shipment received at once would both take the same lot.
        await advisoryXactLock(tx, `wms-return-lots:${r.shipmentId}`);
        const back = await this.repo.unitsBack(tx, r);
        const lots = allocations.map((a) => ({ ...a, free: a.qty - (back.get(a.id) ?? 0) }));
        const sent = (lineNo: number, batchId: string) =>
          lots.filter((a) => orderLine.get(a.lineNo) === lineNo && a.batchId === batchId);
        for (const [key, qty] of perBatch) {
          const [lineNo, batchId] = key.split(':') as [string, string];
          const delivered = sent(Number(lineNo), batchId).reduce((n, a) => n + a.free, 0);
          if (qty > delivered)
            throw conflict(
              delivered === 0
                ? 'This batch was not delivered on this shipment'
                : `Only ${String(delivered)} units of this batch were delivered`,
              'WRONG_BATCH',
              { orderLineNo: Number(lineNo), batchId, delivered },
            );
        }
        // Owner of the units = owner of the position they were issued from.
        const rows = [];
        for (const l of input.lines) {
          const parts = takeLots(sent(l.orderLineNo, l.batchId), l.qty);
          if (parts === null) throw new Error('validated batch vanished');
          for (const { lot, qty } of parts) {
            lot.free -= qty;
            const p = await this.deps.stockRepository.position(lot.positionId, tx);
            const ownerType = p?.ownerType ?? 'FARMX';
            rows.push({
              ...l,
              qty,
              allocationId: lot.id,
              variantId: lot.variantId,
              ownerType,
              vendorId: isVendorOwned(ownerType) ? (p?.vendorId ?? null) : null,
            });
          }
        }
        const receipt = await this.deps.stockService.recordReceipt(tx, {
          warehouseId: r.warehouseId,
          sourceType: 'RETURN',
          notes: input.notes ?? `Return ${r.returnNo}`,
          receivedBy: caller.userId,
          lines: rows.map((l, i) => ({
            lineNo: i + 1,
            variantId: l.variantId,
            batchId: l.batchId,
            binId: l.binId ?? null,
            qty: l.qty,
            ownerType: l.ownerType,
            vendorId: l.vendorId,
            initialStatus: 'RETURNED' as const,
          })),
        });
        const units: ReturnUnit[] = [];
        for (const l of rows) {
          const res = await this.deps.stockEngine.apply(
            tx,
            [
              {
                type: 'RETURN',
                from: 'DELIVERED',
                to: 'RETURNED',
                qty: l.qty,
                target: {
                  warehouseId: r.warehouseId,
                  variantId: l.variantId,
                  batchId: l.batchId,
                  binId: l.binId ?? null,
                  ownerType: l.ownerType,
                  vendorId: l.vendorId,
                },
              },
            ],
            {
              commandId: uuidv7(),
              kind: 'RETURN',
              refType: 'RECEIPT',
              refId: receipt.id,
              refNo: receipt.cnNo,
              reason: `Return ${r.returnNo}`,
              actorUserId: caller.userId,
              requestId: caller.requestId,
              enforce: 'system',
            },
          );
          const positionId = res.positionIds[0];
          if (positionId === undefined) throw new Error('return receipt resolved no position');
          units.push({
            id: uuidv7(),
            orderLineNo: l.orderLineNo,
            variantId: l.variantId,
            batchId: l.batchId,
            positionId,
            qty: l.qty,
            condition: l.condition,
            grade: null,
            coldChainIntact: null,
            note: null,
            disposition: null,
            dispositionRef: null,
            allocationId: l.allocationId,
            borneBy: null,
          });
        }
        return {
          data: {
            status: 'RECEIVED',
            receiptId: receipt.id,
            receiptNo: receipt.cnNo,
            receivedAt: new Date(),
            receivedBy: caller.userId,
            evidenceKeys: input.evidenceKeys ?? [],
            units: json(units),
            lines: json(lines.map((l) => ({ ...l, receivedQty: perLine.get(l.orderLineNo) ?? 0 }))),
          },
          action: 'return.received',
          after: { receiptNo: receipt.cnNo, units: units.reduce((n, u) => n + u.qty, 0) },
        };
      },
    );
  }

  // ── Grading (W17.07) ──

  /** Every received unit row gets a grade; acceptedQty = units not graded NOT_ELIGIBLE. */
  async inspect(
    caller: Caller,
    id: string,
    input: {
      expectedVersion: number;
      units: { unitId: string; grade: string; coldChainIntact?: boolean; note?: string }[];
    },
  ) {
    return this.change(
      caller,
      id,
      input.expectedVersion,
      'inventory.receive',
      ['RECEIVED'],
      (_tx, r) => {
        const units = unitsOf(r);
        const graded = new Map(input.units.map((u) => [u.unitId, u]));
        const missing = units.filter((u) => !graded.has(u.id));
        const unknown = input.units.filter((u) => !units.some((x) => x.id === u.unitId));
        if (missing.length > 0 || unknown.length > 0)
          throw new ValidationError([
            ...missing.map((u) => ({ path: 'body.units', message: `unit ${u.id} is not graded` })),
            ...unknown.map((u) => ({
              path: 'body.units',
              message: `unit ${u.unitId} is not in this return`,
            })),
          ]);
        // The buyer never had the goods of a failed delivery, so it cannot have damaged them.
        if (r.type !== 'CUSTOMER_RETURN' && input.units.some((u) => u.grade === 'NOT_ELIGIBLE'))
          throw new ValidationError([
            { path: 'body.units', message: 'NOT_ELIGIBLE is for customer returns only' },
          ]);
        if (r.biological && input.units.some((u) => u.coldChainIntact === undefined))
          throw new ValidationError([
            { path: 'body.units', message: 'coldChainIntact is required for a cold-chain return' },
          ]);
        const next = units.map((u) => {
          const g = graded.get(u.id);
          return {
            ...u,
            grade: g?.grade ?? null,
            coldChainIntact: g?.coldChainIntact ?? null,
            note: g?.note ?? null,
          };
        });
        const accepted = (lineNo: number) =>
          next
            .filter((u) => u.orderLineNo === lineNo && u.grade !== 'NOT_ELIGIBLE')
            .reduce((n, u) => n + u.qty, 0);
        return Promise.resolve({
          data: {
            status: 'INSPECTED',
            inspectedAt: new Date(),
            inspectedBy: caller.userId,
            units: json(next),
            lines: json(linesOf(r).map((l) => ({ ...l, acceptedQty: accepted(l.orderLineNo) }))),
          },
          action: 'return.inspected',
          after: { grades: input.units.map((u) => ({ unitId: u.unitId, grade: u.grade })) },
        });
      },
    );
  }

  // ── Disposition (W17.08) ──

  /**
   * Per graded unit: RESTOCK (RESELLABLE only; cold chain / broken chain needs GLOBAL
   * inventory.quarantine_release) or a quality hold from RETURNED (HOLD / RTV / DISPOSAL; the
   * hold's investigation decides return-to-vendor or disposal). All units done → CLOSED.
   * D-84: it also says who pays. RESTOCK = nobody, RTV = the vendor, DISPOSAL = `borneBy`; HOLD
   * leaves it open until the hold is decided (`holdDecided`).
   */
  async disposition(
    caller: Caller,
    id: string,
    input: {
      expectedVersion: number;
      units: {
        unitId: string;
        action: ReturnAction;
        note: string;
        borneBy?: (typeof BEARERS)[number];
      }[];
    },
  ) {
    return this.change(
      caller,
      id,
      input.expectedVersion,
      'inventory.receive',
      ['INSPECTED'],
      async (tx, r) => {
        const units = unitsOf(r);
        const plan = input.units.map((d, i) => {
          const u = units.find((x) => x.id === d.unitId);
          if (u === undefined)
            throw new ValidationError([
              { path: 'body.units', message: `unit ${d.unitId} is not in this return` },
            ]);
          if (u.disposition !== null)
            throw conflict(`Unit ${u.id} already has a disposition`, 'ALREADY_DISPOSED', {
              unitId: u.id,
            });
          if (d.action === 'RESTOCK' && u.grade !== 'RESELLABLE')
            throw conflict('Only units graded RESELLABLE go back to stock', 'NOT_RESELLABLE', {
              unitId: u.id,
            });
          return {
            d,
            u,
            bearer: this.bearer(u, d.action, d.borneBy, `units.${String(i)}.borneBy`),
          };
        });
        await this.settle(
          tx,
          r,
          plan.flatMap(({ u, bearer }) => (bearer === null ? [] : [{ u, bearer }])),
        );
        const done: { unitId: string; action: string; ref: string; borneBy: Bearer | null }[] = [];
        for (const { d, u, bearer } of plan) {
          let ref: string;
          u.borneBy = bearer;
          if (bearer !== null)
            u.positionId = await this.bookLoss(tx, caller, r, u, bearer, 'RETURNED');
          if (d.action === 'RESTOCK') {
            if (
              (r.biological || u.coldChainIntact === false) &&
              !caller.access.isGlobal('inventory.quarantine_release')
            )
              throw new ForbiddenError('Cold-chain returns are restocked by Super Admin only', {
                details: { reason: 'SUPER_ADMIN_ONLY' },
              });
            await this.deps.stockEngine.apply(
              tx,
              [
                {
                  type: 'RESTOCK',
                  from: 'RETURNED',
                  to: 'AVAILABLE',
                  qty: u.qty,
                  source: { id: u.positionId },
                },
              ],
              {
                commandId: uuidv7(),
                kind: 'RESTOCK',
                refType: 'RETURN',
                refId: r.id,
                refNo: r.returnNo,
                reason: d.note,
                actorUserId: caller.userId,
                requestId: caller.requestId,
                enforce: { access: caller.access },
              },
            );
            ref = 'AVAILABLE';
          } else {
            caller.access.require('quality.hold_create', r.warehouseId);
            ref = await this.deps.quarantineService.holdInTx(
              tx,
              actorOf(caller),
              {
                warehouseId: r.warehouseId,
                batchId: u.batchId,
                variantId: u.variantId,
                qty: u.qty,
                reasonCode: HOLD_REASON[d.action] ?? 'OTHER',
                notes: `Return ${r.returnNo} (${d.action}): ${d.note}`,
                source: 'RETURN',
                sourceRef: r.id,
                from: 'RETURNED',
                positionId: u.positionId,
              },
              { access: caller.access },
            );
          }
          u.disposition = d.action;
          u.dispositionRef = ref;
          done.push({ unitId: u.id, action: d.action, ref, borneBy: bearer });
        }
        const closed = units.every((u) => u.disposition !== null);
        return {
          data: {
            units: json(units),
            ...(closed ? { status: 'CLOSED' as const, closedAt: new Date() } : {}),
          },
          action: 'return.disposition',
          after: { done },
        };
      },
    );
  }

  /**
   * D-84: a quality hold raised from a return gets its outcome (quarantine, same tx, hold locked):
   * settles who pays for its unit if that was left open. Returns the bearer and the held positions;
   * null = not a return's hold, or goods received before D-84 (reversed at receipt).
   */
  async holdDecided(
    tx: Tx,
    caller: Caller,
    h: {
      id: string;
      holdNo: string;
      source: string;
      sourceRef: string | null;
      positions: HoldPosition[];
    },
    outcome: 'RELEASE' | 'RTV' | 'DISPOSAL',
    chosen?: (typeof BEARERS)[number],
  ): Promise<{ bearer: Bearer; positions: HoldPosition[] } | null> {
    if (h.source !== 'RETURN' || h.sourceRef === null) return null;
    const r = await this.repo.lock(tx, h.sourceRef);
    const units = r === null ? [] : unitsOf(r);
    const u = units.find((x) => x.dispositionRef === h.id);
    if (r === null || u?.allocationId === undefined) return null;
    if (u.borneBy != null) return { bearer: u.borneBy, positions: h.positions };
    const bearer = this.bearer(u, outcome === 'RELEASE' ? 'RESTOCK' : outcome, chosen, 'borneBy');
    if (bearer === null) return null;
    await this.settle(tx, r, [{ u, bearer }]);
    u.borneBy = bearer;
    u.positionId = await this.bookLoss(tx, caller, r, u, bearer, 'QUARANTINED');
    await this.repo.update(tx, r.id, { units: json(units) });
    await this.deps.auditService.record(tx, actorOf(caller), {
      action: 'return.unit_settled',
      targetType: 'return',
      targetId: r.id,
      after: { unitId: u.id, holdNo: h.holdNo, outcome, borneBy: bearer },
    });
    return { bearer, positions: [{ positionId: u.positionId, qty: u.qty }] };
  }

  /** D-84: the returned unit behind a quality hold (hold detail): who pays, or what is suggested. */
  async unitOfHold(h: { id: string; source: string; sourceRef: string | null }) {
    if (h.source !== 'RETURN' || h.sourceRef === null) return null;
    const r = await this.repo.find(h.sourceRef);
    const u = r === null ? undefined : unitsOf(r).find((x) => x.dispositionRef === h.id);
    if (r === null || u === undefined) return null;
    return {
      returnId: r.id,
      returnNo: r.returnNo,
      grade: u.grade,
      open: u.allocationId !== undefined && u.borneBy == null,
      borneBy: u.borneBy ?? null,
      suggestedBorneBy: suggestedBearer({ ...r, grade: u.grade }),
    };
  }

  // ── helpers ──

  /** Who pays for this unit (null = still open), or the reason why the choice is not possible. */
  private bearer(
    u: ReturnUnit,
    action: ReturnAction,
    chosen: (typeof BEARERS)[number] | undefined,
    path: string,
  ): Bearer | null {
    const out = bearerAfter(u.grade, action, chosen);
    if (!('error' in out)) return out.bearer;
    if (out.error === 'BEARER_REQUIRED')
      throw new ValidationError([
        { path: `body.${path}`, message: 'say who pays for this unit: VENDOR, FARMX or LOGISTICS' },
      ]);
    throw conflict('A unit the customer spoiled cannot go back to the vendor', out.error, {
      unitId: u.id,
    });
  }

  /** The vendor's side of decided units, once per unit. The customer's own damage changes nothing. */
  private settle(tx: Tx, r: WmsReturnRow, units: readonly { u: ReturnUnit; bearer: Bearer }[]) {
    return this.deps.titleEvents.decideInTx(tx, {
      sourceType: r.type === 'CUSTOMER_RETURN' ? 'RETURN' : 'RTO',
      shipmentId: r.shipmentId,
      refNo: r.returnNo,
      units: units.flatMap(({ u, bearer }) =>
        u.allocationId === undefined || bearer === 'CUSTOMER'
          ? []
          : [
              {
                sourceId: u.id,
                eventKey: 'DECISION',
                allocationId: u.allocationId,
                qty: u.qty,
                borneBy: bearer,
              },
            ],
      ),
    });
  }

  /**
   * Units whose cost is in the books already leave their owner's stock: they are kept at ₹0 and can
   * only be disposed of. Returns the position they are on afterwards.
   */
  private async bookLoss(
    tx: Tx,
    caller: Caller,
    r: WmsReturnRow,
    u: ReturnUnit,
    bearer: Bearer,
    status: 'RETURNED' | 'QUARANTINED',
  ): Promise<string> {
    if (u.allocationId === undefined) return u.positionId;
    const p = await this.deps.stockRepository.position(u.positionId, tx);
    if (p === null) throw new Error('returned units have no position');
    if (!costBooked(bearer, isVendorOwned(p.ownerType))) return u.positionId;
    const moved = await this.deps.stockEngine.apply(
      tx,
      [
        {
          type: 'OWNER_FIX',
          from: status,
          to: status,
          qty: u.qty,
          source: { id: p.id },
          target: {
            warehouseId: p.warehouseId,
            variantId: p.variantId,
            batchId: p.batchId,
            binId: p.binId,
            ownerType: 'LOSS_BOOKED',
            vendorId: null,
          },
        },
      ],
      {
        commandId: uuidv7(),
        kind: 'OWNER_FIX',
        refType: 'RETURN',
        refId: r.id,
        refNo: r.returnNo,
        reason: `Return ${r.returnNo}: cost already booked (${bearer})`,
        actorUserId: caller.userId,
        requestId: caller.requestId,
        enforce: 'none',
      },
    );
    return moved.positionIds.find((x) => x !== p.id) ?? p.id;
  }

  private summary(r: WmsReturnRow) {
    const lines = linesOf(r);
    return {
      id: r.id,
      returnNo: r.returnNo,
      type: r.type,
      status: r.status,
      statusLabel: LABEL[r.status],
      orderReturnId: r.orderReturnId,
      orderReturnNo: r.orderReturnNo,
      orderId: r.orderId,
      shipmentId: r.shipmentId,
      shipmentNo: r.shipmentNo,
      warehouseId: r.warehouseId,
      biological: r.biological,
      reasonCode: r.reasonCode,
      units: lines.reduce((n, l) => n + l.qty, 0),
      receivedUnits: lines.reduce((n, l) => n + l.receivedQty, 0),
      pickupDate: r.pickupDate,
      receivedAt: r.receivedAt,
      closedAt: r.closedAt,
      version: r.version,
      createdAt: r.createdAt,
    };
  }

  private async visible(caller: Caller, id: string): Promise<WmsReturnRow> {
    const r = await this.repo.find(id);
    if (r === null || !caller.access.can('returns.view', r.warehouseId))
      throw new NotFoundError('Return');
    return r;
  }

  /** Lock + version + state + permission → step → update + audit + snapshot, one transaction. */
  private async change(
    caller: Caller,
    id: string,
    expectedVersion: number,
    permission: string,
    allowed: readonly Status[],
    step: (
      tx: Tx,
      r: WmsReturnRow,
    ) => Promise<{
      data: WmsReturnUpdate;
      action: string;
      after?: object;
      reason?: string;
    }>,
  ) {
    await this.visible(caller, id);
    await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lock(tx, id);
      if (r === null) throw new NotFoundError('Return');
      caller.access.require(permission, r.warehouseId);
      if (r.version !== expectedVersion)
        throw conflict('This return changed meanwhile; reload', 'VERSION_CONFLICT', {
          currentVersion: r.version,
        });
      if (!allowed.includes(r.status))
        throw conflict(`Not allowed while the return is ${LABEL[r.status]}`, 'INVALID_STATE', {
          status: r.status,
        });
      const out = await step(tx, r);
      const updated = await this.repo.update(tx, id, out.data);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: out.action,
        targetType: 'return',
        targetId: id,
        before: { status: r.status, version: r.version },
        after: { status: updated.status, ...out.after },
        reason: out.reason ?? null,
      });
      await this.emit(tx, updated, caller.requestId);
    });
    return this.get(caller, id);
  }

  /** Found units say nothing to order-service: the buyer was credited when they went missing. */
  private async emit(tx: Tx, r: WmsReturnRow, correlationId: string): Promise<void> {
    if (r.type === 'FOUND') return;
    await emitWarehouseEvent(
      tx,
      WAREHOUSE_EVENTS.returnUpdated,
      {
        returnId: r.id,
        returnNo: r.returnNo,
        orderReturnId: r.orderReturnId,
        type: r.type as 'CUSTOMER_RETURN' | 'RTO',
        status: r.status,
        version: r.version,
        orderId: r.orderId,
        shipmentId: r.shipmentId,
        warehouseId: r.warehouseId,
        lines: linesOf(r),
        ...(r.buyerFault === null ? {} : { buyerFault: r.buyerFault }),
        updatedAt: r.updatedAt.toISOString(),
      },
      correlationId,
    );
  }
}
