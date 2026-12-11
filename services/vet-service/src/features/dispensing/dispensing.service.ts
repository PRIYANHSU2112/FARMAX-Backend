import type { StatsRange } from '@farmx/common/stats';
import { type ApprovalSla, approvalSlaOf } from '@farmx/common/metrics';
import { AppError, NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import type { OrderConfirmedV1, OrderStockReleaseV1 } from '@farmx/infra/events';

import type { FarmClient } from '../../adapters/farm-client.js';
import type { InventoryClient } from '../../adapters/inventory-client.js';
import type { OrderClient } from '../../adapters/order-client.js';
import type { ClinicalFacts, ProductClient } from '../../adapters/product-client.js';
import type { Farmer, Staff } from '../../middleware/guards.js';
import { conflict, invalid, todayIst, ymd } from '../../middleware/http.js';
import type { PrescriptionsService } from '../prescriptions/index.js';
import { type RealtimeService, rooms } from '../realtime/index.js';
import type { RepeatsService } from '../repeats/index.js';
import type { VetsService } from '../vets/index.js';
import type { DispenseRow, DispensingRepository } from './dispensing.repository.js';
import { type PackOption, roundPacks, withinCap } from './dispensing.rules.js';
import type { ReserveInput } from './dispensing.types.js';

const TERMINAL_RX = new Set(['CANCELLED', 'SUPERSEDED', 'EXPIRED']);
const SWEEP_GRACE_MS = 30 * 60_000;
const MAX_REFUND_ATTEMPTS = 10;
const DEAD_ORDER = new Set(['CANCELLED', 'FAILED', 'REJECTED']);
const fx = (n: number) => n.toFixed(3);

/**
 * The Rx purchase saga (D-63 phase 6): reserve at checkout (cap = prescribed + one smallest pack,
 * per cycle for auto-repeat, under FOR UPDATE on the Rx lines; idempotent per checkoutRef + line),
 * commit on order.confirmed (late commit after a release re-checks the cap; a commit on a
 * cancelled / superseded / expired Rx → admin queue), release on cancel / fail before
 * confirmation, reverse after it (once per return, clamped, #37 / #49), sweep stale reservations
 * (only when the order is absent, or dead after a grace, #30). Plus add-to-cart (pack rounding,
 * substitution) and the admin queues.
 */
export class DispensingService {
  constructor(
    private readonly deps: {
      config: { SLA_HOLIDAYS?: string };
      dispensingRepository: DispensingRepository;
      runInTransaction: RunInTransaction;
      prescriptionsService: PrescriptionsService;
      repeatsService: RepeatsService;
      vetsService: VetsService;
      productClient: ProductClient;
      inventoryClient: InventoryClient;
      orderClient: OrderClient;
      farmClient: FarmClient;
      realtimeService: RealtimeService;
      logger: Logger;
    },
  ) {}

  private get repo() {
    return this.deps.dispensingRepository;
  }

  // ── internal API (order-service checkout) ──

  /** POST /internal/vet/rx/reservations: idempotent per (checkoutRef, Rx line). */
  async reserve(input: ReserveInput) {
    const existing = await this.repo.byCheckoutRef(input.checkoutRef);
    if (existing.length > 0)
      return { checkoutRef: input.checkoutRef, reserved: existing.length, replayed: true };
    const cycle = await this.deps.repeatsService.cycleForCheckout(input.checkoutRef);
    const packs = await this.packFacts(input.lines.map((l) => l.variantId));
    const smallest = new Map<string, number>();
    for (const l of input.lines)
      smallest.set(l.rxItemId, await this.smallestPack(l.variantId, packs));
    const expiresAt = cycle?.cutoffAt ?? new Date(Date.now() + input.ttlSeconds * 1000);
    try {
      await this.deps.runInTransaction(async (tx) => {
        const { items, rx } = await this.deps.prescriptionsService.lockItems(
          tx,
          input.lines.map((l) => l.rxItemId),
        );
        const totals = await this.repo.totals(
          tx,
          input.lines.map((l) => l.rxItemId),
          cycle?.cycleNo ?? undefined,
        );
        const rows = input.lines.map((l, i) => {
          const item = items.find((x) => x.id === l.rxItemId && x.rxId === l.rxId);
          const r = rx.get(l.rxId);
          if (item === undefined || r?.farmId !== input.farmId)
            throw new NotFoundError('Prescription');
          if (r.status !== 'ACTIVE' && r.status !== 'PARTLY_DISPENSED')
            throw conflict('RX_NOT_ACTIVE', `Prescription ${r.rxNo ?? ''} is ${r.status}`, {
              rxId: r.id,
            });
          if (r.validTill === null || ymd(r.validTill) < todayIst())
            throw conflict('RX_NOT_ACTIVE', `Prescription ${r.rxNo ?? ''} has expired`, {
              rxId: r.id,
            });
          if (r.repeatConfig !== null && cycle === null)
            throw conflict(
              'USE_REPEAT_CYCLE',
              'Auto-repeat medicines are bought through their cycles',
              { rxId: r.id },
            );
          const packSize = Number(packs.get(l.variantId)?.packSize ?? item.packSize);
          const qty = l.packs * packSize;
          const t = totals.get(item.id) ?? { dispensed: 0, reserved: 0 };
          const cap = withinCap({
            prescribedQty: Number(item.prescribedQty),
            smallestPack: smallest.get(item.id) ?? packSize,
            dispensed: t.dispensed,
            reserved: t.reserved,
            requested: qty,
          });
          if (!cap.ok)
            throw conflict(
              'RX_CAP_EXCEEDED',
              `Only ${fx(cap.remaining)} ${item.packUnit.toLowerCase()} of ${item.productName} remain on the prescription`,
              {
                path: `lines.${String(i)}`,
                rxItemId: item.id,
                remaining: fx(cap.remaining),
              },
            );
          return {
            checkoutRef: input.checkoutRef,
            rxId: l.rxId,
            rxItemId: l.rxItemId,
            cycleNo: cycle?.cycleNo ?? null,
            variantId: l.variantId,
            packs: l.packs,
            packSize: fx(packSize),
            qty: fx(qty),
            capAtCheckout: fx(cap.cap),
            expiresAt,
          };
        });
        await this.repo.createMany(tx, rows);
      });
    } catch (err) {
      // A parallel retry of the same checkout won the unique (checkoutRef, line): replay it.
      const again = await this.repo.byCheckoutRef(input.checkoutRef);
      if (again.length > 0)
        return { checkoutRef: input.checkoutRef, reserved: again.length, replayed: true };
      throw err;
    }
    return { checkoutRef: input.checkoutRef, reserved: input.lines.length, replayed: false };
  }

  /** POST /internal/vet/rx/reservations/{checkoutRef}/release (checkout failed). */
  async release(checkoutRef: string, reason: string) {
    const released = await this.deps.runInTransaction(async (tx) => {
      const rows = await this.repo.lockByCheckoutRef(tx, checkoutRef);
      let n = 0;
      for (const r of rows.filter((x) => x.status === 'RESERVED'))
        if (
          (await this.repo.transition(tx, r.id, 'RESERVED', 'RELEASED', reason.slice(0, 120))) !==
          null
        )
          n += 1;
      return n;
    });
    return { checkoutRef, released };
  }

  // ── order events (inside the inbox transaction) ──

  /** order.confirmed.v1 → commit (#29 / #35 / #48). */
  async onConfirmed(tx: Tx, d: OrderConfirmedV1): Promise<void> {
    const rows = await this.repo.lockByCheckoutRef(tx, d.orderId);
    if (rows.length === 0) return;
    const { items, rx } = await this.deps.prescriptionsService.lockItems(
      tx,
      rows.map((r) => r.rxItemId),
    );
    for (const row of rows) {
      const r = rx.get(row.rxId);
      const item = items.find((i) => i.id === row.rxItemId);
      if (r === undefined || item === undefined) continue;
      if (TERMINAL_RX.has(r.status)) {
        if (row.status === 'RESERVED')
          await this.repo.transition(tx, row.id, 'RESERVED', 'RELEASED', 'RX_TERMINAL');
        if (row.status === 'RESERVED' || row.status === 'RELEASED')
          await this.repo.addException(tx, {
            type: 'RX_TERMINAL',
            rxId: row.rxId,
            rxItemId: row.rxItemId,
            dispenseId: row.id,
            checkoutRef: row.checkoutRef,
            qty: row.qty.toFixed(3),
            note: `Order ${d.orderNo} confirmed after ${r.rxNo ?? 'the prescription'} became ${r.status}: refund the line`,
          });
        continue;
      }
      if (row.status === 'RESERVED')
        await this.repo.transition(tx, row.id, 'RESERVED', 'COMMITTED', null);
      else if (row.status === 'RELEASED') {
        const t = (await this.repo.totals(tx, [row.rxItemId], row.cycleNo ?? undefined)).get(
          row.rxItemId,
        ) ?? { dispensed: 0, reserved: 0 };
        const ok = withinCap({
          prescribedQty: Number(item.prescribedQty),
          smallestPack: Number(row.packSize),
          dispensed: t.dispensed,
          reserved: t.reserved,
          requested: Number(row.qty),
        }).ok;
        if (ok) await this.repo.transition(tx, row.id, 'RELEASED', 'COMMITTED', 'LATE_COMMIT');
        else
          await this.repo.addException(tx, {
            type: 'OVER_CAP_LATE_COMMIT',
            rxId: row.rxId,
            rxItemId: row.rxItemId,
            dispenseId: row.id,
            checkoutRef: row.checkoutRef,
            qty: row.qty.toFixed(3),
            note: `Order ${d.orderNo} was paid after its reservation was released and the prescription is used up: refund the line`,
          });
      }
    }
    await this.sync(tx, rows);
  }

  /**
   * order.cancelled / failed / rejected.v1: RESERVED → RELEASED; COMMITTED (cancelled after
   * confirmation) → reversed for the cancelled lines (FULL = all), once per event (#37), clamped to
   * what is left with the excess queued (#49). Always succeeds (never blocks the consumer).
   */
  async onStockRelease(tx: Tx, d: OrderStockReleaseV1, eventId: string): Promise<void> {
    const rows = await this.repo.lockByCheckoutRef(tx, d.orderId);
    if (rows.length === 0) return;
    const packsLeft = new Map(d.lines.map((l) => [l.variantId, l.qty]));
    for (const row of rows) {
      if (row.status === 'RESERVED') {
        await this.repo.transition(tx, row.id, 'RESERVED', 'RELEASED', d.reasonCode.slice(0, 120));
        continue;
      }
      if (row.status !== 'COMMITTED') continue;
      const cancelledPacks =
        d.scope === 'FULL' ? row.packs : Math.min(row.packs, packsLeft.get(row.variantId) ?? 0);
      if (cancelledPacks <= 0) continue;
      if (d.scope !== 'FULL')
        packsLeft.set(row.variantId, (packsLeft.get(row.variantId) ?? 0) - cancelledPacks);
      const want = cancelledPacks * Number(row.packSize);
      const left = Number(row.qty) - Number(row.reversedQty);
      const applied = Math.min(want, left);
      // A repeat of the same event inserts no reversal row → nothing applied, nothing queued (#37).
      const fresh =
        applied > 0
          ? await this.repo.addReversal(tx, `${eventId}:${row.id}`, row.id, fx(applied))
          : true;
      if (!fresh) continue;
      if (applied > 0) await this.repo.applyReversal(tx, row.id, fx(applied));
      if (want - applied > 1e-9)
        await this.repo.addException(tx, {
          type: 'OVER_REVERSAL',
          rxId: row.rxId,
          rxItemId: row.rxItemId,
          dispenseId: row.id,
          checkoutRef: row.checkoutRef,
          qty: fx(want - applied),
          note: `Order ${d.orderNo}: a cancellation larger than what is left was ignored (${fx(want - applied)})`,
        });
    }
    await this.sync(tx, rows);
  }

  // ── farmer: add to cart (C-19c) ──

  /**
   * POST /prescriptions/{id}/add-to-cart: per line, the rest still to buy, rounded to in-stock
   * packs at the farm (fewest packs, least overage, within the cap); none of the prescribed product
   * in stock → the same molecule + strength + form from another maker (recorded, vet notified).
   */
  async addToCart(farmer: Farmer, rxId: string) {
    const { rx, items } = await this.deps.prescriptionsService.forFarmer(farmer, rxId);
    if (rx.status !== 'ACTIVE' && rx.status !== 'PARTLY_DISPENSED')
      throw conflict('RX_NOT_ACTIVE', `A ${rx.status} prescription cannot be bought`);
    if (rx.validTill === null || ymd(rx.validTill) < todayIst())
      throw conflict('RX_NOT_ACTIVE', 'The prescription has expired');
    if (rx.repeatConfig !== null)
      throw conflict(
        'USE_REPEAT_CYCLE',
        'Auto-repeat medicines are bought through their cycles (Auto-repeat screen)',
      );
    const farm = await this.deps.farmClient.view(rx.farmId);
    const pinCode = farm?.location?.pinCode ?? null;
    const totals = await this.repo.totals(
      undefined,
      items.map((i) => i.id),
    );
    const banners: {
      type: 'ADDED' | 'SUBSTITUTION' | 'ALREADY_BOUGHT' | 'OUT_OF_STOCK';
      text: string;
    }[] = [];
    const lines: Record<string, unknown>[] = [];
    const cart: { variantId: string; qty: number; rxId: string; rxItemId: string }[] = [];
    const subs: {
      rxId: string;
      rxItemId: string;
      fromVariantId: string;
      toVariantId: string;
      reason: string;
      createdBy: string;
    }[] = [];
    for (const item of items) {
      const t = totals.get(item.id) ?? { dispensed: 0, reserved: 0 };
      const need = Number(item.prescribedQty) - t.dispensed - t.reserved;
      if (need <= 1e-9) {
        banners.push({ type: 'ALREADY_BOUGHT', text: `${item.productName} is already bought` });
        continue;
      }
      const eq = await this.deps.productClient
        .equivalents(item.variantId)
        .catch(() => [] as (ClinicalFacts & { sameProduct: boolean })[]);
      const live = eq.filter((e) => e.isActive);
      const own =
        live.length > 0 ? undefined : (await this.packFacts([item.variantId])).get(item.variantId);
      const all: (ClinicalFacts & { sameProduct: boolean })[] =
        live.length > 0 ? live : own === undefined ? [] : [{ ...own, sameProduct: true }];
      const short =
        pinCode === null
          ? null
          : await this.deps.inventoryClient.shortfall(
              pinCode,
              all.map((e) => ({
                variantId: e.variantId,
                qty: Math.max(1, Math.ceil(need / Number(e.packSize))),
              })),
            );
      const inStock = all.filter((e) => !short?.has(e.variantId));
      const smallest = Math.min(...all.map((e) => Number(e.packSize)));
      const cap = need + smallest;
      const opt = (list: typeof all): PackOption[] =>
        list.map((e) => ({ variantId: e.variantId, packSize: Number(e.packSize) }));
      let pick = roundPacks(need, opt(inStock.filter((e) => e.sameProduct)), cap);
      let substituted = false;
      if (pick === null) {
        pick = roundPacks(need, opt(inStock.filter((e) => !e.sameProduct)), cap);
        substituted = pick !== null;
      }
      if (pick === null) {
        banners.push({
          type: 'OUT_OF_STOCK',
          text: `${item.productName} is out of stock near your farm`,
        });
        continue;
      }
      for (const l of pick.lines) {
        const f = all.find((e) => e.variantId === l.variantId);
        cart.push({ variantId: l.variantId, qty: l.packs, rxId: rx.id, rxItemId: item.id });
        if (substituted)
          subs.push({
            rxId: rx.id,
            rxItemId: item.id,
            fromVariantId: item.variantId,
            toVariantId: l.variantId,
            reason: 'Prescribed product out of stock',
            createdBy: farmer.userId,
          });
        lines.push({
          rxItemId: item.id,
          variantId: l.variantId,
          name: f === undefined ? item.productName : `${f.productName} ${f.variantName}`.trim(),
          pack: `${fx(l.packSize).replace(/\.?0+$/, '')} ${item.packUnit.toLowerCase()}`,
          manufacturer: f?.manufacturerName ?? item.manufacturerName,
          packs: l.packs,
          /** The cart prices the line (order-service). */
          unitPrice: null,
          lineTotal: null,
          prescribedQty: item.prescribedQty.toFixed(3),
          packsAdded: l.packs,
          roundingQty: fx(pick.overage),
          substituted,
        });
      }
      banners.push(
        substituted
          ? {
              type: 'SUBSTITUTION',
              text: `${item.productName} was out of stock: an equivalent (same medicine and strength) was added`,
            }
          : {
              type: 'ADDED',
              text: `${item.productName}: ${String(pick.packs)} pack(s) added (${fx(pick.total)} ${item.packUnit.toLowerCase()})`,
            },
      );
    }
    if (cart.length > 0) await this.deps.orderClient.addRxLines(farmer.userId, cart);
    await this.repo.addSubstitutions(subs);
    if (subs.length > 0) await this.notifyVet(rx.vetId, rx.id, rx.rxNo, subs.length);
    const lastDose = rx.issuedAt === null ? null : todayIst(rx.issuedAt);
    const longest = Math.max(1, ...items.map((i) => i.durationDays));
    const meatDays = Math.max(0, ...items.map((i) => i.withdrawalMeatDays));
    return {
      rxId: rx.id,
      rxNo: rx.rxNo,
      banners,
      lines,
      safeDateNote:
        lastDose === null
          ? null
          : {
              lastDoseOn: addDaysIso(lastDose, longest - 1),
              meatSafeFrom: addDaysIso(lastDose, longest - 1 + meatDays),
            },
    };
  }

  /** GET /prescriptions/{id}/cart-view: what is still to buy per line, and substitutions so far. */
  async cartView(farmer: Farmer, rxId: string) {
    const { rx, items } = await this.deps.prescriptionsService.forFarmer(farmer, rxId);
    const [totals, subs] = await Promise.all([
      this.repo.totals(
        undefined,
        items.map((i) => i.id),
      ),
      this.repo.substitutions({ rxId, take: 50 }),
    ]);
    return {
      rxId: rx.id,
      rxNo: rx.rxNo,
      status: rx.status,
      lines: items.map((i) => {
        const t = totals.get(i.id) ?? { dispensed: 0, reserved: 0 };
        return {
          rxItemId: i.id,
          name: i.productName,
          unit: i.packUnit,
          prescribedQty: i.prescribedQty.toFixed(3),
          dispensedQty: fx(t.dispensed),
          inCheckoutQty: fx(t.reserved),
          remainingQty: fx(Math.max(0, Number(i.prescribedQty) - t.dispensed - t.reserved)),
        };
      }),
      substitutions: subs.map((s) => ({
        rxItemId: s.rxItemId,
        fromVariantId: s.fromVariantId,
        toVariantId: s.toVariantId,
        at: s.createdAt.toISOString(),
      })),
    };
  }

  // ── jobs ──

  /**
   * Every 5 min (#30): RESERVED past TTL → ask order-service. Order absent → release at once (the
   * checkout never created it); order exists → release only when it is cancelled / failed /
   * rejected after TTL + 30 min grace. "Unpaid" is never enough.
   */
  async sweep(now = new Date()): Promise<{ released: number }> {
    const due = await this.repo.expiredReservations(now, 100);
    if (due.length === 0) return { released: 0 };
    const statuses = await this.deps.orderClient.statuses(due.map((d) => d.checkoutRef));
    let released = 0;
    for (const d of due) {
      const status = statuses.get(d.checkoutRef);
      const dead =
        status !== undefined &&
        DEAD_ORDER.has(status) &&
        now.getTime() > d.expiresAt.getTime() + SWEEP_GRACE_MS;
      if (status !== undefined && !dead) continue;
      released += (
        await this.release(d.checkoutRef, status === undefined ? 'ORDER_ABSENT' : `ORDER_${status}`)
      ).released;
    }
    return { released };
  }

  /**
   * Job (1 min): refund the order line of OVER_CAP_LATE_COMMIT / RX_TERMINAL exceptions through
   * order-service (idempotent per checkoutRef + Rx line, #29 / #33 / #48). The order has shipped or
   * refuses for good → MANUAL (stays in the admin queue); an outage is retried with backoff.
   */
  async refundLines(now = new Date()): Promise<{ refunded: number; manual: number }> {
    let refunded = 0;
    let manual = 0;
    for (const e of await this.repo.duePendingRefunds(now, 50)) {
      const d = e.dispenseId === null ? null : await this.repo.dispenseById(e.dispenseId);
      if (d === null) {
        await this.repo.refundFailed(e.id, {
          manual: true,
          nextAt: null,
          error: 'the dispense row is gone',
        });
        manual += 1;
        continue;
      }
      try {
        await this.deps.orderClient.cancelRxLine(d.checkoutRef, {
          lines: [{ variantId: d.variantId, qty: d.packs }],
          sourceRef: `${d.checkoutRef}:${d.rxItemId}`,
          reasonCode: e.type,
        });
        await this.repo.refundRequested(e.id);
        refunded += 1;
      } catch (err) {
        const refused = err instanceof AppError && err.statusCode < 500;
        const last = e.refundAttempts + 1 >= MAX_REFUND_ATTEMPTS;
        const toManual = refused || last;
        await this.repo.refundFailed(e.id, {
          manual: toManual,
          nextAt: new Date(now.getTime() + Math.min(60, 2 ** e.refundAttempts) * 60_000),
          error: err instanceof Error ? err.message : 'refund failed',
        });
        if (toManual) manual += 1;
        this.deps.logger.error(
          { err, exceptionId: e.id, manual: toManual },
          'rx line refund failed',
        );
      }
    }
    return { refunded, manual };
  }

  // ── admin ──

  /** D-76 #74: dispense exceptions waiting for a person (one working day). */
  exceptionSla(range: StatsRange): Promise<ApprovalSla> {
    return approvalSlaOf(
      range,
      (gte, lt) => this.deps.dispensingRepository.exceptionSlaRows(gte, lt),
      this.deps.config.SLA_HOLIDAYS,
    );
  }

  async exceptions(q: { open?: boolean; cursor?: string; limit: number }) {
    const rows = await this.repo.exceptions({ ...q, take: q.limit + 1 });
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((e) => ({
        ...e,
        qty: e.qty?.toFixed(3) ?? null,
        createdAt: e.createdAt.toISOString(),
        resolvedAt: e.resolvedAt?.toISOString() ?? null,
      })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async resolveException(staff: Staff, id: string, resolution: string) {
    if (!(await this.repo.resolveException(id, staff.userId, resolution)))
      throw conflict('ALREADY_RESOLVED', 'This exception is already resolved (or does not exist)');
    return { exceptionId: id, resolved: true };
  }

  async substitutions(q: { rxId?: string; cursor?: string; limit: number }) {
    const rows = await this.repo.substitutions({ ...q, take: q.limit + 1 });
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((s) => ({ ...s, createdAt: s.createdAt.toISOString() })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  // ── for other features (through index.ts) ──

  /** Net dispensed base quantity per Rx line. */
  async netByItem(itemIds: readonly string[]): Promise<Map<string, number>> {
    const t = await this.repo.totals(undefined, itemIds);
    return new Map([...t].map(([k, v]) => [k, v.dispensed]));
  }

  /** Rx ids with anything bought or in checkout (unbought reminders / nudges). */
  async anyDispensed(rxIds: readonly string[]): Promise<Set<string>> {
    if (rxIds.length === 0) return new Set();
    const items = await this.deps.prescriptionsService.itemsOfRx(rxIds);
    const t = await this.repo.totals(
      undefined,
      items.map((i) => i.id),
    );
    return new Set(
      items
        .filter((i) => {
          const x = t.get(i.id);
          return x !== undefined && x.dispensed + x.reserved > 0;
        })
        .map((i) => i.rxId),
    );
  }

  rxWithReservations(rxIds: readonly string[]) {
    return this.repo.rxWithReservations(rxIds);
  }

  // ── shared ──

  /** Re-derive each touched Rx's dispense status from the net quantities (all cycles). */
  private async sync(tx: Tx, rows: readonly DispenseRow[]) {
    for (const rxId of new Set(rows.map((r) => r.rxId))) {
      const items = (await this.deps.prescriptionsService.itemsOfRx([rxId])).map((i) => i.id);
      const t = await this.repo.totals(tx, items);
      await this.deps.prescriptionsService.syncDispenseStatus(
        tx,
        rxId,
        new Map([...t].map(([k, v]) => [k, v.dispensed])),
      );
    }
  }

  private async packFacts(variantIds: readonly string[]) {
    const facts = await this.deps.productClient.clinical(variantIds);
    return new Map([...facts].map(([id, f]) => [id, { ...f, packSize: f.packSize }]));
  }

  private async smallestPack(
    variantId: string,
    known: Map<string, ClinicalFacts>,
  ): Promise<number> {
    const eq = await this.deps.productClient.equivalents(variantId).catch(() => []);
    const sizes = eq.filter((e) => e.isActive).map((e) => Number(e.packSize));
    const own = known.get(variantId);
    if (own !== undefined) sizes.push(Number(own.packSize));
    if (sizes.length === 0) throw invalid('lines', 'unknown product variant');
    return Math.min(...sizes);
  }

  private async notifyVet(vetId: string, rxId: string, rxNo: string | null, count: number) {
    const vet = (await this.deps.vetsService.briefs([vetId])).get(vetId);
    if (vet?.userId == null) return;
    this.deps.realtimeService.publishNow({
      room: rooms.user(vet.userId),
      event: 'rx.substituted',
      data: { rxId, rxNo, substitutions: count },
    });
  }
}

const addDaysIso = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10);
