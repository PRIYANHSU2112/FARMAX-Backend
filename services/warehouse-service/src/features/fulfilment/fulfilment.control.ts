import { AppError, ConflictError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { afterCommit } from '../../adapters/after-commit.js';
import { emitWarehouseEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { NeedsActionRow, OpsRow } from './fulfilment.control.repository.js';
import { addDays, istDay, istStart } from './fulfilment.rules.js';

export const OPS_TABS = ['all', 'priority', 'high_value', 'delayed'] as const;
export type OpsTab = (typeof OPS_TABS)[number];

const SWEEP_AGE_MS = 5 * 60_000;
const CLEARED = ['APPROVED', 'NOT_REQUIRED'];
/** Stock FEFO never allocates (05.06 stock policy): only AVAILABLE lots are reserved. */
const BLOCKED_STATES = ['RECEIVED', 'QC_HOLD', 'QUARANTINED', 'DAMAGED', 'EXPIRED'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const unprocessable = (reason: string, message: string) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason } });

const reasonOf = (r: NeedsActionRow): { code: string; label: string } => {
  if (r.holdActive) return { code: 'ON_HOLD', label: 'Order on hold' };
  if (!CLEARED.includes(r.complianceStatus))
    return { code: 'COMPLIANCE', label: 'Compliance check pending' };
  if (r.shortage) return { code: 'SHORTAGE', label: 'Stock short: resolve the shortage' };
  if (r.invoiceError !== null) return { code: 'INVOICE', label: 'Invoice refused' };
  return r.status === 'RELEASED'
    ? { code: 'ALLOCATE', label: 'Waiting for FEFO allocation' }
    : { code: 'ASSIGN', label: 'Assign a picker' };
};

/** Keyset cursor of the operations list: [slaDueAt ISO | null, shipment id]. */
const opsCursor = (cursor: string | undefined): [string | null, string] | null => {
  const v = decodeCursor(cursor);
  if (v === null) return null;
  const [at, id] = v;
  if (
    (at === null || (typeof at === 'string' && !Number.isNaN(Date.parse(at)))) &&
    typeof id === 'string' &&
    UUID.test(id)
  )
    return [at, id];
  throw new AppError(ErrorCode.VALIDATION_ERROR, 'Invalid cursor', 422, {
    details: {
      issues: [{ path: 'querystring.cursor', message: 'is not a cursor from this list' }],
    },
  });
};

/**
 * D-75 fulfilment control (05): auto FEFO after release, the control overview (05.01), the
 * allocation decision (05.06), the pick plan + "Confirm & assign" (05.07) and the operations list
 * (05.20). Reads are index-driven; the only write is assign (one tx, shipment lock).
 */
