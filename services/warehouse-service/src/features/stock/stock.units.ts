import { NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { PositionRow } from './stock.repository.js';
import { COLUMN, qrPrefix, type StockStatus } from './stock.rules.js';

/**
 * D-74 W7: unit QR rows as labels, for the labels feature (which owns parent labels, jobs, print
 * jobs and scans). A batch is serialized whole (every position, every warehouse) so unit counts
 * always equal the position columns (engine invariant); a label job then claims its CN line's
 * units. All writes run in the caller's transaction.
 */
export class StockUnits {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'stockUnitsRepository' | 'stockRepository' | 'labelsService'
    >,
  ) {}

  private get repo() {
    return this.deps.stockUnitsRepository;
  }

  /**
   * D-75 pick scan of unit QR codes on one position (locked first, like the engine). Every code
   * must sit at that position, AVAILABLE or RESERVED for this shipment; AVAILABLE ones swap with
   * the shipment's other reserved units there, so the PICK move (unitCodes) takes exactly them.
   */
  async claimForPick(
    tx: Tx,
    positionId: string,
    codes: readonly string[],
    shipmentId: string,
  ): Promise<
    | { ok: true }
    | { ok: false; reason: 'WRONG_BIN' | 'WRONG_BATCH' | 'UNIT_TAKEN'; codes: string[] }
  > {
    const [p] = await this.deps.stockRepository.lockPositions(tx, [positionId]);
    if (p === undefined) throw new NotFoundError('Stock position');
    const units = await this.repo.lockForPick(tx, codes);
    const missing = codes.filter((c) => !units.some((u) => u.qrCode === c));
    if (missing.length > 0) return { ok: false, reason: 'UNIT_TAKEN', codes: missing };
    const batch = units.filter((u) => u.batchId !== p.batchId).map((u) => u.qrCode);
    if (batch.length > 0) return { ok: false, reason: 'WRONG_BATCH', codes: batch };
    const place = units
      .filter((u) => u.warehouseId !== p.warehouseId || u.binId !== p.binId)
      .map((u) => u.qrCode);
    if (place.length > 0) return { ok: false, reason: 'WRONG_BIN', codes: place };
    const taken = units
      .filter(
        (u) =>
          u.ownerType !== p.ownerType ||
          !(u.status === 'AVAILABLE' || (u.status === 'RESERVED' && u.shipmentId === shipmentId)),
      )
      .map((u) => u.qrCode);
    if (taken.length > 0) return { ok: false, reason: 'UNIT_TAKEN', codes: taken };
    const avail = units.filter((u) => u.status === 'AVAILABLE').map((u) => u.qrCode);
    if (avail.length > 0) {
      const r = await this.repo.swapReserved(tx, p, avail, shipmentId);
      if (!r.ok) return { ok: false, reason: 'UNIT_TAKEN', codes: avail };
      if (r.parents.length > 0)
        await this.deps.labelsService.unitsMoved(tx, [...new Set(r.parents)]);
    }
    return { ok: true };
  }

  /** D-75 pack scan: the codes that are not PICKED units of this shipment (rows locked). */
  async notPickedFor(tx: Tx, codes: readonly string[], shipmentId: string): Promise<string[]> {
    const units = await this.repo.lockForPick(tx, codes);
    return codes.filter(
      (c) =>
        !units.some((u) => u.qrCode === c && u.status === 'PICKED' && u.shipmentId === shipmentId),
    );
  }

  /**
   * Label `qty` units of a CN line's batch at a warehouse (newest unlabelled, unbinned QC_HOLD /
   * AVAILABLE). Positions of the batch are locked in id order (the engine's order) first; a batch
   * without unit QR is serialized here. Returns the units claimed.
   */
  async labelLine(
    tx: Tx,
    c: {
      jobId: string;
      batchId: string;
      warehouseId: string;
      qty: number;
      parentPrefix: string | null;
      leafPer: number;
    },
  ): Promise<number> {
    const r = this.deps.stockRepository;
    const positions = await r.lockPositions(tx, await this.repo.batchPositionIds(tx, c.batchId));
    const [batch] = await r.batches([c.batchId], tx);
    if (batch === undefined) throw new NotFoundError('Batch');
    if (!batch.serialized) await this.serialize(tx, batch, positions);
    return this.repo.claim(tx, c);
  }

  private async serialize(
    tx: Tx,
    batch: { id: string; batchNo: string; variantId: string },
    positions: readonly PositionRow[],
  ): Promise<void> {
    const r = this.deps.stockRepository;
    const [variant] = await r.variants([batch.variantId], tx);
    const prefix = qrPrefix(
      batch.batchNo,
      variant?.sku ?? 'SKU',
      await r.batchNoShared(tx, batch.batchNo, batch.variantId),
    );
    let seq = await r.maxUnitSeq(tx, batch.id);
    for (const p of positions)
      for (const [status, col] of Object.entries(COLUMN) as [StockStatus, keyof PositionRow][]) {
        const qty = p[col] as number;
        if (qty <= 0) continue;
        await r.generateUnits(tx, {
          prefix,
          from: seq + 1,
          qty,
          batchId: batch.id,
          variantId: batch.variantId,
          warehouseId: p.warehouseId,
          binId: p.binId,
          ownerType: p.ownerType,
          status,
        });
        seq += qty;
      }
    await r.updateBatch(tx, batch.id, { serialized: true });
  }

  claimable(tx: Tx, batchId: string, warehouseId: string) {
    return this.repo.claimable(tx, batchId, warehouseId);
  }

  /** Cancel a label job: its units go back to unlabelled (0 printed checked by the caller). */
  release(tx: Tx, jobId: string) {
    return this.repo.release(tx, jobId);
  }

  printedOfJob(tx: Tx, jobId: string) {
    return this.repo.printedOfJob(tx, jobId);
  }

  list(f: Parameters<Cradle['stockUnitsRepository']['list']>[0]) {
    return this.repo.list(f);
  }

  facets(jobIds: readonly string[]) {
    return this.repo.facets(jobIds);
  }

  byCodes(codes: readonly string[], tx?: Tx) {
    return this.repo.byCodes(codes, tx);
  }

  bumpPrint(tx: Tx, codes: readonly string[]) {
    return this.repo.bumpPrint(tx, codes);
  }

  setPrinted(tx: Tx, codes: readonly string[]) {
    return this.repo.setPrinted(tx, codes);
  }

  setScan(tx: Tx, code: string, status: 'VERIFIED' | 'INVALID') {
    return this.repo.setScan(tx, code, status);
  }

  locations(tx: Tx | undefined, parentCodes: readonly string[]) {
    return this.repo.locations(tx, parentCodes);
  }

  unitsOfParents(parentCodes: readonly string[], tx?: Tx) {
    return this.repo.unitsOfParents(parentCodes, tx);
  }

  parentCodesAt(warehouseId: string, lots: readonly { batchId: string; binId: string | null }[]) {
    return this.repo.parentCodesAt(warehouseId, lots);
  }

  reparent(tx: Tx, from: string, to: string) {
    return this.repo.reparent(tx, from, to);
  }

  jobStats(jobIds: readonly string[]) {
    return this.repo.jobStats(jobIds);
  }
}
