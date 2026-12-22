import { isSuperAdmin } from '@farmx/common/auth';
import { AppError, ErrorCode, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import {
  type DeliveryRates,
  costPerDrop,
  quoteDelivery,
  shipmentCost,
} from '@farmx/infra/delivery';
import type { Cradle } from '@fastify/awilix';

import { emitLogisticsEvent } from '../../adapters/events.js';
import { uuidv7 } from '../../adapters/uuid.js';
import { type Caller, actorOf } from '../../middleware/guards.js';
import { conflict, indiaToday, toDate, versionConflict, ymd } from '../../middleware/http.js';
import { buildSnapshot } from './deliveryrates.snapshot.js';
import type { CostRow, PublishRow, SettingsRow } from './deliveryrates.types.js';

type Deps = Pick<
  Cradle,
  'deliveryRatesRepository' | 'deliveryRatesService' | 'runInTransaction' | 'auditService'
>;

export interface VehicleTypeInput {
  code: string;
  name: string;
  maxGrams: number;
  maxKm: number | null;
  coldCapable: boolean;
  isCourier: boolean;
  minDrops: number | null;
  warehouseIds: string[];
}
export interface CostInput {
  vehicleTypeId: string;
  warehouseId: string | null;
  perKmPaise: number;
  driverPaise: number;
  helperPaise: number;
  tollsPaise: number;
  routeKm: number;
  drops: number;
}
export interface CardInput {
  vehicleTypeId: string;
  warehouseId: string | null;
  kind: 'NORMAL' | 'COLD';
  basePaise: number;
  includedGrams: number;
  perKmPaise: number;
  routeShareBp: number;
  perExtraKgPaise: number;
  distanceBands: { overKm: number; addPaise: number }[];
}
export interface CourierZoneInput {
  upToKm: number | null;
  bands: { upToGrams: number; chargePaise: number; costPaise: number }[];
  extraChargePaise: number;
  extraCostPaise: number;
}
export interface BulkInput {
  warehouseId: string | null;
  upToKm: number | null;
  perTonnePaise: number;
  minPaise: number;
}
export interface SimulateInput {
  source: 'DRAFT' | 'PUBLISHED';
  warehouseId: string;
  pinCode?: string;
  km?: number;
  normalGrams: number;
  coldGrams: number;
  bulkBuyer: boolean;
}
type Edit<T> = Partial<T> & { expectedVersion: number };

/** Settings that move lanes (road km, days): changing one re-queues every warehouse's lanes. */
const LANE_SETTINGS = ['roadFactorBp', 'baseDeliveryDays', 'kmPerExtraDay'] as const;

const notFound = (what: string) => new NotFoundError(what);
const unprocessable = (reason: string, message: string, issues?: unknown) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, {
    details: { reason, ...(issues === undefined ? {} : { issues }) },
  });

const costView = (c: CostRow) => ({
  ...c,
  costPerDropPaise: costPerDrop({ ...c, vehicleCode: '' }),
});

const publishView = (p: Omit<PublishRow, 'snapshot'> & { snapshot?: unknown }) => ({
  publishId: p.id,
  version: p.version,
  status: p.status,
  reason: p.reason,
  requestedBy: p.requestedBy,
  requestedAt: p.requestedAt.toISOString(),
  decidedBy: p.decidedBy,
  decidedAt: p.decidedAt?.toISOString() ?? null,
  decisionReason: p.decisionReason,
  ...(p.snapshot === undefined ? {} : { rates: p.snapshot }),
});

/**
 * D-80 delivery fee rates, admin console (`/v1/admin/logistics/delivery-rates`). Every table is a
 * DRAFT: nothing reaches buyers until a publish request (snapshot frozen at request time) is
 * approved by a second admin (`delivery_rates.approve`, approver ≠ requester). A published version
 * never changes (DB trigger); its full snapshot goes out as `logistics.delivery_rates_published.v1`.
 * Every write is audited in its own transaction.
 */
export class DeliveryRatesAdminService {
  constructor(private readonly deps: Deps) {}

  private get repo() {
    return this.deps.deliveryRatesRepository;
  }

