import type { RepeatListQuery } from './repeats.types.js';
import { NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import {
  VET_EVENTS,
  type OrderDeliveredV1,
  type OrderPaidV1,
  type OrderStockReleaseV1,
} from '@farmx/infra/events';

import { emitVetEvent } from '../../adapters/events.js';
import type { FarmAccess } from '../../adapters/farm-access.js';
import type { OrderClient } from '../../adapters/order-client.js';
import type { ProductClient } from '../../adapters/product-client.js';
import { CHECKOUT_NS, uuidv5, uuidv7 } from '../../adapters/uuid.js';
import type { Farmer, Staff } from '../../middleware/guards.js';
import { addDays, conflict, invalid, toDate, todayIst, ymd } from '../../middleware/http.js';
import { istToUtc } from '../availability/index.js';
import { type PackOption, roundPacks } from '../dispensing/index.js';
import type { PrescriptionsService } from '../prescriptions/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetsService } from '../vets/index.js';
import type { CycleRow, PlanRow, RepeatsRepository } from './repeats.repository.js';

const DONE: readonly string[] = ['PAID', 'DELIVERED'];
const CLOSED: readonly string[] = ['PAID', 'DELIVERED', 'SKIPPED', 'CANCELLED'];
const fx = (n: number) => n.toFixed(3);

/** The cycle order key (order-service idempotency) and its order id = checkoutRef. */
export const cycleKey = (cycleId: string) => `cycle-${cycleId}`;
export const cycleCheckoutRef = (farmerUserId: string, cycleId: string) =>
  uuidv5(`${farmerUserId}:direct:${cycleKey(cycleId)}`, CHECKOUT_NS);

/**
 * Auto-repeat (D-63 phase 6; Figma C-20a). A plan is created when a repeat Rx is issued: cycles
 * every `everyDays`, each open for payment `repeatOpenDaysBefore` days before it is due and until
 * its cut-off (unpaid → SKIPPED, no penalty). "Pay" places a direct order in order-service (the
 * cycle's order id = its checkoutRef, so the reservation counts against that cycle only, TTL =
 * cut-off, #4 / #34). Cancel remaining (or Rx cancel / supersede), never blocked (#25 / #33): the
 * plan goes CANCELLING in the caller's transaction (no new orders), then the unpaid cycle orders are
 * cancelled in order-service outside it (paid ones are left alone), then CANCELLED. A failure leaves
 * it CANCELLING for the retry job. The last cycle asks for a clinical review (only a vet renews).
 */
export class RepeatsService {
  constructor(
    private readonly deps: {
      repeatsRepository: RepeatsRepository;
      runInTransaction: RunInTransaction;
      prescriptionsService: PrescriptionsService;
      vetsService: VetsService;
      settingsService: SettingsService;
      orderClient: OrderClient;
      productClient: ProductClient;
      farmAccess: FarmAccess;
      logger: Logger;
    },
  ) {}

  private get repo() {
    return this.deps.repeatsRepository;
  }

  // ── from prescriptions (in the issue / cancel transaction) ──

  async createForRxInTx(
    tx: Tx,
    rx: { id: string; farmId: string; farmerUserId: string; vetId: string },
    config: { everyDays: number; totalCycles: number },
  ): Promise<void> {
    const startsOn = todayIst();
    const dueOf = (n: number) => addDays(startsOn, config.everyDays * (n - 1));
    const plan = await this.repo.createPlan(tx, {
      rxId: rx.id,
      farmId: rx.farmId,
      farmerUserId: rx.farmerUserId,
      vetId: rx.vetId,
      everyDays: config.everyDays,
      totalCycles: config.totalCycles,
      startsOn: toDate(startsOn),
      endsOn: toDate(dueOf(config.totalCycles)),
    });
    await this.repo.createCycles(
      tx,
      Array.from({ length: config.totalCycles }, (_, i) => {
        const id = uuidv7();
        const due = dueOf(i + 1);
        return {
          id,
          planId: plan.id,
          cycleNo: i + 1,
          dueOn: toDate(due),
          cutoffAt: istToUtc(addDays(due, 1), 0),
          checkoutRef: cycleCheckoutRef(rx.farmerUserId, id),
        };
      }),
    );
  }

  /** Rx cancelled / superseded: the plan stops at once (no new cycle order can start). */
  async cancelForRxInTx(tx: Tx, rxId: string, reason: string): Promise<void> {
    const plan = await this.repo.planByRx(rxId, tx);
    if (plan !== null) await this.beginCancelInTx(tx, plan.id, reason);
  }

  /** After the Rx transaction committed: cancel the unpaid cycle orders (the retry job is the net). */
  async finishCancelForRx(rxId: string): Promise<void> {
    const plan = await this.repo.planByRx(rxId);
    if (plan?.status === 'CANCELLING') await this.tryFinish(plan.id);
  }

  // ── farmer (C-20a) ──

  /** GET /repeats/{planId}. */
  async get(farmer: Farmer, planId: string) {
    const plan = await this.owned(farmer, planId);
    return this.view(plan);
  }

  /** GET /admin/vet/repeats: plans of the vets the caller covers. */
  async adminList(staff: Staff, q: RepeatListQuery) {
    let vetIds = await this.deps.vetsService.scopedVetIds(staff, 'vets.view');
    if (q.vetId !== undefined)
      vetIds = vetIds === undefined || vetIds.includes(q.vetId) ? [q.vetId] : [];
    if (vetIds?.length === 0) return { items: [], nextCursor: null, limit: q.limit };
    const rows = await this.repo.adminList({
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
      ...(vetIds === undefined ? {} : { vetIds }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    const [cycles, rxNos] = await Promise.all([
      this.repo.cyclesOf(page.map((p) => p.id)),
      this.deps.prescriptionsService.rxNos(page.map((p) => p.rxId)),
    ]);
    return {
      items: page.map((p) => {
        const own = cycles.filter((c) => c.planId === p.id);
        const due = own
          .filter((c) => c.status === 'SCHEDULED')
          .map((c) => ymd(c.dueOn))
          .sort();
        return {
          id: p.id,
          rxId: p.rxId,
          rxNo: rxNos.get(p.rxId) ?? null,
          farmId: p.farmId,
          farmerUserId: p.farmerUserId,
          vetId: p.vetId,
          everyDays: p.everyDays,
          totalCycles: p.totalCycles,
          cyclesDone: own.filter((c) => DONE.includes(c.status)).length,
          nextDueOn: due[0] ?? null,
          startsOn: ymd(p.startsOn),
          endsOn: ymd(p.endsOn),
          status: p.status,
          statusReason: p.statusReason,
          version: p.version,
          createdAt: p.createdAt.toISOString(),
        };
      }),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /** POST /repeats/{planId}/cycles/{n}/skip (SCHEDULED only; no penalty). */
  async skip(farmer: Farmer, planId: string, cycleNo: number) {
    await this.owned(farmer, planId, 'write');
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockPlan(tx, planId);
      const c = await this.repo.lockCycle(tx, planId, cycleNo);
      if (c === null) throw new NotFoundError('Cycle');
      if ((await this.repo.moveCycle(tx, c.id, 'SCHEDULED', 'SKIPPED')) === null)
        throw conflict('NOT_SKIPPABLE', `A ${c.status} cycle cannot be skipped`);
      await this.afterCycleClosed(tx, planId);
    });
    return this.get(farmer, planId);
  }

  /** PATCH /repeats/{planId}/cycles/{n}/address {addressId}: delivery address of one cycle. */
  async setAddress(farmer: Farmer, planId: string, cycleNo: number, addressId: string) {
    await this.owned(farmer, planId, 'write');
    await this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.lockCycle(tx, planId, cycleNo);
      if (c === null) throw new NotFoundError('Cycle');
      if ((await this.repo.setCycleAddress(tx, c.id, addressId)).count === 0)
        throw conflict('NOT_EDITABLE', `A ${c.status} cycle cannot change address`);
    });
    return this.get(farmer, planId);
  }

  /**
   * POST /repeats/{planId}/cycles/{n}/pay: places the cycle order (direct, idempotent per cycle)
   * and returns its payment intent. Open from `repeatOpenDaysBefore` days before the due date.
   */
  async pay(farmer: Farmer, planId: string, cycleNo: number, addressId: string | undefined) {
    const plan = await this.owned(farmer, planId, 'write');
    if (plan.status !== 'ACTIVE' && plan.status !== 'REVIEW_REQUIRED')
      throw conflict('PLAN_NOT_ACTIVE', `A ${plan.status} plan takes no payments`);
    const cycles = await this.repo.cyclesOf([planId]);
    const c = cycles.find((x) => x.cycleNo === cycleNo);
    if (c === undefined) throw new NotFoundError('Cycle');
    const s = await this.deps.settingsService.snapshot();
    if (c.status === 'SCHEDULED' && ymd(c.dueOn) > addDays(todayIst(), s.repeatOpenDaysBefore))
      throw conflict(
        'CYCLE_NOT_OPEN',
        `Cycle ${String(cycleNo)} opens on ${addDays(ymd(c.dueOn), -s.repeatOpenDaysBefore)}`,
      );
    if (c.status !== 'SCHEDULED' && c.status !== 'ORDER_CREATED')
      throw conflict('CYCLE_CLOSED', `A ${c.status} cycle cannot be paid`);
    if (c.cutoffAt.getTime() <= Date.now())
      throw conflict('CYCLE_CLOSED', 'The cut-off has passed');
    const address = addressId ?? c.addressId ?? plan.addressId;
    if (address === null)
      throw invalid('body.addressId', 'choose the delivery address of this cycle');
    const items = await this.deps.prescriptionsService.itemsOfRx([plan.rxId]);
    const lines = await Promise.all(items.map((i) => this.cycleLine(i)));
    // D-80: price first (delivery fee to this address), then place at exactly that total.
    const quote = await this.deps.orderClient.quoteDirect({
      userId: plan.farmerUserId,
      farmId: plan.farmId,
      addressId: address,
      lines: lines.map((l) => ({ variantId: l.variantId, qty: l.qty })),
    });
    const result = await this.deps.orderClient.placeDirect({
      userId: plan.farmerUserId,
      farmId: plan.farmId,
      addressId: address,
      key: cycleKey(c.id),
      lines,
      expectedTotal: quote.invoice.finalPayable,
    });
    // The plan may have been stopped (or the cycle skipped) while the order was placed: the plan row
    // is locked first, then the cycle; a cycle that moved on means the fresh order is cancelled again.
    const kept = await this.deps.runInTransaction(async (tx) => {
      const p = await this.repo.lockPlan(tx, planId);
      const cur = await this.repo.lockCycle(tx, planId, cycleNo);
      if (cur === null) return false;
      if (cur.status === 'ORDER_CREATED' || cur.status === 'PAID') return true;
      if (cur.status !== 'SCHEDULED' || (p?.status !== 'ACTIVE' && p?.status !== 'REVIEW_REQUIRED'))
        return false;
      await this.repo.moveCycle(tx, cur.id, 'SCHEDULED', 'ORDER_CREATED', {
        orderId: result.order.id,
        orderNo: result.order.orderNo,
        amount: result.order.grandTotal,
        addressId: address,
      });
      if (cur.cycleNo === plan.totalCycles)
        await this.repo.movePlan(tx, planId, 'ACTIVE', 'REVIEW_REQUIRED', 'Last cycle ordered');
      return true;
    });
    if (!kept) {
      await this.deps.orderClient
        .cancelUnpaid(result.order.id, plan.farmerUserId, 'REPEAT_CANCELLED')
        .catch((err: unknown) => {
          this.deps.logger.error(
            { err, orderId: result.order.id },
            'orphan cycle order not cancelled (it fails at its payment window)',
          );
        });
      throw conflict('CYCLE_CLOSED', 'The plan or cycle was stopped while the order was placed');
    }
    return { cycleNo, order: result.order, payment: result.payment, replayed: result.replayed };
  }

  /** POST /repeats/{planId}/clinical-review: the prefill of "Book Clinical Review Consult". */
  async clinicalReview(farmer: Farmer, planId: string) {
    const plan = await this.owned(farmer, planId);
    return {
      prefill: {
        farmId: plan.farmId,
        vetId: plan.vetId,
        context: { rxId: plan.rxId, repeatPlanId: plan.id },
        observation: 'Clinical review of the auto-repeat plan',
      },
    };
  }

  /** POST /repeats/{planId}/cancel-remaining: stops the plan (paid cycles keep their orders). */
  async cancelRemaining(farmer: Farmer, planId: string) {
    await this.owned(farmer, planId, 'write');
    await this.deps.runInTransaction((tx) =>
      this.beginCancelInTx(tx, planId, 'Cancelled by the farmer'),
    );
    await this.tryFinish(planId);
    return this.get(farmer, planId);
  }

  /** Job (5 min): plans left CANCELLING (order-service was down) are finished. */
  async finishCancelling(): Promise<{ finished: number }> {
    let finished = 0;
    for (const p of await this.repo.cancellingPlans())
      if (await this.tryFinish(p.id)) finished += 1;
    return { finished };
  }

  // ── for other features (through index.ts) ──

  /** The repeat cycle a checkout belongs to (reservation: per-cycle cap, TTL = cut-off). */
  async cycleForCheckout(checkoutRef: string): Promise<{ cycleNo: number; cutoffAt: Date } | null> {
    const c = await this.repo.cycleByCheckoutRef(checkoutRef);
    return c === null ? null : { cycleNo: c.cycleNo, cutoffAt: c.cutoffAt };
  }

  /** A context.repeatPlanId must be a plan of the guarded farm (#54); else 404. */
  async requireOfFarm(planId: string, farmId: string): Promise<void> {
    const p = await this.repo.planById(planId);
    if (p?.farmId !== farmId) throw new NotFoundError('Repeat plan');
  }

  /** Rx list card: {sent, total} per repeat Rx. */
  async progressFor(
    rxIds: readonly string[],
  ): Promise<Map<string, { planId: string; sent: number; total: number }>> {
    if (rxIds.length === 0) return new Map();
    const plans = await this.repo.plansByRx(rxIds);
    const cycles = await this.repo.cyclesOf(plans.map((p) => p.id));
    return new Map(
      plans.map((p) => [
        p.rxId,
        {
          planId: p.id,
          sent: cycles.filter((c) => c.planId === p.id && DONE.includes(c.status)).length,
          total: p.totalCycles,
        },
      ]),
    );
  }

  /** Nudges: cycles open for payment. */
  async openCyclesForFarm(farmId: string) {
    const s = await this.deps.settingsService.snapshot();
    return this.repo.openCyclesOfFarm(farmId, toDate(addDays(todayIst(), s.repeatOpenDaysBefore)));
  }

  // ── order events (inside the inbox transaction) ──

  async onPaid(tx: Tx, d: OrderPaidV1): Promise<void> {
    const c = await this.repo.cycleByOrder(d.orderId, tx);
    if (c?.status === 'ORDER_CREATED') await this.repo.moveCycle(tx, c.id, 'ORDER_CREATED', 'PAID');
  }

  async onDelivered(tx: Tx, d: OrderDeliveredV1): Promise<void> {
    const c = await this.repo.cycleByOrder(d.orderId, tx);
    if (c?.status === 'PAID') await this.repo.moveCycle(tx, c.id, 'PAID', 'DELIVERED');
  }

  /** The cycle order died unpaid (payment window over / cancelled): the cycle is skipped. */
  async onOrderDead(tx: Tx, d: OrderStockReleaseV1): Promise<void> {
    const c = await this.repo.cycleByOrder(d.orderId, tx);
    if (c?.status !== 'ORDER_CREATED') return;
    const plan = await this.repo.lockPlan(tx, c.planId);
    if (plan?.status === 'CANCELLING') {
      await this.repo.moveCycle(tx, c.id, 'ORDER_CREATED', 'CANCELLED');
      await this.closeIfDone(tx, c.planId);
    } else {
      await this.repo.moveCycle(tx, c.id, 'ORDER_CREATED', 'SKIPPED');
      await this.afterCycleClosed(tx, c.planId);
    }
  }

  // ── jobs ──

  /** Hourly: open cycles (prompt once), skip unpaid cycles past their cut-off, close finished plans. */
  async tick(now = new Date()): Promise<{ prompted: number; skipped: number }> {
    const s = await this.deps.settingsService.snapshot();
    let prompted = 0;
    let skipped = 0;
    for (const c of await this.repo.toPrompt(
      toDate(addDays(todayIst(now), s.repeatOpenDaysBefore)),
    )) {
      const plan = await this.repo.planById(c.planId);
      if (plan?.status !== 'ACTIVE') continue;
      const sent = await this.deps.runInTransaction(async (tx) => {
        if ((await this.repo.markPrompted(tx, c.id)).count === 0) return false;
        await emitVetEvent(
          tx,
          VET_EVENTS.repeatCycleDue,
          {
            planId: plan.id,
            cycleId: c.id,
            cycleNo: c.cycleNo,
            rxId: plan.rxId,
            farmerUserId: plan.farmerUserId,
            dueOn: ymd(c.dueOn),
            cutoffAt: c.cutoffAt.toISOString(),
          },
          `repeat:${plan.id}`,
        );
        return true;
      });
      if (sent) prompted += 1;
    }
    for (const c of await this.repo.scheduledPastCutoff(now)) {
      const done = await this.deps.runInTransaction(async (tx) => {
        await this.repo.lockPlan(tx, c.planId);
        const moved = await this.repo.moveCycle(tx, c.id, 'SCHEDULED', 'SKIPPED');
        if (moved !== null) await this.afterCycleClosed(tx, c.planId);
        return moved !== null;
      });
      if (done) skipped += 1;
    }
    return { prompted, skipped };
  }

  // ── shared ──

  private async owned(
    farmer: Farmer,
    planId: string,
    mode: 'read' | 'write' = 'read',
  ): Promise<PlanRow> {
    const plan = await this.repo.planById(planId);
    if (plan === null) throw new NotFoundError('Repeat plan');
    try {
      await this.deps.farmAccess.require(farmer.userId, plan.farmId, mode);
    } catch (err) {
      if (err instanceof NotFoundError) throw new NotFoundError('Repeat plan');
      throw err;
    }
    return plan;
  }

  /**
   * One cycle line: the per-cycle quantity rounded to the fewest packs of the prescribed product
   * (any active pack size of the same product; cap = per-cycle qty + one smallest pack).
   */
  private async cycleLine(i: {
    id: string;
    rxId: string;
    variantId: string;
    packSize: { toNumber(): number };
    prescribedQty: { toNumber(): number };
    productName: string;
  }) {
    const eq = await this.deps.productClient.equivalents(i.variantId).catch(() => []);
    const opts: PackOption[] = eq
      .filter((e) => e.isActive && e.sameProduct)
      .map((e) => ({ variantId: e.variantId, packSize: Number(e.packSize) }));
    if (opts.length === 0) opts.push({ variantId: i.variantId, packSize: i.packSize.toNumber() });
    const need = i.prescribedQty.toNumber();
    const pick = roundPacks(need, opts, need + Math.min(...opts.map((o) => o.packSize)));
    const line = pick?.lines[0];
    if (line === undefined)
      throw conflict('NO_PACK_FITS', `No pack of ${i.productName} fits this cycle; ask your vet`);
    return { variantId: line.variantId, qty: line.packs, rxId: i.rxId, rxItemId: i.id };
  }

  /** Step 1 (in the caller's tx): plan → CANCELLING, unordered cycles → CANCELLED; done if none is ordered. */
  private async beginCancelInTx(tx: Tx, planId: string, reason: string): Promise<void> {
    const plan = await this.repo.lockPlan(tx, planId);
    if (plan === null || plan.status === 'CANCELLED' || plan.status === 'ENDED') return;
    if (plan.status !== 'CANCELLING')
      await this.repo.movePlan(tx, planId, plan.status, 'CANCELLING', reason);
    for (const c of await this.repo.cyclesOf([planId], tx))
      if (c.status === 'SCHEDULED') await this.repo.moveCycle(tx, c.id, 'SCHEDULED', 'CANCELLED');
    await this.closeIfDone(tx, planId);
  }

  /** Step 3: no open cycle left → CANCELLED. */
  private async closeIfDone(tx: Tx, planId: string): Promise<boolean> {
    const open = (await this.repo.cyclesOf([planId], tx)).some(
      (c) => c.status === 'SCHEDULED' || c.status === 'ORDER_CREATED',
    );
    return open
      ? false
      : (await this.repo.movePlan(
          tx,
          planId,
          'CANCELLING',
          'CANCELLED',
          'Remaining deliveries cancelled',
        )) !== null;
  }

  /** Step 2 (outside any transaction): stop the unpaid cycle orders; a paid one is left alone. */
  private async tryFinish(planId: string): Promise<boolean> {
    try {
      const plan = await this.repo.planById(planId);
      if (plan?.status !== 'CANCELLING') return plan?.status === 'CANCELLED';
      for (const c of await this.repo.cyclesOf([planId])) {
        if (c.status !== 'ORDER_CREATED' || c.orderId === null) continue;
        const result = await this.deps.orderClient.cancelUnpaid(
          c.orderId,
          plan.farmerUserId,
          'REPEAT_CANCELLED',
        );
        await this.deps.runInTransaction(async (tx) => {
          await this.repo.lockPlan(tx, planId);
          await this.repo.moveCycle(
            tx,
            c.id,
            'ORDER_CREATED',
            result === 'PAID' ? 'PAID' : 'CANCELLED',
          );
        });
      }
      return await this.deps.runInTransaction(async (tx) => {
        await this.repo.lockPlan(tx, planId);
        return this.closeIfDone(tx, planId);
      });
    } catch (err) {
      this.deps.logger.error(
        { err, planId },
        'repeat plan cancel not finished; the retry job continues',
      );
      return false;
    }
  }

  /** Every cycle closed → an ACTIVE plan asks for review; a REVIEW_REQUIRED one stays until a vet renews. */
  private async afterCycleClosed(tx: Tx, planId: string): Promise<void> {
    const cycles = await this.repo.cyclesOf([planId], tx);
    if (cycles.every((c) => CLOSED.includes(c.status)))
      await this.repo.movePlan(tx, planId, 'ACTIVE', 'REVIEW_REQUIRED', 'All cycles done');
  }

  private async view(plan: PlanRow) {
    const [cycles, items, flocks, vets, s, rx] = await Promise.all([
      this.repo.cyclesOf([plan.id]),
      this.deps.prescriptionsService.itemsOfRx([plan.rxId]),
      this.deps.prescriptionsService.flocksOfRx([plan.rxId]),
      this.deps.vetsService.briefs([plan.vetId]),
      this.deps.settingsService.snapshot(),
      this.deps.prescriptionsService.rxById(plan.rxId),
    ]);
    const first = items[0];
    return {
      planId: plan.id,
      rxId: plan.rxId,
      rxNo: rx?.rxNo ?? null,
      status: plan.status,
      progress: {
        done: cycles.filter((c) => DONE.includes(c.status)).length,
        total: plan.totalCycles,
      },
      ends: { afterCycles: plan.totalCycles, onDate: ymd(plan.endsOn) },
      setBy: { vetId: plan.vetId, name: vets.get(plan.vetId)?.name ?? null },
      item:
        first === undefined
          ? null
          : {
              shedTag: flocks.map((f) => f.shedName).join(', '),
              product: first.productName,
              cadenceText: `Every ${String(plan.everyDays)} days`,
              qtyText: `${fx(Number(first.prescribedQty))} ${first.packUnit.toLowerCase()} per cycle`,
              birds: flocks.reduce((n, f) => n + f.affectedCount, 0),
            },
      cycles: cycles.map((c: CycleRow) => ({
        cycleNo: c.cycleNo,
        dueOn: ymd(c.dueOn),
        status: c.status,
        orderId: c.orderId,
        orderNo: c.orderNo,
        amount: c.amount?.toFixed(2) ?? null,
        /** Future (order-service delivery facts). */
        deliveryNote: null,
        orderCreatedOn: c.status === 'SCHEDULED' ? null : c.updatedAt.toISOString().slice(0, 10),
        promptChannel: c.promptedAt === null ? null : 'PUSH',
        opensOn: addDays(ymd(c.dueOn), -s.repeatOpenDaysBefore),
        cutoffAt: c.cutoffAt.toISOString(),
        addressId: c.addressId ?? plan.addressId,
      })),
      finalCycleNote: 'The last cycle needs a clinical review: only your vet can renew the plan.',
      howItWorks: s.repeatHowItWorks,
    };
  }
}
