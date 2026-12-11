import { ConflictError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { BinUseRow } from './stock.bins.repository.js';
import type { PositionRow } from './stock.repository.js';

export interface BinUse {
  units: number;
  kg: number;
  m3: number;
  unknownKg: number;
  unknownM3: number;
  variants: string[];
  batches: string[];
  available: number;
  qcHold: number;
  minExpiry: Date | null;
}

const EMPTY: BinUse = {
  units: 0,
  kg: 0,
  m3: 0,
  unknownKg: 0,
  unknownM3: 0,
  variants: [],
  batches: [],
  available: 0,
  qcHold: 0,
  minExpiry: null,
};

const toUse = (r: BinUseRow): BinUse => ({
  units: r.units,
  kg: r.kg,
  m3: r.m3,
  unknownKg: r.unknownKg,
  unknownM3: r.unknownM3,
  variants: r.variants,
  batches: r.batches,
  available: r.available,
  qcHold: r.qcHold,
  minExpiry: r.minExpiry,
});

/**
 * D-74 W8: stock facts about bins for put-away, storage screens, replenishment and counts.
 * Occupancy is computed from positions at read time (decision 13).
 */
export class StockBins {
  constructor(private readonly deps: Pick<Cradle, 'stockBinsRepository' | 'stockRepository'>) {}

  static readonly EMPTY = EMPTY;

  /** binId → use (bins with no stock are absent; read `EMPTY` for them). */
  async use(binIds: readonly string[], tx?: Tx): Promise<Map<string, BinUse>> {
    const rows = await this.deps.stockBinsRepository.use({ binIds }, tx);
    return new Map(rows.map((r) => [r.binId, toUse(r)]));
  }

  async useInWarehouse(warehouseId: string): Promise<Map<string, BinUse>> {
    const rows = await this.deps.stockBinsRepository.use({ warehouseId });
    return new Map(rows.map((r) => [r.binId, toUse(r)]));
  }

  /** binId → category ids of the stock in it. */
  async categories(binIds: readonly string[], tx?: Tx): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    for (const r of await this.deps.stockBinsRepository.categories(binIds, tx)) {
      const set = out.get(r.binId) ?? new Set<string>();
      set.add(r.categoryId);
      out.set(r.binId, set);
    }
    return out;
  }

  async frozen(binIds: readonly string[], tx?: Tx): Promise<Set<string>> {
    return new Set(await this.deps.stockBinsRepository.frozen(binIds, tx));
  }

  stock(binId: string) {
    return this.deps.stockBinsRepository.stock(binId);
  }

  availableOf(pairs: readonly { binId: string; variantId: string }[]) {
    return this.deps.stockBinsRepository.availableOf(pairs);
  }

  async sources(warehouseId: string, variantId: string, excludeBinId: string) {
    return await this.deps.stockBinsRepository.sources(warehouseId, variantId, excludeBinId);
  }

  /** Positions of a batch at a warehouse in one bin (null = unbinned), locked in id order. */
  lockAt(
    tx: Tx,
    warehouseId: string,
    batchId: string,
    binId: string | null,
  ): Promise<PositionRow[]> {
    return this.deps.stockRepository.lockBatchPositions(tx, warehouseId, batchId, binId);
  }

  /**
   * D-74 count freeze (§11), inside the caller's tx after the bins are locked FOR UPDATE: locks the
   * bins' positions (id order, like the engine), inserts one open freeze per bin and returns the
   * positions as the snapshot. A bin another count froze → 409 BIN_ALREADY_FROZEN.
   */
  async freeze(
    tx: Tx,
    warehouseId: string,
    binIds: readonly string[],
    countTaskId: string,
    userId: string,
  ): Promise<PositionRow[]> {
    const positions = await this.deps.stockRepository.lockInBins(tx, binIds);
    const clash = await this.deps.stockBinsRepository.freeze(
      tx,
      warehouseId,
      binIds,
      countTaskId,
      userId,
    );
    if (clash.length > 0)
      throw new ConflictError('Some bins are already frozen by another count', {
        details: { reason: 'BIN_ALREADY_FROZEN', binIds: clash },
      });
    return positions;
  }

  releaseFreezes(
    tx: Tx,
    countTaskId: string,
    binIds: readonly string[] | null,
    reason: string,
    userId: string | null,
  ) {
    return this.deps.stockBinsRepository.releaseFreezes(tx, countTaskId, binIds, reason, userId);
  }

  openFreezeCounts() {
    return this.deps.stockBinsRepository.openFreezeCounts();
  }

  frozenOf(countTaskId: string, tx?: Tx) {
    return this.deps.stockBinsRepository.frozenOf(countTaskId, tx);
  }

  binsHolding(warehouseId: string, variantIds: readonly string[]) {
    return this.deps.stockBinsRepository.binsHolding(warehouseId, variantIds);
  }

  variantsOfAbc(warehouseId: string, abcClass: string) {
    return this.deps.stockBinsRepository.variantsOfAbc(warehouseId, abcClass);
  }

  /** Positions in these bins (unlocked; count lines after the freeze snapshot). */
  positionsIn(binIds: readonly string[]) {
    return this.deps.stockRepository.positionsInBins(binIds);
  }

  /** Unlocked read of the same (screens). */
  async at(warehouseId: string, batchId: string, binId: string | null): Promise<PositionRow[]> {
    return this.deps.stockRepository.positionsAt(warehouseId, batchId, binId);
  }
}