  private audit(tx: Tx, caller: Caller, action: string, targetId: string, extra: object = {}) {
    return this.deps.auditService.record(tx, actorOf(caller), {
      action: `delivery_rates.${action}`,
      targetType: 'delivery_rates',
      targetId,
      ...extra,
    });
  }

  // ── Vehicle types ──

  vehicleTypes() {
    return this.repo.vehicleTypes();
  }

  async createVehicleType(caller: Caller, input: VehicleTypeInput) {
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.repo
        .createVehicleType(tx, { id: uuidv7(), ...input, updatedBy: caller.userId })
        .catch((err: unknown) => {
          throw String(err).includes('already exists')
            ? conflict('VEHICLE_CODE_TAKEN', `Vehicle type ${input.code} already exists`)
            : err;
        });
      await this.audit(tx, caller, 'vehicle_type.created', row.id, { after: row });
      return row;
    });
  }

  async updateVehicleType(
    caller: Caller,
    id: string,
    input: Edit<Omit<VehicleTypeInput, 'code'> & { status: 'ACTIVE' | 'PAUSED' }>,
  ) {
    const { expectedVersion, ...data } = input;
    return this.deps.runInTransaction(async (tx) => {
      const before = await this.repo.vehicleType(id);
      if (before === null) throw notFound('Vehicle type');
      if (
        !(await this.repo.updateVehicleType(tx, id, expectedVersion, {
          ...data,
          updatedBy: caller.userId,
        }))
      )
        throw versionConflict(before.version);
      const after = { ...before, ...data, version: before.version + 1 };
      await this.audit(tx, caller, 'vehicle_type.updated', id, { before, after });
      return after;
    });
  }

  // ── Running costs (FarmX cost; never shown to buyers) ──

  async costs() {
    return (await this.repo.costs()).map(costView);
  }

  async createCost(caller: Caller, input: CostInput) {
    if ((await this.repo.vehicleType(input.vehicleTypeId)) === null) throw notFound('Vehicle type');
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.repo
        .createCost(tx, { id: uuidv7(), ...input, updatedBy: caller.userId })
        .catch((err: unknown) => {
          throw String(err).includes('already exists')
            ? conflict('COST_EXISTS', 'This vehicle type already has a cost row for that scope')
            : err;
        });
      await this.audit(tx, caller, 'cost.created', row.id, {
        warehouseId: row.warehouseId,
        after: row,
      });
      return costView(row);
    });
  }

  async updateCost(
    caller: Caller,
    id: string,
    input: Edit<Omit<CostInput, 'vehicleTypeId' | 'warehouseId'>>,
  ) {
    const { expectedVersion, ...data } = input;
    return this.deps.runInTransaction(async (tx) => {
      const before = await this.repo.cost(id);
      if (before === null) throw notFound('Vehicle cost');
      if (
        !(await this.repo.updateCost(tx, id, expectedVersion, {
          ...data,
          updatedBy: caller.userId,
        }))
      )
        throw versionConflict(before.version);
      const after = { ...before, ...data, version: before.version + 1 };
      await this.audit(tx, caller, 'cost.updated', id, {
        warehouseId: before.warehouseId,
        before,
        after,
      });
      return costView(after);
    });
  }

  async deleteCost(caller: Caller, id: string, expectedVersion: number) {
    return this.deps.runInTransaction(async (tx) => {
      const before = await this.repo.cost(id);
      if (before === null) throw notFound('Vehicle cost');
      if (!(await this.repo.deleteCost(tx, id, expectedVersion)))
        throw versionConflict(before.version);
      await this.audit(tx, caller, 'cost.deleted', id, { warehouseId: before.warehouseId, before });
      return { id, deleted: true };
    });
  }

  // ── Buyer rate cards ──

  cards() {
    return this.repo.cards();
  }

  async createCard(caller: Caller, input: CardInput) {
    if ((await this.repo.vehicleType(input.vehicleTypeId)) === null) throw notFound('Vehicle type');
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.repo
        .createCard(tx, { id: uuidv7(), ...input, updatedBy: caller.userId })
        .catch((err: unknown) => {
          throw String(err).includes('already exists')
            ? conflict('CARD_EXISTS', 'This vehicle type already has a card of that kind and scope')
            : err;
        });
      await this.audit(tx, caller, 'card.created', row.id, {
        warehouseId: row.warehouseId,
        after: row,
      });
      return row;
    });
  }

  async updateCard(
    caller: Caller,
    id: string,
    input: Edit<Omit<CardInput, 'vehicleTypeId' | 'warehouseId' | 'kind'>>,
  ) {
    const { expectedVersion, ...data } = input;
    return this.deps.runInTransaction(async (tx) => {
      const before = await this.repo.card(id);
      if (before === null) throw notFound('Rate card');
      if (
        !(await this.repo.updateCard(tx, id, expectedVersion, {
          ...data,
          updatedBy: caller.userId,
        }))
      )
        throw versionConflict(before.version);
      const after = { ...before, ...data, version: before.version + 1 };
      await this.audit(tx, caller, 'card.updated', id, {
        warehouseId: before.warehouseId,
        before,
        after,
      });
      return after;
    });
  }

  async deleteCard(caller: Caller, id: string, expectedVersion: number) {
    return this.deps.runInTransaction(async (tx) => {
      const before = await this.repo.card(id);
      if (before === null) throw notFound('Rate card');
      if (!(await this.repo.deleteCard(tx, id, expectedVersion)))
        throw versionConflict(before.version);
      await this.audit(tx, caller, 'card.deleted', id, { warehouseId: before.warehouseId, before });
      return { id, deleted: true };
    });
  }

  /**
   * D-80 P8: writes a monthly suggestion into the DRAFT cost row and NORMAL card of one warehouse ×
   * vehicle type (copied from the all-warehouse row when it has none). A publish request, approved
   * by a second admin, is still needed before any buyer sees it.
   */
  async applyMeasured(
    tx: Tx,
    caller: Caller,
    m: {
      vehicleTypeId: string;
      warehouseId: string;
      routeKm: number;
      drops: number;
      routeShareBp: number;
      basePaise: number;
    },
  ): Promise<void> {
    const pick = <T extends { vehicleTypeId: string; warehouseId: string | null }>(
      rows: readonly T[],
    ) => {
      const mine = rows.filter((r) => r.vehicleTypeId === m.vehicleTypeId);
      return (
        mine.find((r) => r.warehouseId === m.warehouseId) ??
        mine.find((r) => r.warehouseId === null)
      );
    };
    const [costs, cards] = await Promise.all([this.repo.costs(), this.repo.cards()]);
    const cost = pick(costs);
    const card = pick(cards.filter((c) => c.kind === 'NORMAL'));
    if (cost === undefined || card === undefined)
      throw unprocessable(
        'NO_DRAFT_RATE',
        'This vehicle type has no running cost or NORMAL rate card to change',
      );
    const by = { updatedBy: caller.userId };
    const measured = { routeKm: m.routeKm, drops: m.drops };
    const price = { routeShareBp: m.routeShareBp, basePaise: m.basePaise };
    if (cost.warehouseId === null) {
      const { perKmPaise, driverPaise, helperPaise, tollsPaise, vehicleTypeId } = cost;
      await this.repo.createCost(tx, {
        id: uuidv7(),
        vehicleTypeId,
        warehouseId: m.warehouseId,
        perKmPaise,
        driverPaise,
        helperPaise,
        tollsPaise,
        ...measured,
        ...by,
      });
    } else if (!(await this.repo.updateCost(tx, cost.id, cost.version, { ...measured, ...by })))
      throw versionConflict(cost.version + 1);
    if (card.warehouseId === null) {
      const { includedGrams, perKmPaise, perExtraKgPaise, distanceBands, vehicleTypeId } = card;
      await this.repo.createCard(tx, {
        id: uuidv7(),
        vehicleTypeId,
        warehouseId: m.warehouseId,
        kind: 'NORMAL',
        includedGrams,
        perKmPaise,
        perExtraKgPaise,
        distanceBands: [...distanceBands],
        ...price,
        ...by,
      });
    } else if (!(await this.repo.updateCard(tx, card.id, card.version, { ...price, ...by })))
      throw versionConflict(card.version + 1);
    await this.audit(tx, caller, 'measured_applied', card.id, {
      warehouseId: m.warehouseId,
      before: { cost, card },
      after: { ...measured, ...price },
    });
  }

  // ── Courier zones + bulk card (whole lists) ──

  courier() {
    return this.repo.courier();
  }

  async replaceCourier(caller: Caller, zones: CourierZoneInput[], expectedVersion: number) {
    const kms = zones.map((z) => z.upToKm ?? -1);
    if (new Set(kms).size !== kms.length)
      throw unprocessable('DUPLICATE_ZONE', 'Two courier zones have the same upToKm');
    return this.deps.runInTransaction(async (tx) => {
      await this.repo.lockCourier(tx);
      const before = await this.repo.courier(tx);
      if (before.version !== expectedVersion) throw versionConflict(before.version);
      await this.repo.replaceCourier(
        tx,
        zones.map((z) => ({ id: uuidv7(), ...z, updatedBy: caller.userId })),
      );
      await this.audit(tx, caller, 'courier.replaced', 'courier', {
        before: before.zones,
        after: zones,
      });
      return this.repo.courier(tx);
    });
  }

  bulk() {
    return this.repo.bulk();
  }

  async replaceBulk(caller: Caller, rows: BulkInput[], expectedVersion: number) {
    const keys = rows.map((r) => `${r.warehouseId}|${r.upToKm}`);
    if (new Set(keys).size !== keys.length)
      throw unprocessable('DUPLICATE_BULK', 'Two bulk rows have the same warehouse and upToKm');
    return this.deps.runInTransaction(async (tx) => {
      await this.repo.lockBulk(tx);
      const before = await this.repo.bulk(tx);
      if (before.version !== expectedVersion) throw versionConflict(before.version);
      await this.repo.replaceBulk(
        tx,
        rows.map((r) => ({ id: uuidv7(), ...r, updatedBy: caller.userId })),
      );
      await this.audit(tx, caller, 'bulk.replaced', 'bulk', {
        before: before.rows,
        after: rows,
      });
      return this.repo.bulk(tx);
    });
  }

  // ── Settings, warehouse minimums, fuel ──

  async settings() {
    const today = toDate(indiaToday());
    const [settings, minimums, fuelPaise] = await Promise.all([
      this.repo.settings(),
      this.repo.minimums(),
      this.repo.fuelOn(today),
    ]);
    return { ...settings, warehouseMinimums: minimums, fuelTodayPaise: fuelPaise };
  }

  async updateSettings(
    caller: Caller,
    input: Edit<Omit<SettingsRow, 'version' | 'updatedBy' | 'updatedAt'>>,
  ) {
    const { expectedVersion, ...data } = input;
    return this.deps.runInTransaction(async (tx) => {
      const before = await this.repo.settings(tx);
      if (
        !(await this.repo.updateSettings(tx, expectedVersion, {
          ...data,
          updatedBy: caller.userId,
        }))
      )
        throw versionConflict(before.version);
      const after = { ...before, ...data, version: before.version + 1 };
      await this.audit(tx, caller, 'settings.updated', 'settings', { before, after });
      const lanesMoved = LANE_SETTINGS.some((k) => data[k] !== undefined && data[k] !== before[k]);
      const queued = lanesMoved ? await this.deps.deliveryRatesService.markLanes(tx, null) : 0;
      return { ...after, lanesQueued: queued };
    });
  }

  async setMinimum(caller: Caller, warehouseId: string, minFeePaise: number | null) {
    return this.deps.runInTransaction(async (tx) => {
      await this.repo.setMinimum(tx, warehouseId, minFeePaise, caller.userId);
      await this.audit(tx, caller, 'minimum.set', warehouseId, {
        warehouseId,
        after: { minFeePaise },
      });
      return { warehouseId, minFeePaise };
    });
  }

  async fuelPrices() {
    return (await this.repo.fuelPrices(60)).map((f) => ({ ...f, effectiveOn: ymd(f.effectiveOn) }));
  }

  async addFuelPrice(caller: Caller, input: { effectiveOn: string; pricePaise: number }) {
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.repo
        .addFuelPrice(tx, {
          id: uuidv7(),
          effectiveOn: toDate(input.effectiveOn),
          pricePaise: input.pricePaise,
          createdBy: caller.userId,
        })
        .catch((err: unknown) => {
          throw String(err).includes('already exists')
            ? conflict(
                'FUEL_PRICE_EXISTS',
                `A diesel price for ${input.effectiveOn} already exists`,
              )
            : err;
        });
      await this.audit(tx, caller, 'fuel.added', row.id, { after: input });
      return { ...row, effectiveOn: ymd(row.effectiveOn) };
    });
  }

  /** The date stays: a price for another day is a new row. */
  async updateFuelPrice(caller: Caller, id: string, pricePaise: number) {
    return this.deps.runInTransaction(async (tx) => {
      const before = await this.repo.lockFuelPrice(tx, id);
      if (before === null) throw notFound('Diesel price');
      const row = await this.repo.setFuelPrice(tx, id, pricePaise);
      const effectiveOn = ymd(row.effectiveOn);
      await this.audit(tx, caller, 'fuel.updated', id, {
        before: { effectiveOn, pricePaise: before.pricePaise },
        after: { effectiveOn, pricePaise },
      });
      return { ...row, effectiveOn };
    });
  }

  // ── PIN locations + lanes ──

  async pincode(pinCode: string) {
    const g = await this.repo.geo(pinCode);
    if (g === null) throw notFound('PIN code');
    return {
      ...g,
      latitude: g.latitude === null ? null : Number(g.latitude),
      longitude: g.longitude === null ? null : Number(g.longitude),
    };
  }

  async correctPincode(
    caller: Caller,
    pinCode: string,
    input: {
      latitude: number;
      longitude: number;
      district?: string;
      stateCode?: string;
      reason: string;
    },
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const before = await this.repo.geo(pinCode);
      const row = await this.repo.correctGeo(tx, pinCode, {
        latitude: input.latitude,
        longitude: input.longitude,
        district: input.district?.toUpperCase() ?? before?.district ?? null,
        stateCode: input.stateCode ?? before?.stateCode ?? null,
      });
      await this.audit(tx, caller, 'pincode.corrected', pinCode, {
        before,
        after: row,
        reason: input.reason,
      });
      const queued = await this.deps.deliveryRatesService.markLanes(
        tx,
        await this.repo.warehousesForPin(tx, pinCode),
      );
      return { pinCode, latitude: input.latitude, longitude: input.longitude, lanesQueued: queued };
    });
  }

  async lanes(q: {
    warehouseId?: string;
    pinCode?: string;
    estimated?: boolean;
    cursor?: string;
    limit: number;
  }) {
    const [wh, pin] = q.cursor?.split(':') ?? [];
    const rows = await this.repo.lanes(
      {
        ...(q.warehouseId === undefined ? {} : { warehouseId: q.warehouseId }),
        ...(q.pinCode === undefined ? {} : { pinCode: q.pinCode }),
        ...(q.estimated === undefined ? {} : { estimated: q.estimated }),
      },
      wh !== undefined && pin !== undefined ? { warehouseId: wh, pinCode: pin } : undefined,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map((l) => ({ ...l, laneId: `${l.warehouseId}:${l.pinCode}` })),
      nextCursor:
        rows.length > q.limit && last !== undefined ? `${last.warehouseId}:${last.pinCode}` : null,
      limit: q.limit,
    };
  }

  /** An admin correction of one lane (wins over every rebuild); the lane rebuilds within a minute. */
  async setOverride(
    caller: Caller,
    warehouseId: string,
    pinCode: string,
    input: { roadKm?: number; deliveryDays?: number; outOfRoutePaise?: number; reason: string },
  ) {
    if ((await this.repo.laneWarehouse(warehouseId)) === null) throw notFound('Warehouse');
    return this.deps.runInTransaction(async (tx) => {
      const before = await this.repo.override(warehouseId, pinCode);
      const row = await this.repo.setOverride(tx, {
        warehouseId,
        pinCode,
        roadKm: input.roadKm ?? null,
        deliveryDays: input.deliveryDays ?? null,
        outOfRoutePaise: input.outOfRoutePaise ?? null,
        reason: input.reason,
        updatedBy: caller.userId,
      });
      await this.audit(tx, caller, 'lane.overridden', `${warehouseId}:${pinCode}`, {
        warehouseId,
        before,
        after: row,
        reason: input.reason,
      });
      await this.deps.deliveryRatesService.markLanes(tx, [warehouseId], 5_000);
      return { ...row, roadKm: row.roadKm === null ? null : Number(row.roadKm) };
    });
  }

  async clearOverride(caller: Caller, warehouseId: string, pinCode: string, reason: string) {
    return this.deps.runInTransaction(async (tx) => {
      const before = await this.repo.override(warehouseId, pinCode);
      if (before === null || !(await this.repo.clearOverride(tx, warehouseId, pinCode)))
        throw notFound('Lane override');
      await this.audit(tx, caller, 'lane.override_cleared', `${warehouseId}:${pinCode}`, {
        warehouseId,
        before,
        reason,
      });
      await this.deps.deliveryRatesService.markLanes(tx, [warehouseId], 5_000);
      return { warehouseId, pinCode, cleared: true };
    });
  }

  /** Queues a rebuild of one warehouse (or all) now. */
  async rebuildLanes(caller: Caller, warehouseId: string | undefined) {
    return this.deps.runInTransaction(async (tx) => {
      const queued = await this.deps.deliveryRatesService.markLanes(
        tx,
        warehouseId === undefined ? null : [warehouseId],
        0,
      );
      if (warehouseId !== undefined && queued === 0) throw notFound('Warehouse');
      await this.audit(tx, caller, 'lanes.rebuild_requested', warehouseId ?? 'ALL', {
        warehouseId: warehouseId ?? null,
      });
      return { queued };
    });
  }

  // ── Draft, publishes (maker-checker) ──

  private async draftSnapshot(tx?: Tx) {
    const [settings, minimums, fuelPaise, vehicleTypes, costs, cards, courier, bulk] =
      await Promise.all([
        this.repo.settings(tx),
        this.repo.minimums(),
        this.repo.fuelOn(toDate(indiaToday()), tx),
        this.repo.vehicleTypes(),
        this.repo.costs(),
        this.repo.cards(),
        this.repo.courier(),
        this.repo.bulk(),
      ]);
    return buildSnapshot(
      {
        settings,
        minimums,
        fuelPaise,
        vehicleTypes,
        costs,
        cards,
        courier: courier.zones,
        bulk: bulk.rows,
      },
      0,
    );
  }

  /** What a publish request would freeze now, the issues that block it, and the live version. */
  async draft() {
    const [{ rates, issues }, live] = await Promise.all([
      this.draftSnapshot(),
      this.repo.latestPublished(),
    ]);
    return { rates, issues, publishedVersion: live?.version ?? null };
  }

  async publishes(q: { status?: string; cursor?: string; limit: number }) {
    const rows = await this.repo.publishes(q.status, q.cursor, q.limit + 1);
    const page = rows.slice(0, q.limit);
    return {
      items: page.map((p) => publishView(p as PublishRow)),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async publish(id: string) {
    const p = await this.repo.publish(id);
    if (p === null) throw notFound('Delivery rate publish');
    return publishView(p);
  }

  /** Freezes the draft into a PENDING request (one at a time: 409 PUBLISH_PENDING). */
  async requestPublish(caller: Caller, reason: string) {
    const { rates, issues } = await this.draftSnapshot();
    if (issues.length > 0)
      throw unprocessable('DRAFT_INCOMPLETE', 'The draft rates cannot be published yet', issues);
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const p = await this.repo.createPublish(tx, {
          id: uuidv7(),
          status: 'PENDING',
          snapshot: rates as object,
          reason,
          requestedBy: caller.userId,
        });
        await this.audit(tx, caller, 'publish.requested', p.id, { reason });
        return publishView(p as PublishRow);
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('PUBLISH_PENDING', 'Another publish is waiting for approval');
      throw err;
    }
  }

  private async decide(
    caller: Caller,
    id: string,
    to: 'PUBLISHED' | 'REJECTED' | 'CANCELLED',
    reason: string | null,
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const p = await this.repo.lockPublish(tx, id);
      if (p === null) throw notFound('Delivery rate publish');
      if (p.status !== 'PENDING')
        throw conflict('PUBLISH_DECIDED', `This publish is already ${p.status}`, {
          status: p.status,
        });
      const own = p.requestedBy === caller.userId;
      if (to === 'CANCELLED' && !own)
        throw new ForbiddenError('Only the requester can cancel a publish request');
      if (to !== 'CANCELLED' && own && !isSuperAdmin(caller))
        throw new ForbiddenError('You cannot approve or reject your own publish request', {
          details: { reason: 'SEGREGATION_OF_DUTIES' },
        });
      const version = to === 'PUBLISHED' ? (await this.repo.latestVersion(tx)) + 1 : null;
      const snapshot = version === null ? null : { ...(p.snapshot as DeliveryRates), version };
      const decidedAt = new Date();
      await this.repo.decidePublish(tx, id, {
        status: to,
        version,
        decidedBy: to === 'CANCELLED' ? null : caller.userId,
        decidedAt,
        decisionReason: reason,
      });
      await this.audit(tx, caller, `publish.${to.toLowerCase()}`, id, {
        reason,
        after: { status: to, version },
      });
      if (snapshot !== null && version !== null)
        await emitLogisticsEvent(
          tx,
          'logistics.delivery_rates_published.v1',
          { version, publishedAt: decidedAt.toISOString(), rates: snapshot },
          caller.requestId,
        );
      return publishView({
        ...p,
        status: to,
        version,
        decidedBy: to === 'CANCELLED' ? null : caller.userId,
        decidedAt,
        decisionReason: reason,
      });
    });
  }

  approve(caller: Caller, id: string, reason: string | undefined) {
    return this.decide(caller, id, 'PUBLISHED', reason ?? null);
  }

  reject(caller: Caller, id: string, reason: string) {
    return this.decide(caller, id, 'REJECTED', reason);
  }

  cancel(caller: Caller, id: string) {
    return this.decide(caller, id, 'CANCELLED', null);
  }

  // ── Simulator ──

  /** A fee + FarmX cost for one order shape, on the draft or the live version (PDF examples). */
  async simulate(input: SimulateInput) {
    const rates =
      input.source === 'DRAFT'
        ? (await this.draftSnapshot()).rates
        : ((await this.repo.latestPublished())?.snapshot as DeliveryRates | undefined);
    if (rates === undefined)
      throw unprocessable('NOT_PUBLISHED', 'No delivery rates are published yet');
    let km = input.km;
    let lane = null;
    if (input.pinCode !== undefined) {
      lane = await this.repo.lane(input.warehouseId, input.pinCode);
      if (lane === null) throw notFound('Lane');
      km = lane.roadKm;
    }
    if (km === undefined) throw unprocessable('KM_REQUIRED', 'Give a pinCode or km');
    const quote = quoteDelivery(rates, {
      warehouseId: input.warehouseId,
      km,
      normal: { grams: input.normalGrams, estimated: false },
      cold: { grams: input.coldGrams, estimated: false },
      outOfRoutePaise: lane?.outOfRoutePaise ?? 0,
      bulkBuyer: input.bulkBuyer,
    });
    const cost = (code: string | null, grams: number, kind: 'NORMAL' | 'COLD') =>
      code === null ? null : shipmentCost(rates, input.warehouseId, code, km, grams, kind);
    return {
      version: input.source === 'DRAFT' ? null : rates.version,
      lane,
      quote,
      farmxCost: {
        normalPaise: cost(quote.vehicleCode, input.normalGrams, 'NORMAL'),
        coldPaise: cost(quote.coldVehicleCode, input.coldGrams, 'COLD'),
      },
    };
  }
}
