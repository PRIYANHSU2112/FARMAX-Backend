import { NotFoundError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import type { Paging } from '../../middleware/paging.js';
import { istRange } from '../../middleware/range.js';
import { StockBins } from '../stock/index.js';
import { TEMP_ALLOWED } from '../storage/index.js';
import { type BinExceptionType, binState, fillPct } from './floor.rules.js';

const GRID_TTL_MS = 30_000;

type BinFacts = Awaited<ReturnType<Cradle['storageService']['compatBins']>>[number];
type Zone = BinFacts['rack']['zone'];

/** Zone chip of the storage grid (02.88). */
const chipOf = (z: Zone) =>
  z.purpose === 'QUARANTINE'
    ? 'QUARANTINE'
    : z.isSecure
      ? 'RX_CAGE'
      : z.temperatureClass.startsWith('CC')
        ? 'COLD'
        : z.temperatureClass === 'HAZ'
          ? 'HAZARD'
          : 'AMBIENT';

const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp;

/**
 * D-74 W8 storage screens (02.88–02.97): storage grid, bin details / history / capacity, capacity
 * edit and bin exceptions. Occupancy is computed from stock (decision 13); the grid is memoised
 * 30 s per warehouse + filter (`fresh=true` skips it).
 */
export class FloorStorage {
  private readonly memo = new Map<string, { at: number; value: unknown }>();

  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'storageService'
      | 'stockBins'
      | 'stockInbound'
      | 'receivingService'
      | 'stockService'
      | 'stockQueries'
      | 'fulfilmentExceptions'
      | 'floorRepository'
      | 'storageRulesService'
      | 'warehousesService'
      | 'runInTransaction'
      | 'auditService'
    >,
  ) {}

  // ── grid (02.88) ──

  async grid(
    caller: Caller,
    warehouseId: string,
    f: { zoneId?: string; purpose?: string; q?: string; fresh?: boolean },
  ) {
    await this.deps.warehousesService.requireVisible(caller, warehouseId, 'inventory.view');
    const key = JSON.stringify([warehouseId, f.zoneId, f.purpose, f.q?.trim().toUpperCase()]);
    const hit = this.memo.get(key);
    if (f.fresh !== true && hit !== undefined && Date.now() - hit.at < GRID_TTL_MS)
      return hit.value;
    const value = await this.buildGrid(warehouseId, f);
    if (this.memo.size > 500) this.memo.clear();
    this.memo.set(key, { at: Date.now(), value });
    return value;
  }

  private async buildGrid(
    warehouseId: string,
    f: { zoneId?: string; purpose?: string; q?: string },
  ) {
    const d = this.deps;
    const all = await d.storageService.compatBins(warehouseId, null);
    const ids = all.map((b) => b.id);
    const [use, frozen, blocked, alloc] = await Promise.all([
      d.stockBins.useInWarehouse(warehouseId),
      d.stockBins.frozen(ids),
      d.fulfilmentExceptions.openBinIds(ids),
      d.floorRepository.allocations(ids, null),
    ]);
    const held = new Map<string, number>();
    for (const a of alloc) held.set(a.binId, (held.get(a.binId) ?? 0) + a.qty);
    const q = f.q?.trim().toUpperCase();
    let match: ((b: BinFacts) => boolean) | null = null;
    if (q !== undefined && q !== '') {
      const [variants, batches] = await Promise.all([
        d.stockService.searchVariants(q, 50),
        d.stockService.batchIdsByNo(q),
      ]);
      const vs = new Set(variants.map((v) => v.variantId));
      const bs = new Set(batches);
      match = (b) => {
        const u = use.get(b.id);
        return (
          b.code.startsWith(q) ||
          (u?.variants.some((v) => vs.has(v)) ?? false) ||
          (u?.batches.some((x) => bs.has(x)) ?? false)
        );
      };
    }
    const cells = all
      .filter(
        (b) =>
          (f.zoneId === undefined || b.zoneId === f.zoneId) &&
          (f.purpose === undefined || b.rack.zone.purpose === f.purpose),
      )
      .filter((b) => match === null || match(b))
      .map((b) => {
        const u = use.get(b.id) ?? StockBins.EMPTY;
        const fill = fillPct(
          { units: u.units, kg: u.kg, m3: u.m3 },
          { units: b.maxUnits, kg: Number(b.maxWeightKg), m3: Number(b.volumeM3) },
        );
        return {
          b,
          cell: {
            id: b.id,
            code: b.code,
            level: b.level,
            position: b.position,
            binType: b.binType,
            usedUnits: u.units,
            maxUnits: b.maxUnits,
            fillPct: fill,
            state: binState({
              status: b.status,
              zoneStatus: b.rack.zone.status,
              openException: blocked.has(b.id),
              frozen: frozen.has(b.id),
              usedUnits: u.units,
              allocatedUnits: held.get(b.id) ?? 0,
              fillPct: fill,
            }),
          },
        };
      });
    interface Rack {
      id: string;
      code: string;
      bins: (typeof cells)[number]['cell'][];
    }
    const zones = new Map<string, { zone: Zone; racks: Map<string, Rack> }>();
    for (const { b, cell } of cells) {
      const z = zones.get(b.zoneId) ?? { zone: b.rack.zone, racks: new Map<string, Rack>() };
      const r = z.racks.get(b.rackId) ?? { id: b.rackId, code: b.rack.code, bins: [] };
      r.bins.push(cell);
      z.racks.set(b.rackId, r);
      zones.set(b.zoneId, z);
    }
    const states = cells.map((c) => c.cell.state);
    return {
      warehouseId,
      summary: {
        locations: cells.length,
        occupied: states.filter((s) => s === 'OCCUPIED' || s === 'FULL').length,
        available: states.filter((s) => s === 'AVAILABLE').length,
        full: states.filter((s) => s === 'FULL').length,
        reserved: states.filter((s) => s === 'RESERVED').length,
        blocked: states.filter((s) => s === 'BLOCKED').length,
        frozen: states.filter((s) => s === 'FROZEN').length,
      },
      zones: [...zones.values()]
        .sort(
          (a, b) => a.zone.sortOrder - b.zone.sortOrder || a.zone.code.localeCompare(b.zone.code),
        )
        .map(({ zone, racks }) => ({
          id: zone.id,
          code: zone.code,
          name: zone.name,
          chip: chipOf(zone),
          temperatureClass: zone.temperatureClass,
          purpose: zone.purpose,
          racks: [...racks.values()].sort((a, b) => a.code.localeCompare(b.code)),
        })),
      asOf: new Date().toISOString(),
      future: { isometricMap: 'FUTURE (no layout geometry)' },
    };
  }

  // ── bin details / history / capacity (02.92–02.95) ──

  private async mustBin(caller: Caller, binId: string, key = 'inventory.view'): Promise<BinFacts> {
    const facts = (await this.deps.storageService.binFacts([binId])).get(binId);
    if (facts === undefined || !caller.access.can('inventory.view', facts.warehouseId))
      throw new NotFoundError('Bin');
    caller.access.require(key, facts.warehouseId);
    const [b] = await this.deps.storageService.compatBins(facts.warehouseId, [binId]);
    if (b === undefined) throw new NotFoundError('Bin');
    return b;
  }

  async bin(caller: Caller, binId: string) {
    const b = await this.mustBin(caller, binId);
    const [rows, use, frozen, blocked, alloc] = await Promise.all([
      this.deps.stockBins.stock(binId),
      this.deps.stockBins.use([binId]),
      this.deps.stockBins.frozen([binId]),
      this.deps.fulfilmentExceptions.openBinIds([binId]),
      this.deps.floorRepository.allocations([binId], null),
    ]);
    // D-78 C23: the newest consignment each batch came in on (CN / GRN / vendor ASN).
    const cn = await this.deps.stockInbound.latestCnOfBatches(
      b.warehouseId,
      rows.map((r) => r.batchId),
    );
    const asn = await this.deps.receivingService.asnRefs(
      [...cn.values()].flatMap((c) => (c.receivingId === null ? [] : [c.receivingId])),
    );
    const u = use.get(binId) ?? StockBins.EMPTY;
    const fill = fillPct(
      { units: u.units, kg: u.kg, m3: u.m3 },
      { units: b.maxUnits, kg: Number(b.maxWeightKg), m3: Number(b.volumeM3) },
    );
    const z = b.rack.zone;
    return {
      id: b.id,
      code: b.code,
      path: `${z.name} › ${b.rack.code} › ${b.code}`,
      zone: {
        id: z.id,
        code: z.code,
        name: z.name,
        chip: chipOf(z),
        temperatureClass: z.temperatureClass,
      },
      rack: { id: b.rackId, code: b.rack.code },
      binType: b.binType,
      status: b.status,
      level: b.level,
      position: b.position,
      fixedVariantId: b.fixedVariantId,
      minQty: b.minQty,
      maxQty: b.maxQty,
      state: binState({
        status: b.status,
        zoneStatus: z.status,
        openException: blocked.has(binId),
        frozen: frozen.has(binId),
        usedUnits: u.units,
        allocatedUnits: alloc.reduce((s, a) => s + a.qty, 0),
        fillPct: fill,
      }),
      usedUnits: u.units,
      maxUnits: b.maxUnits,
      fillPct: fill,
      openException: blocked.has(binId),
      frozen: frozen.has(binId),
      incoming: alloc.reduce((s, a) => s + a.qty, 0),
      stock: rows.map((r) => {
        const onHold = r.qcHold + r.quarantined + r.damaged + r.expired;
        const src = cn.get(r.batchId);
        return {
          cnNo: src?.cnNo ?? null,
          grnNo: src?.grnNo ?? null,
          asnNo: src?.receivingId == null ? null : (asn.get(src.receivingId) ?? null),
          positionId: r.positionId,
          product: { variantId: r.variantId, sku: r.sku, name: r.name },
          batch: {
            id: r.batchId,
            batchNo: r.batchNo,
            expiry: r.expiryDate?.toISOString().slice(0, 10) ?? null,
          },
          ownerType: r.ownerType,
          qty: {
            total:
              r.qcHold +
              r.available +
              r.reserved +
              r.picked +
              r.packed +
              r.quarantined +
              r.damaged +
              r.expired +
              r.returned,
            available: r.available,
            reserved: r.reserved + r.picked + r.packed,
            qcHold: r.qcHold,
            quarantined: r.quarantined,
            damaged: r.damaged,
            expired: r.expired,
            returned: r.returned,
          },
          quality:
            onHold === 0
              ? { status: 'RELEASED', label: 'Released' }
              : r.available + r.reserved > 0
                ? { status: 'PARTIALLY_HELD', label: 'Partly on hold' }
                : { status: 'ON_HOLD', label: 'On hold' },
          receivedAt: r.receivedAt.toISOString(),
        };
      }),
    };
  }

  async history(caller: Caller, binId: string, f: { from?: string; to?: string } & Paging) {
    const b = await this.mustBin(caller, binId);
    istRange(f.from, f.to, true);
    const warehouseId = b.warehouseId;
    return this.deps.stockQueries.movements(
      caller,
      {
        warehouseId,
        binId,
        ...(f.from === undefined ? {} : { from: f.from }),
        ...(f.to === undefined ? {} : { to: f.to }),
      },
      {
        limit: f.limit,
        ...(f.cursor === undefined ? {} : { cursor: f.cursor }),
        ...(f.page === undefined ? {} : { page: f.page }),
      },
    );
  }

  async capacity(caller: Caller, binId: string) {
    const b = await this.mustBin(caller, binId);
    const warehouseId = b.warehouseId;
    const [use, alloc, rules] = await Promise.all([
      this.deps.stockBins.use([binId]),
      this.deps.floorRepository.allocations([binId], null),
      this.deps.storageRulesService.activeRules(warehouseId),
    ]);
    const u = use.get(binId) ?? StockBins.EMPTY;
    const held = alloc.reduce((s, a) => s + a.qty, 0);
    const maxKg = Number(b.maxWeightKg);
    const maxM3 = Number(b.volumeM3);
    const z = b.rack.zone;
    const allowedTemps = Object.entries(TEMP_ALLOWED)
      .filter(([, zonesOk]) => zonesOk.includes(z.temperatureClass))
      .map(([cls]) => cls);
    return {
      binId,
      code: b.code,
      version: b.version,
      units: {
        max: b.maxUnits,
        used: u.units,
        incoming: held,
        free: b.maxUnits === null ? null : b.maxUnits - u.units - held,
      },
      weightKg: { max: maxKg, used: round(u.kg, 2), free: round(maxKg - u.kg, 2) },
      volumeM3: { max: maxM3, used: round(u.m3, 3), free: round(maxM3 - u.m3, 3) },
      capacityKnownPct:
        u.units === 0 ? 100 : Math.round((1 - Math.max(u.unknownKg, u.unknownM3) / u.units) * 100),
      fillPct: fillPct(
        { units: u.units, kg: u.kg, m3: u.m3 },
        { units: b.maxUnits, kg: maxKg, m3: maxM3 },
      ),
      allowed: {
        temperatureClasses: allowedTemps,
        categoryIds: z.productCategoryIds,
        secure: z.isSecure,
        foodGrade: z.isFoodGrade,
        purpose: z.purpose,
        binType: b.binType,
        fixedVariantId: b.fixedVariantId,
      },
      blockedBy: rules
        .filter((r) => r.allowedZoneId !== null && r.allowedZoneId !== z.id)
        .map((r) => ({ type: r.type, categoryIds: r.subjectCategoryIds })),
    };
  }

  async setCapacity(
    caller: Caller,
    binId: string,
    input: {
      maxUnits?: number | null;
      maxWeightKg?: number;
      volumeM3?: number;
      expectedVersion: number;
    },
  ) {
    const b = await this.mustBin(caller, binId, 'warehouse.configure');
    await this.deps.storageService.setCapacity(caller, b.warehouseId, binId, input);
    this.memo.clear();
    return this.capacity(caller, binId);
  }

  // ── bin exceptions (02.90 / 02.91) ──

  async raiseException(
    caller: Caller,
    binId: string,
    input: { type: BinExceptionType; note: string; mediaIds?: string[] },
  ) {
    const b = await this.mustBin(caller, binId, 'inventory.exception_raise');
    const warehouseId = b.warehouseId;
    const ex = await this.deps.runInTransaction(async (tx) => {
      const row = await this.deps.fulfilmentExceptions.raise(tx, {
        type: `BIN_${input.type}`,
        severity: input.type === 'TEMPERATURE' ? 'HIGH' : 'MEDIUM',
        warehouseId,
        binId,
        reportedLocation: b.code,
        title: `Bin ${b.code}: ${input.type.toLowerCase()} issue`,
        diagnostic: { note: input.note, mediaIds: input.mediaIds ?? [] },
        dedupeKey: `bin:${binId}:${input.type}`,
        reportedBy: caller.userId,
      });
      await this.deps.auditService.record(
        tx,
        { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
        {
          action: 'bin.exception_raised',
          targetType: 'bin',
          targetId: binId,
          after: { exNo: row.exNo, type: row.type },
          reason: input.note,
        },
      );
      return row;
    });
    this.memo.clear();
    return {
      id: ex.id,
      exNo: ex.exNo,
      type: ex.type,
      status: ex.status,
      severity: ex.severity,
      binId,
      binCode: b.code,
      blocksAllocation: true,
      resolveWith: 'POST /fulfilment/exceptions/{id}/resolve',
    };
  }
}
