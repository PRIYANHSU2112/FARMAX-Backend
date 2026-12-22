import { isSuperAdmin } from '@farmx/common/auth';
import {
  AppError,
  ConflictError,
  ErrorCode,
  ForbiddenError,
  NotFoundError,
} from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { type Paging, decodeCursor, toPageResult } from '../../middleware/paging.js';
import type { AlertCandidate, AlertSource } from '../dashboard/index.js';
import type {
  MaterialRequestRow,
  MaterialRow,
  PackageRow,
  StationRow,
} from './fulfilment.packing.repository.js';
import { materialNeeds, materialStatus } from './fulfilment.packing.rules.js';

const num = (d: { toString(): string } | null): number | null =>
  d === null ? null : Number(d.toString());
const fix = (n: number | null | undefined, digits: number) =>
  n === null || n === undefined ? n : n.toFixed(digits);
const invalid = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...extra } });
const changed = (what: string) =>
  new ConflictError(`The ${what} changed`, { details: { reason: 'VERSION_CONFLICT' } });

type Kit = { materialId: string; qty: number }[];
type PackageType = 'BAG' | 'BOX' | 'PALLET' | 'DRUM' | 'CAN' | 'CASK' | 'TANK';

export interface MaterialInput {
  code?: string;
  name?: string;
  kind?: 'CONTAINER' | 'CONSUMABLE';
  packageType?: PackageType | null;
  lengthCm?: number | null;
  widthCm?: number | null;
  heightCm?: number | null;
  maxKg?: number | null;
  tareKg?: number | null;
  coldCapable?: boolean;
  kit?: Kit;
  uom?: string;
  note?: string | null;
  active?: boolean;
}

/**
 * D-75 packing setup (06.07, 06.31–06.33): packing stations, the packing material master
 * (containers + their consumable kits), stock per warehouse with an append-only ledger, and
 * restock requests (requester → another supervisor approves → received into stock).
 */
