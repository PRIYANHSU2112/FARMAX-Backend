import { AppError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { type BinUse, StockBins } from '../stock/index.js';
import {
  type CompatBin,
  type CompatItem,
  type CompatResult,
  type CompatRule,
  checkBin,
  compatFailure,
  unitM3,
} from '../storage/index.js';
import { fillPct } from './floor.rules.js';

type BinFacts = Awaited<ReturnType<Cradle['storageService']['compatBins']>>[number];

export interface CheckedBin {
  row: BinFacts;
  compat: CompatBin;
  result: CompatResult;
  use: BinUse;
  /** Units held by other open tasks. */
  allocated: number;
  fillPctAfter: number | null;
  zoneCategoryIds: readonly string[];
}

export interface CompatInput {
  warehouseId: string;
  variantId: string;
  batchId: string;
  qty: number;
  intent: 'STORE' | 'QUARANTINE';
  /** null = every bin of the warehouse (suggest / other bins). */
  binIds: readonly string[] | null;
  /** The task whose own allocation is not counted against it. */
  exceptTaskId?: string | null;
}

const SEGREGATING = new Set(['SEGREGATION', 'INCOMPATIBLE']);

/**
 * D-74 W8: loads every fact the shared validator (`checkBin`) needs in batched reads (bins +
 * zones, computed bin use, open allocations, freezes, open bin exceptions, enforced storage
 * rules) and checks the bins. Used by put-away, replenishment, bin transfer, `POST /stock/moves`.
 */
export class FloorCompat {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'storageService'
      | 'stockBins'
      | 'stockService'
      | 'fulfilmentExceptions'
      | 'storageRulesService'
      | 'floorRepository'
    >,
  ) {}

  async item(
    variantId: string,
    qty: number,
    intent: CompatItem['intent'],
    tx?: Tx,
  ): Promise<CompatItem> {
    const [v] = await this.deps.stockService.variantRows([variantId], tx);
    if (v === undefined) throw new NotFoundError('SKU');
    return {
      variantId,
      temperatureClass: v.temperatureClass,
      categoryPath: v.categoryPath,
      drugSchedule: v.drugSchedule,
      hazardClass: v.hazardClass,
      weightGrams: v.weightGrams,
      unitM3: unitM3(v.lengthMm, v.widthMm, v.heightMm),
      qty,
      intent,
    };
  }

  async check(
    i: CompatInput,
    tx?: Tx,
  ): Promise<{ item: CompatItem; bins: CheckedBin[]; rules: CompatRule[] }> {
    const d = this.deps;
    // Rejected / damaged stock goes to a quarantine bin only when the warehouse has one (plan §5).
    const intent =
      i.intent === 'QUARANTINE' && !(await d.storageService.hasQuarantineBins(i.warehouseId, tx))
        ? 'STORE'
        : i.intent;
    const [item, rows, rules] = await Promise.all([
      this.item(i.variantId, i.qty, intent, tx),
      d.storageService.compatBins(i.warehouseId, i.binIds, tx),
      d.storageRulesService.activeRules(i.warehouseId),
    ]);
    if (rows.length === 0) return { item, bins: [], rules };
    const ids = rows.map((b) => b.id);
    // Segregation needs what each candidate's zone already holds (only when such rules exist).
    const zoneIds = new Set(rows.map((b) => b.zoneId));
    const zoneBins = rules.some((r) => SEGREGATING.has(r.type))
      ? (i.binIds === null
          ? rows
          : await d.storageService.compatBins(i.warehouseId, null, tx)
        ).filter((b) => zoneIds.has(b.zoneId))
      : [];
    const [use, frozen, blocked, alloc, cats] = await Promise.all([
      d.stockBins.use(ids, tx),
      d.stockBins.frozen(ids, tx),
      d.fulfilmentExceptions.openBinIds(ids, tx),
      d.floorRepository.allocations(ids, i.exceptTaskId ?? null, tx),
      d.stockBins.categories(
        zoneBins.map((b) => b.id),
        tx,
      ),
    ]);
    const zoneCats = new Map<string, Set<string>>();
    for (const b of zoneBins) {
      const set = zoneCats.get(b.zoneId) ?? new Set<string>();
      for (const c of cats.get(b.id) ?? []) set.add(c);
      zoneCats.set(b.zoneId, set);
    }
    const allocVariants = [...new Set(alloc.map((a) => a.variantId))];
    const facts = new Map(
      (allocVariants.length === 0 ? [] : await d.stockService.variantRows(allocVariants, tx)).map(
        (v) => [v.variantId, v],
      ),
    );
    const held = new Map<string, { units: number; kg: number; m3: number }>();
    for (const a of alloc) {
      const v = facts.get(a.variantId);
      const h = held.get(a.binId) ?? { units: 0, kg: 0, m3: 0 };
      h.units += a.qty;
      h.kg += (a.qty * (v?.weightGrams ?? 0)) / 1000;
      h.m3 += a.qty * (unitM3(v?.lengthMm ?? null, v?.widthMm ?? null, v?.heightMm ?? null) ?? 0);
      held.set(a.binId, h);
    }
    const bins = rows.map((row): CheckedBin => {
      const u = use.get(row.id) ?? StockBins.EMPTY;
      const h = held.get(row.id) ?? { units: 0, kg: 0, m3: 0 };
      const z = row.rack.zone;
      const compat: CompatBin = {
        id: row.id,
        code: row.code,
        status: row.status,
        binType: row.binType,
        fixedVariantId: row.fixedVariantId,
        maxUnits: row.maxUnits,
        maxWeightKg: Number(row.maxWeightKg),
        volumeM3: Number(row.volumeM3),
        zone: {
          id: z.id,
          status: z.status,
          temperatureClass: z.temperatureClass,
          isSecure: z.isSecure,
          isFoodGrade: z.isFoodGrade,
          productCategoryIds: z.productCategoryIds,
          purpose: z.purpose,
        },
        used: { units: u.units + h.units, kg: u.kg + h.kg, m3: u.m3 + h.m3 },
        frozen: frozen.has(row.id),
        openException: blocked.has(row.id),
        zoneCategoryIds: zoneCats.get(row.zoneId) ?? new Set(),
      };
      const result = checkBin(compat, item, rules);
      return {
        row,
        compat,
        result,
        use: u,
        allocated: h.units,
        fillPctAfter: fillPct(
          {
            units: result.after.units,
            kg: result.after.kg ?? compat.used.kg,
            m3: result.after.m3 ?? compat.used.m3,
          },
          result.max,
        ),
        zoneCategoryIds: z.productCategoryIds,
      };
    });
    return { item, bins, rules };
  }

  /** Checks one bin; throws 422 INCOMPATIBLE_BIN / 409 INSUFFICIENT_CAPACITY with `reasons[]`. */
  async require(
    i: Omit<CompatInput, 'binIds'> & { binId: string },
    tx?: Tx,
    code?: string,
  ): Promise<CheckedBin> {
    const { bins } = await this.check({ ...i, binIds: [i.binId] }, tx);
    const b = bins[0];
    if (b === undefined) throw new NotFoundError('Bin');
    if (!b.result.ok) throw compatError(b, code);
    return b;
  }
}

export const compatError = (b: CheckedBin, code?: string) => {
  const f = compatFailure(b.result.reasons);
  return new AppError(
    f.status === 409 ? ErrorCode.CONFLICT : ErrorCode.VALIDATION_ERROR,
    f.status === 409
      ? `Bin ${b.row.code} has no room for this`
      : `Bin ${b.row.code} cannot take this stock`,
    f.status,
    {
      details: {
        reason: f.status === 409 ? f.code : (code ?? f.code),
        binId: b.row.id,
        binCode: b.row.code,
        reasons: b.result.reasons,
        after: b.result.after,
        max: b.result.max,
      },
    },
  );
};