export class FulfilmentControl {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentControlRepository'
      | 'fulfilmentRepository'
      | 'fulfilmentSettings'
      | 'fulfilmentFefo'
      | 'fulfilmentFloor'
      | 'fulfilmentOrders'
      | 'warehousesService'
      | 'jobsRuntime'
      | 'runInTransaction'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.fulfilmentControlRepository;
  }

  // ── auto FEFO after release ──

  /** Queue the post-release job after commit (jobId per shipment version: one per release). */
  queueReleased(tx: Tx, shipmentId: string, version: number): void {
    afterCommit(tx, () => {
      this.deps.jobsRuntime
        .enqueueFulfilment(
          'shipment-released',
          { shipmentId },
          `released-${shipmentId}-${String(version)}`,
        )
        .catch((err: unknown) => {
          this.deps.logger.warn(
            { err, shipmentId },
            'post-release job not queued (sweep recovers)',
          );
        });
    });
  }

  /**
   * The `shipment-released` job: auto FEFO when the setting is on and nothing blocks it (hold,
   * compliance, pending reallocation, open SHORTAGE). A short line raises the SHORTAGE exception
   * and the shipment stays RELEASED; a state change meanwhile (manual allocate, hold) is a no-op.
   */
  async onReleased(shipmentId: string): Promise<'ALLOCATED' | 'PARTIAL' | 'SKIPPED'> {
    const fr = this.deps.fulfilmentRepository;
    const s = await fr.shipment(shipmentId);
    if (s?.status !== 'RELEASED' || s.holdActive) return 'SKIPPED';
    if (!(await this.deps.fulfilmentSettings.get('fulfilment.autoAllocate', s.warehouseId)))
      return 'SKIPPED';
    const order = await fr.order(s.orderId);
    if (order === null || !CLEARED.includes(order.complianceStatus)) return 'SKIPPED';
    if (s.lines.some((l) => l.reallocationId !== null)) return 'SKIPPED';
    if ((await this.repo.openShortages(s.orderId)).has(s.id)) return 'SKIPPED';
    try {
      const r = await this.deps.fulfilmentFefo.reserve(null, s.id, {});
      return r.complete ? 'ALLOCATED' : 'PARTIAL';
    } catch (err) {
      if (err instanceof ConflictError) return 'SKIPPED';
      throw err;
    }
  }

  /** Sweep (a): RELEASED for over 5 min with nothing allocated → queue the job again. */
  async recover(): Promise<number> {
    const rows = await this.repo.stuckReleased(new Date(Date.now() - SWEEP_AGE_MS), 200);
    let queued = 0;
    for (const r of rows) {
      if (!(await this.deps.fulfilmentSettings.get('fulfilment.autoAllocate', r.warehouseId)))
        continue;
      queued += 1;
      this.deps.jobsRuntime
        .enqueueFulfilment(
          'shipment-released',
          { shipmentId: r.id },
          `released-${r.id}-${String(r.version)}`,
        )
        .catch((err: unknown) => {
          this.deps.logger.warn({ err, shipmentId: r.id }, 'post-release job not queued');
        });
    }
    return queued;
  }

  // ── 05.01 ──

  async summary(caller: Caller, q: { warehouseId?: string; from?: string; to?: string }) {
    const scope = caller.access.scope('fulfilment.view');
    if (q.warehouseId !== undefined) caller.access.require('fulfilment.view', q.warehouseId);
    const today = istDay(new Date());
    const from = q.from ?? today;
    const to = q.to ?? today;
    const [daily, live, needs, latestId, settings] = await Promise.all([
      this.repo.dailyTotals(scope, q.warehouseId, from, to),
      this.repo.liveCounts(scope, q.warehouseId, istStart(addDays(today, 1))),
      this.repo.needsAction(scope, q.warehouseId, 10),
      this.repo.latestAllocated(scope, q.warehouseId),
      this.deps.fulfilmentSettings.all(q.warehouseId ?? 'GLOBAL'),
    ]);
    return {
      range: { from, to },
      kpis: {
        prepaidOrders: daily.received,
        autoAllocated: daily.autoAllocated,
        readyToPick: live.readyToPick,
        dispatchDueToday: live.dueToday,
      },
      rules: {
        autoAllocate: settings['fulfilment.autoAllocate'],
        invoiceAt: settings['fulfilment.invoiceAt'],
        paymentType: 'PREPAID_ONLY',
        steps: [
          {
            step: 1,
            key: 'NEAREST_NODE',
            title: 'Nearest C&F node serving the PIN',
            status: 'ACTIVE',
          },
          { step: 2, key: 'MOTHER_WAREHOUSE', title: 'Mother warehouse', status: 'ACTIVE' },
          // Future: vendor fulfilment fallback.
          { step: 3, key: 'VENDOR', title: 'Vendor fulfilment', status: 'NOT_AVAILABLE' },
        ],
      },
      latestPlan:
        latestId === null ? null : await this.pickPlan(caller, latestId, { picker: false }),
      needsAction: needs.map((r) => ({
        shipmentId: r.shipmentId,
        shipmentNo: r.shipmentNo,
        orderId: r.orderId,
        orderNo: r.orderNo,
        customerName: r.customerName,
        status: r.status,
        slaDueAt: r.slaDueAt,
        reason: reasonOf(r),
      })),
    };
  }

  // ── 05.06 ──

  /** Why this node: the shipments' nodes, the fallback steps (vendor = Future) and the stock policy. */
  async allocationView(caller: Caller, orderId: string) {
    const { order, shipments } = await this.deps.fulfilmentOrders.visible(caller, orderId);
    const live = shipments.filter((s) => s.status !== 'CANCELLED');
    const whs = new Map(
      (
        await this.deps.warehousesService.findMany([...new Set(live.map((s) => s.warehouseId))])
      ).map((w) => [w.id, w]),
    );
    const types = new Set(live.map((s) => whs.get(s.warehouseId)?.type));
    const verified = order.paymentStatus === 'PAID' && order.paidAt !== null;
    return {
      orderId: order.orderId,
      orderNo: order.orderNo,
      customerName: order.customerName,
      pinCode: order.pinCode,
      payment: {
        type: 'PREPAID',
        verified,
        label: verified ? 'Prepaid · Payment verified' : 'Prepaid · Awaiting payment',
      },
      deliveryType: live[0]?.deliveryType ?? null,
      dueAt:
        live
          .map((s) => s.slaDueAt)
          .filter((d): d is Date => d !== null)
          .sort((a, b) => a.getTime() - b.getTime())[0] ?? null,
      routingRuleId: order.routingRuleId,
      nodes: live.map((s) => {
        const w = whs.get(s.warehouseId);
        const units = s.lines.reduce((n, l) => n + l.qty - l.cancelledQty, 0);
        const allocated = s.lines.reduce((n, l) => n + l.allocatedQty, 0);
        return {
          shipmentId: s.id,
          shipmentNo: s.shipmentNo,
          warehouse: {
            id: s.warehouseId,
            code: w?.code ?? null,
            name: w?.name ?? null,
            type: w?.type ?? null,
          },
          status: s.status,
          units,
          allocated,
          state: allocated >= units ? 'ALLOCATED' : allocated > 0 ? 'PARTIAL' : 'PENDING',
          reason:
            w?.type === 'MOTHER'
              ? 'Mother warehouse: no C&F node could fill the order'
              : `Nearest C&F node serving PIN ${order.pinCode ?? '—'} with stock`,
        };
      }),
      steps: [
        {
          step: 1,
          key: 'PREFERRED_NODE',
          title: 'Nearest C&F node serving the PIN',
          status: types.has('DEPOT') ? 'SELECTED' : 'SKIPPED',
        },
        {
          step: 2,
          key: 'MOTHER_WAREHOUSE',
          title: 'Mother warehouse',
          status: types.has('MOTHER') ? 'SELECTED' : 'STANDBY',
        },
        { step: 3, key: 'VENDOR', title: 'Vendor fulfilment', status: 'NOT_AVAILABLE' },
      ],
      stockPolicy: {
        fefo: true,
        blockedStates: BLOCKED_STATES,
        note: 'Only AVAILABLE stock is reserved, first-expiry-first-out; received, QC-hold, quarantined, damaged and expired stock is never allocated.',
      },
    };
  }

  // ── 05.07 ──

  /**
   * The auto pick plan of a shipment: header, suggested picker (least open tasks among active
   * PICKING members) and one row per allocated lot with bin, pallet, batch, expiry, quality, image.
   */
  async pickPlan(caller: Caller, shipmentId: string, o: { picker: boolean } = { picker: true }) {
    // The pick list already carries pack label, image, pallet and batch quality.
    const { header: head, allocations } = await this.deps.fulfilmentFefo.withAllocations(
      caller,
      shipmentId,
    );
    const lots = allocations.filter((a) => a.status === 'ALLOCATED' || a.status === 'PICKED');
    const wid = head.fulfilFrom?.id;
    const operators =
      o.picker && wid !== undefined
        ? await this.deps.fulfilmentFloor.operators(caller, wid, { workArea: 'PICKING' })
        : [];
    const pick = operators[0];
    return {
      shipmentId: head.id,
      shipmentNo: head.shipmentNo,
      status: head.status,
      priority: head.priority,
      deadlineAt: head.slaDueAt,
      holdActive: head.holdActive,
      deliveryType: head.deliveryType,
      order: head.order,
      warehouse: head.fulfilFrom,
      suggestedPicker:
        pick === undefined
          ? null
          : { userId: pick.userId, name: pick.name, openTasks: pick.openTasks },
      packs: lots.reduce((n, a) => n + a.qty, 0),
      lines: lots.map((a) => ({
        allocationId: a.allocationId,
        lineNo: a.lineNo,
        variantId: a.variantId,
        sku: a.sku,
        name: a.name,
        packLabel: a.packLabel,
        imageUrl: a.imageUrl,
        qty: a.qty,
        picked: a.picked,
        bin: a.bin,
        pallet: a.pallet,
        batchId: a.batchId,
        batchNo: a.batchNo,
        expiryDate: a.expiryDate,
        daysLeft: a.daysLeft,
        expiryColour: a.expiryColour,
        quality: a.quality,
        isFefo: a.isFefo,
      })),
      actions: { assign: head.status === 'ALLOCATED' && !head.holdActive },
    };
  }

  /**
   * 05.07 "Confirm & assign": the warehouse accepts the auto plan and hands it to a picker (the
   * suggested one by default). Reuses the W3.06 assign (task + ASSIGNED, shipment lock: one task
   * under ×10), stamps the warehouse confirmation and pushes the task to the picker's phone.
   */
  async confirmAssign(
    caller: Caller,
    shipmentId: string,
    input: {
      assigneeUserId?: string;
      priority?: 'STANDARD' | 'PRIORITY';
      deadlineAt?: string;
      note?: string | null;
    },
  ) {
    const s0 = await this.deps.fulfilmentRepository.shipment(shipmentId);
    if (s0 === null) throw new NotFoundError('Shipment');
    caller.access.require('fulfilment.manage', s0.warehouseId);
    const operators = await this.deps.fulfilmentFloor.operators(caller, s0.warehouseId, {
      workArea: 'PICKING',
    });
    const assignee = input.assigneeUserId ?? operators[0]?.userId;
    if (assignee === undefined)
      throw unprocessable('NO_PICKER', 'No active picker on this warehouse team');
    if (!operators.some((op) => op.userId === assignee))
      throw unprocessable(
        'NOT_A_MEMBER',
        'The picker is not an active member of this warehouse team',
      );
    const task = await this.deps.runInTransaction(async (tx) => {
      const t = await this.deps.fulfilmentFloor.assign(
        caller,
        shipmentId,
        {
          assigneeUserId: assignee,
          priority: input.priority,
          deadlineAt: input.deadlineAt,
          note: input.note ?? null,
        },
        null,
        tx,
      );
      await this.deps.fulfilmentRepository.updateShipment(tx, shipmentId, {
        warehouseConfirmedAt: new Date(),
        warehouseConfirmedBy: caller.userId,
      });
      await emitWarehouseEvent(
        tx,
        'warehouse.user_notice.v1',
        {
          userId: assignee,
          warehouseId: s0.warehouseId,
          kind: 'TASK_ASSIGNED',
          refNo: t.taskNo,
          title: `Pick ${s0.shipmentNo} assigned to you`,
          body: `${String(s0.lines.reduce((n, l) => n + l.qty - l.cancelledQty, 0))} units${t.deadlineAt === null ? '' : ` · due ${t.deadlineAt.toISOString()}`}`,
          deepLink: `/fulfilment/tasks/${t.id}`,
        },
        caller.requestId,
      );
      return t;
    });
    return {
      task: {
        id: task.id,
        taskNo: task.taskNo,
        assigneeUserId: task.assigneeUserId,
        priority: task.priority,
        deadlineAt: task.deadlineAt,
      },
      plan: await this.pickPlan(caller, shipmentId, { picker: false }),
    };
  }

  // ── 05.20 ──

  /** Priority orders table: tabs all / priority / high value / delayed, keyset (slaDueAt, id). */
  async opsOrders(caller: Caller, q: { warehouseId?: string; tab: OpsTab } & Paging) {
    const scope = caller.access.scope('fulfilment.view');
    if (q.warehouseId !== undefined) caller.access.require('fulfilment.view', q.warehouseId);
    const after = opsCursor(q.cursor);
    const hvPaise = await this.deps.fulfilmentSettings.get(
      'fulfilment.highValuePaise',
      q.warehouseId ?? 'GLOBAL',
    );
    const highValue = (hvPaise / 100).toFixed(2);
    const [rows, counts] = await Promise.all([
      this.repo.opsOrders(scope, q.warehouseId, q.tab, highValue, after, q.limit),
      after === null ? this.repo.opsCounts(scope, q.warehouseId, highValue) : Promise.resolve(null),
    ]);
    const now = Date.now();
    const page = toPageResult(rows, { limit: q.limit }, (r: OpsRow) => [
      r.slaDueAt === null ? null : r.slaDueAt.toISOString(),
      r.shipmentId,
    ]);
    return {
      page: {
        ...page,
        items: page.items.map((r) => ({
          ...r,
          highValue: Number(r.value) >= hvPaise / 100,
          delayed: r.atRisk || (r.slaDueAt !== null && r.slaDueAt.getTime() < now),
        })),
      },
      counts,
      highValuePaise: hvPaise,
    };
  }
}