export class FulfilmentPackingSetup {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentPackingRepository'
      | 'fulfilmentQueries'
      | 'stockService'
      | 'auditService'
      | 'authClient'
      | 'runInTransaction'
    >,
  ) {}

  private get repo() {
    return this.deps.fulfilmentPackingRepository;
  }

  // ── stations ──

  async stations(caller: Caller, q: { warehouseId?: string; active?: boolean }) {
    const scope = this.deps.fulfilmentQueries.scope(caller, q.warehouseId);
    const rows = await this.repo.stations(scope, q);
    const [load, packers] = await Promise.all([
      this.repo.stationLoad(rows.map((r) => r.id)),
      this.repo.stationPackers(rows.map((r) => r.id)),
    ]);
    const names = await this.deps.authClient
      .contacts([...new Set(packers.values())])
      .catch(() => new Map<string, { fullName: string | null }>());
    return {
      items: rows.map((r) => {
        const packer = packers.get(r.id);
        const packing = load.get(r.id) ?? 0;
        return {
          ...this.stationView(r, packing),
          state: packing > 0 ? 'ACTIVE' : 'IDLE',
          currentPacker:
            packer === undefined ? null : { id: packer, name: names.get(packer)?.fullName ?? null },
        };
      }),
    };
  }

  async createStation(
    caller: Caller,
    input: {
      warehouseId: string;
      code: string;
      name: string;
      coldCapable?: boolean;
      note?: string | null;
    },
  ) {
    caller.access.require('warehouse.configure', input.warehouseId);
    const row = await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.createStation(tx, {
        warehouseId: input.warehouseId,
        code: input.code.trim().toUpperCase(),
        name: input.name.trim(),
        coldCapable: input.coldCapable ?? false,
        note: input.note ?? null,
        createdBy: caller.userId,
      });
      await this.audit(tx, caller, 'fulfilment.pack_station_created', 'pack_station', r.id, {
        code: r.code,
        name: r.name,
      });
      return r;
    });
    return this.stationView(row, 0);
  }

  async patchStation(
    caller: Caller,
    id: string,
    input: {
      name?: string;
      coldCapable?: boolean;
      active?: boolean;
      note?: string | null;
      expectedVersion: number;
    },
  ) {
    const s0 = await this.repo.station(id);
    if (s0 === null) throw new NotFoundError('Packing station');
    caller.access.require('warehouse.configure', s0.warehouseId);
    const row = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lockStation(tx, id);
      if (cur === null) throw new NotFoundError('Packing station');
      if (cur.version !== input.expectedVersion) throw changed('station');
      const r = await this.repo.updateStation(tx, id, {
        ...(input.name === undefined ? {} : { name: input.name.trim() }),
        ...(input.coldCapable === undefined ? {} : { coldCapable: input.coldCapable }),
        ...(input.active === undefined ? {} : { active: input.active }),
        ...(input.note === undefined ? {} : { note: input.note }),
      });
      await this.audit(tx, caller, 'fulfilment.pack_station_updated', 'pack_station', r.id, {
        code: r.code,
        active: r.active,
      });
      return r;
    });
    return this.stationView(row, (await this.repo.stationLoad([id])).get(id) ?? 0);
  }

  private stationView(r: StationRow, packing: number) {
    return {
      id: r.id,
      warehouseId: r.warehouseId,
      code: r.code,
      name: r.name,
      coldCapable: r.coldCapable,
      active: r.active,
      note: r.note,
      packing,
      version: r.version,
    };
  }

  // ── materials (one master for all warehouses) ──

  async materials(q: { kind?: 'CONTAINER' | 'CONSUMABLE'; active?: boolean }) {
    const rows = await this.repo.materials(q);
    const names = new Map(rows.map((m) => [m.id, m]));
    return { items: rows.map((m) => this.materialView(m, names)) };
  }

  async createMaterial(
    caller: Caller,
    input: MaterialInput & { code: string; name: string; kind: 'CONTAINER' | 'CONSUMABLE' },
  ) {
    this.requireMaster(caller);
    const row = await this.deps.runInTransaction(async (tx) => {
      const kit = await this.checkKit(tx, null, input.kind, input.kit ?? []);
      if (input.kind === 'CONTAINER' && input.packageType == null)
        throw invalid('PACKAGE_TYPE_REQUIRED', 'A container needs a package type');
      const r = await this.repo.createMaterial(tx, {
        code: input.code.trim().toUpperCase(),
        name: input.name.trim(),
        kind: input.kind,
        packageType: input.kind === 'CONTAINER' ? (input.packageType ?? null) : null,
        lengthCm: fix(input.lengthCm, 1) ?? null,
        widthCm: fix(input.widthCm, 1) ?? null,
        heightCm: fix(input.heightCm, 1) ?? null,
        maxKg: fix(input.maxKg, 3) ?? null,
        tareKg: fix(input.tareKg, 3) ?? null,
        coldCapable: input.coldCapable ?? false,
        kit,
        uom: input.uom ?? 'EA',
        note: input.note ?? null,
        createdBy: caller.userId,
      });
      await this.audit(tx, caller, 'fulfilment.pack_material_created', 'pack_material', r.id, {
        code: r.code,
        kind: r.kind,
      });
      return r;
    });
    return this.materialView(
      row,
      new Map(
        (await this.repo.materialsByIds(this.kitOf(row).map((k) => k.materialId))).map((m) => [
          m.id,
          m,
        ]),
      ),
    );
  }

  async patchMaterial(
    caller: Caller,
    id: string,
    input: MaterialInput & { expectedVersion: number },
  ) {
    this.requireMaster(caller);
    const row = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lockMaterial(tx, id);
      if (cur === null) throw new NotFoundError('Packing material');
      if (cur.version !== input.expectedVersion) throw changed('material');
      const kit =
        input.kit === undefined ? undefined : await this.checkKit(tx, id, cur.kind, input.kit);
      const r = await this.repo.updateMaterial(tx, id, {
        ...(input.name === undefined ? {} : { name: input.name.trim() }),
        ...(input.packageType === undefined || cur.kind !== 'CONTAINER'
          ? {}
          : { packageType: input.packageType }),
        ...(input.lengthCm === undefined ? {} : { lengthCm: fix(input.lengthCm, 1) }),
        ...(input.widthCm === undefined ? {} : { widthCm: fix(input.widthCm, 1) }),
        ...(input.heightCm === undefined ? {} : { heightCm: fix(input.heightCm, 1) }),
        ...(input.maxKg === undefined ? {} : { maxKg: fix(input.maxKg, 3) }),
        ...(input.tareKg === undefined ? {} : { tareKg: fix(input.tareKg, 3) }),
        ...(input.coldCapable === undefined ? {} : { coldCapable: input.coldCapable }),
        ...(kit === undefined ? {} : { kit }),
        ...(input.uom === undefined ? {} : { uom: input.uom }),
        ...(input.note === undefined ? {} : { note: input.note }),
        ...(input.active === undefined ? {} : { active: input.active }),
      });
      await this.audit(tx, caller, 'fulfilment.pack_material_updated', 'pack_material', r.id, {
        code: r.code,
        active: r.active,
      });
      return r;
    });
    return this.materialView(
      row,
      new Map(
        (await this.repo.materialsByIds(this.kitOf(row).map((k) => k.materialId))).map((m) => [
          m.id,
          m,
        ]),
      ),
    );
  }

  /** The master serves every warehouse: changing it needs `warehouse.configure` held globally. */
  private requireMaster(caller: Caller) {
    if (!caller.access.isGlobal('warehouse.configure'))
      throw new ForbiddenError(
        'Packing materials are changed centrally (warehouse.configure, all warehouses)',
      );
  }

  /** A kit lists active consumables (never a container, never itself), each once. */
  private async checkKit(
    tx: Tx,
    selfId: string | null,
    kind: 'CONTAINER' | 'CONSUMABLE',
    kit: Kit,
  ): Promise<Kit> {
    if (kit.length === 0) return [];
    if (kind !== 'CONTAINER') throw invalid('KIT_NOT_ALLOWED', 'Only a container has a kit');
    const found = new Map(
      (
        await this.repo.materialsByIds(
          kit.map((k) => k.materialId),
          tx,
        )
      ).map((m) => [m.id, m]),
    );
    for (const k of kit) {
      const m = found.get(k.materialId);
      if (k.materialId === selfId || m?.kind !== 'CONSUMABLE')
        throw invalid('KIT_INVALID', 'A kit holds consumables only', { materialId: k.materialId });
    }
    return kit.map((k) => ({ materialId: k.materialId, qty: k.qty }));
  }

  kitOf(m: MaterialRow): Kit {
    return Array.isArray(m.kit) ? (m.kit as Kit) : [];
  }

  private kitOfId(rows: Map<string, MaterialRow>, id: string): Kit {
    const m = rows.get(id);
    return m === undefined ? [] : this.kitOf(m);
  }

  private materialView(m: MaterialRow, all: Map<string, MaterialRow>) {
    return {
      id: m.id,
      code: m.code,
      name: m.name,
      kind: m.kind,
      packageType: m.packageType,
      lengthCm: num(m.lengthCm),
      widthCm: num(m.widthCm),
      heightCm: num(m.heightCm),
      maxKg: num(m.maxKg),
      tareKg: num(m.tareKg),
      coldCapable: m.coldCapable,
      kit: this.kitOf(m).map((k) => ({
        materialId: k.materialId,
        code: all.get(k.materialId)?.code ?? null,
        name: all.get(k.materialId)?.name ?? null,
        qty: k.qty,
      })),
      uom: m.uom,
      note: m.note,
      active: m.active,
      version: m.version,
    };
  }

  // ── stock ──

  /** 06.32 every active material at one warehouse: on hand, minimum, status, live request. */
  async stock(caller: Caller, q: { warehouseId: string; kind?: 'CONTAINER' | 'CONSUMABLE' }) {
    caller.access.require('fulfilment.view', q.warehouseId);
    const [materials, stock, live] = await Promise.all([
      this.repo.materials({ active: true, ...(q.kind === undefined ? {} : { kind: q.kind }) }),
      this.repo.stock(q.warehouseId),
      this.repo.liveRequests(q.warehouseId),
    ]);
    const st = new Map(stock.map((r) => [r.materialId, r]));
    const rq = new Map(live.map((r) => [r.materialId, r]));
    return {
      warehouseId: q.warehouseId,
      items: materials.map((m) => {
        const s = st.get(m.id);
        const onHand = s?.onHand ?? 0;
        const minStock = s?.minStock ?? 0;
        const reorderQty = s?.reorderQty ?? 0;
        const r = rq.get(m.id);
        return {
          materialId: m.id,
          warehouseId: q.warehouseId,
          code: m.code,
          name: m.name,
          kind: m.kind,
          uom: m.uom,
          onHand,
          minStock,
          reorderQty,
          status: materialStatus(onHand, minStock),
          suggestedQty: Math.max(reorderQty, minStock * 2 - onHand, 0),
          openRequest:
            r === undefined
              ? null
              : { id: r.id, requestNo: r.requestNo, status: r.status, qty: r.qty },
        };
      }),
    };
  }

  async setLimits(
    caller: Caller,
    materialId: string,
    input: { warehouseId: string; minStock?: number; reorderQty?: number },
  ) {
    caller.access.require('warehouse.configure', input.warehouseId);
    const [m] = await this.repo.materialsByIds([materialId]);
    if (m === undefined) throw new NotFoundError('Packing material');
    const r = await this.repo.setLimits(input.warehouseId, materialId, input);
    return {
      materialId,
      warehouseId: r.warehouseId,
      onHand: r.onHand,
      minStock: r.minStock,
      reorderQty: r.reorderQty,
      status: materialStatus(r.onHand, r.minStock),
    };
  }

  /** 06.31 what some packages use (containers + kits) against the stock now. */
  async requirements(warehouseId: string, packages: readonly { materialId: string }[]) {
    const containers = new Map(
      (await this.repo.materialsByIds(packages.map((p) => p.materialId))).map((m) => [m.id, m]),
    );
    const need = materialNeeds(packages, (id) => this.kitOfId(containers, id));
    const [materials, stock] = await Promise.all([
      this.repo.materialsByIds([...need.keys()]),
      this.repo.stock(warehouseId, [...need.keys()]),
    ]);
    const m = new Map(materials.map((x) => [x.id, x]));
    const st = new Map(stock.map((x) => [x.materialId, x]));
    return [...need.entries()].map(([id, required]) => {
      const available = st.get(id)?.onHand ?? 0;
      const minStock = st.get(id)?.minStock ?? 0;
      return {
        materialId: id,
        code: m.get(id)?.code ?? null,
        name: m.get(id)?.name ?? id,
        required,
        available,
        minStock,
        after: available - required,
      };
    });
  }

  /**
   * Pack complete: the packages' containers and kits leave stock (rows locked in id order; stock
   * may go below zero — the PACK_MATERIAL alert asks for a restock). One ledger row per material.
   */
  async consumeInTx(
    tx: Tx,
    userId: string,
    s: { id: string; warehouseId: string },
    pkgs: readonly PackageRow[],
  ) {
    const used = pkgs.flatMap((p) => (p.materialId === null ? [] : [{ materialId: p.materialId }]));
    if (pkgs.length > 0)
      await this.repo.markConsumed(
        tx,
        pkgs.map((p) => p.id),
        new Date(),
      );
    if (used.length === 0) return;
    const containers = new Map(
      (
        await this.repo.materialsByIds(
          used.map((u) => u.materialId),
          tx,
        )
      ).map((m) => [m.id, m]),
    );
    const need = materialNeeds(used, (id) => this.kitOfId(containers, id));
    const stock = await this.repo.lockStock(tx, s.warehouseId, [...need.keys()]);
    const moves = [];
    for (const [materialId, qty] of [...need.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const after = (stock.get(materialId)?.onHand ?? 0) - qty;
      await this.repo.setOnHand(tx, s.warehouseId, materialId, after);
      moves.push({
        warehouseId: s.warehouseId,
        materialId,
        type: 'CONSUME' as const,
        qty: -qty,
        balance: after,
        shipmentId: s.id,
        userId,
      });
    }
    await this.repo.addMoves(tx, moves);
  }

  // ── 06.33 restock requests ──

  async requests(
    caller: Caller,
    q: { warehouseId?: string; status?: string; materialId?: string } & Paging,
  ) {
    const scope = this.deps.fulfilmentQueries.scope(caller, q.warehouseId);
    const rows = await this.repo.requests(scope, {
      ...q,
      after: decodeCursor(q.cursor) as [string, string] | null,
      limit: q.limit,
    });
    const page = toPageResult(rows, q, (r) => [r.createdAt.toISOString(), r.id]);
    return { ...page, items: await this.requestViews(page.items) };
  }

  async createRequest(
    caller: Caller,
    input: { warehouseId: string; materialId: string; qty: number; note?: string | null },
  ) {
    caller.access.require('inventory.restock_request', input.warehouseId);
    const [m] = await this.repo.materialsByIds([input.materialId]);
    if (m?.active !== true) throw invalid('MATERIAL_INVALID', 'Choose an active packing material');
    const row = await this.deps.runInTransaction(async (tx) => {
      await this.repo.lockStock(tx, input.warehouseId, [input.materialId]);
      const live = await this.repo.liveRequest(tx, input.warehouseId, input.materialId);
      if (live !== null)
        throw new ConflictError(`${live.requestNo} is already ${live.status.toLowerCase()}`, {
          details: { reason: 'RESTOCK_OPEN', requestId: live.id, requestNo: live.requestNo },
        });
      const r = await this.repo.createRequest(tx, {
        requestNo: await this.deps.stockService.nextDocNo(tx, 'RQ'),
        warehouseId: input.warehouseId,
        materialId: input.materialId,
        qty: input.qty,
        note: input.note ?? null,
        requestedBy: caller.userId,
      });
      await this.audit(
        tx,
        caller,
        'fulfilment.pack_material_requested',
        'pack_material_request',
        r.id,
        { requestNo: r.requestNo, materialId: r.materialId, qty: r.qty },
      );
      return r;
    });
    const [v] = await this.requestViews([row]);
    return v;
  }

  /** OPEN → APPROVED by a supervisor who is not the requester. */
  async approve(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; note?: string | null },
  ) {
    return this.decide(caller, id, input.expectedVersion, ['OPEN'], true, (r) => ({
      status: 'APPROVED',
      decidedBy: caller.userId,
      decidedAt: new Date(),
      decisionNote: input.note ?? null,
      notice: { title: `Restock ${r.requestNo} approved`, body: `${String(r.qty)} to receive` },
      action: 'fulfilment.pack_material_approved',
      reason: input.note ?? null,
    }));
  }

  async reject(caller: Caller, id: string, input: { expectedVersion: number; reason: string }) {
    return this.decide(caller, id, input.expectedVersion, ['OPEN'], true, (r) => ({
      status: 'REJECTED',
      decidedBy: caller.userId,
      decidedAt: new Date(),
      decisionNote: input.reason,
      notice: { title: `Restock ${r.requestNo} rejected`, body: input.reason },
      action: 'fulfilment.pack_material_rejected',
      reason: input.reason,
    }));
  }

  /** The requester (or a supervisor) withdraws an OPEN / APPROVED request. */
  async cancel(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; note?: string | null },
  ) {
    return this.decide(caller, id, input.expectedVersion, ['OPEN', 'APPROVED'], false, () => ({
      status: 'CANCELLED',
      decisionNote: input.note ?? null,
      notice: null,
      action: 'fulfilment.pack_material_cancelled',
      reason: input.note ?? null,
    }));
  }

  /** APPROVED → RECEIVED: the received quantity goes into stock (+ ledger row) in the same tx. */
  async receive(
    caller: Caller,
    id: string,
    input: { expectedVersion: number; receivedQty?: number },
  ) {
    const r0 = await this.repo.request(id);
    if (r0 === null) throw new NotFoundError('Restock request');
    caller.access.require('fulfilment.supervise', r0.warehouseId);
    const row = await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockRequest(tx, id);
      if (r === null) throw new NotFoundError('Restock request');
      if (r.version !== input.expectedVersion) throw changed('request');
      if (r.status !== 'APPROVED')
        throw new ConflictError(`The request is ${r.status}`, {
          details: { reason: 'INVALID_STATE' },
        });
      const qty = input.receivedQty ?? r.qty;
      const stock = await this.repo.lockStock(tx, r.warehouseId, [r.materialId]);
      const after = (stock.get(r.materialId)?.onHand ?? 0) + qty;
      await this.repo.setOnHand(tx, r.warehouseId, r.materialId, after);
      await this.repo.addMoves(tx, [
        {
          warehouseId: r.warehouseId,
          materialId: r.materialId,
          type: 'RECEIVE',
          qty,
          balance: after,
          requestId: r.id,
          userId: caller.userId,
        },
      ]);
      const done = await this.repo.updateRequest(tx, r.id, {
        status: 'RECEIVED',
        receivedQty: qty,
        receivedBy: caller.userId,
        receivedAt: new Date(),
      });
      await this.audit(
        tx,
        caller,
        'fulfilment.pack_material_received',
        'pack_material_request',
        r.id,
        { requestNo: r.requestNo, qty, onHand: after },
      );
      await this.notice(
        tx,
        done,
        `Restock ${r.requestNo} received`,
        `${String(qty)} added, ${String(after)} on hand`,
      );
      return done;
    });
    const [v] = await this.requestViews([row]);
    return v;
  }

  private async decide(
    caller: Caller,
    id: string,
    expectedVersion: number,
    from: readonly string[],
    supervise: boolean,
    next: (r: MaterialRequestRow) => {
      status: 'APPROVED' | 'REJECTED' | 'CANCELLED';
      decidedBy?: string;
      decidedAt?: Date;
      decisionNote: string | null;
      notice: { title: string; body: string } | null;
      action: string;
      reason: string | null;
    },
  ) {
    const r0 = await this.repo.request(id);
    if (r0 === null) throw new NotFoundError('Restock request');
    const own = r0.requestedBy === caller.userId;
    if (supervise || !own) caller.access.require('fulfilment.supervise', r0.warehouseId);
    else caller.access.require('inventory.restock_request', r0.warehouseId);
    const row = await this.deps.runInTransaction(async (tx) => {
      const r = await this.repo.lockRequest(tx, id);
      if (r === null) throw new NotFoundError('Restock request');
      if (r.version !== expectedVersion) throw changed('request');
      if (!from.includes(r.status))
        throw new ConflictError(`The request is ${r.status}`, {
          details: { reason: 'INVALID_STATE' },
        });
      if (supervise && r.requestedBy === caller.userId && !isSuperAdmin(caller))
        throw new ConflictError('Another supervisor must decide your request', {
          details: { reason: 'SAME_USER' },
        });
      const n = next(r);
      const done = await this.repo.updateRequest(tx, r.id, {
        status: n.status,
        ...(n.decidedBy === undefined
          ? {}
          : { decidedBy: n.decidedBy, decidedAt: n.decidedAt ?? new Date() }),
        decisionNote: n.decisionNote,
      });
      await this.audit(
        tx,
        caller,
        n.action,
        'pack_material_request',
        r.id,
        { requestNo: r.requestNo, status: n.status },
        n.reason,
      );
      if (n.notice !== null) await this.notice(tx, done, n.notice.title, n.notice.body);
      return done;
    });
    const [v] = await this.requestViews([row]);
    return v;
  }

  private async requestViews(rows: readonly MaterialRequestRow[]) {
    if (rows.length === 0) return [];
    const [materials, names] = await Promise.all([
      this.repo.materialsByIds(rows.map((r) => r.materialId)),
      this.deps.authClient
        .contacts(
          rows.flatMap((r) =>
            [r.requestedBy, r.decidedBy, r.receivedBy].filter((u): u is string => u !== null),
          ),
        )
        .catch(() => new Map<string, { fullName: string | null }>()),
    ]);
    const m = new Map(materials.map((x) => [x.id, x]));
    const who = (u: string | null) =>
      u === null ? null : { userId: u, name: names.get(u)?.fullName ?? null };
    return rows.map((r) => ({
      id: r.id,
      requestNo: r.requestNo,
      warehouseId: r.warehouseId,
      material: {
        id: r.materialId,
        code: m.get(r.materialId)?.code ?? null,
        name: m.get(r.materialId)?.name ?? null,
        uom: m.get(r.materialId)?.uom ?? null,
      },
      qty: r.qty,
      receivedQty: r.receivedQty,
      status: r.status,
      note: r.note,
      requestedBy: who(r.requestedBy),
      decidedBy: who(r.decidedBy),
      decidedAt: r.decidedAt,
      decisionNote: r.decisionNote,
      receivedBy: who(r.receivedBy),
      receivedAt: r.receivedAt,
      version: r.version,
      createdAt: r.createdAt,
    }));
  }

  // ── alerts ──

  /** PACK_MATERIAL alerts: at / below the minimum (MEDIUM) or below zero (HIGH → notified). */
  alertSources(): AlertSource[] {
    return [
      {
        types: ['PACK_MATERIAL'],
        candidates: async () =>
          (await this.repo.lowStock(2_000)).map((r): AlertCandidate => ({
            warehouseId: r.warehouseId,
            type: 'PACK_MATERIAL',
            severity: r.onHand < 0 ? 'HIGH' : 'MEDIUM',
            dedupeKey: `PACK_MATERIAL:${r.warehouseId}:${r.materialId}`,
            subject: { kind: 'PACK_MATERIAL', id: r.materialId, label: r.name },
            detail:
              r.onHand < 0
                ? `${String(r.onHand)} on hand (used beyond stock)`
                : `${String(r.onHand)} on hand, minimum ${String(r.minStock)}`,
            action: { label: 'Request restock', kind: 'PACK_MATERIAL', refId: r.materialId },
          })),
      },
    ];
  }

  private async notice(tx: Tx, r: MaterialRequestRow, title: string, body: string) {
    await emitWarehouseEvent(
      tx,
      'warehouse.user_notice.v1',
      {
        userId: r.requestedBy,
        warehouseId: r.warehouseId,
        kind: 'RESTOCK',
        refNo: r.requestNo,
        title,
        body,
        deepLink: '/picking/pack-material-requests',
      },
      r.id,
    );
  }

  private async audit(
    tx: Tx,
    caller: Caller,
    action: string,
    targetType: 'pack_station' | 'pack_material' | 'pack_material_request',
    targetId: string,
    after: Record<string, unknown>,
    reason: string | null = null,
  ) {
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      { action, targetType, targetId, after, reason },
    );
  }
}
