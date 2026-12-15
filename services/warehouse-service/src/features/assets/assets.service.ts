import { AppError, ConflictError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import { type RunInTransaction, type Tx, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { emitWarehouseEvent } from '../../adapters/events.js';
import type { Caller } from '../../middleware/guards.js';
import { localDate } from '../../middleware/time.js';
import type {
  AssetRow,
  AssetStatus,
  AssetsRepository,
  MovementInput,
} from './assets.repository.js';

type Deps = Pick<Cradle, 'assetsRepository' | 'auditService' | 'mediaClient'> & {
  runInTransaction: RunInTransaction;
};

const KEY = 'logistics.assets_manage';
const TZ = 'Asia/Kolkata';

/** Staff moves (the rest happen through packing, custody and returns). */
const MANUAL: Record<string, { from: readonly AssetStatus[]; kind: string }> = {
  IN_CLEANING: { from: ['RETURNED'], kind: 'CLEAN' },
  AVAILABLE: { from: ['IN_CLEANING', 'QUARANTINE'], kind: 'READY' },
  QUARANTINE: { from: ['AVAILABLE', 'RETURNED', 'IN_CLEANING'], kind: 'QUARANTINE' },
  LOST: { from: ['ISSUED', 'RETURNED'], kind: 'LOST' },
  RETIRED: { from: ['AVAILABLE', 'QUARANTINE', 'IN_CLEANING', 'RETURNED', 'LOST'], kind: 'RETIRE' },
};
export type ManualTarget = 'IN_CLEANING' | 'AVAILABLE' | 'QUARANTINE' | 'LOST' | 'RETIRED';

const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...extra } });

const ymd = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;

const view = (a: AssetRow) => ({
  id: a.id,
  warehouseId: a.warehouseId,
  kind: a.kind,
  tag: a.tag,
  status: a.status,
  reuseCount: a.reuseCount,
  reuseLimit: a.reuseLimit,
  calibratedUntil: ymd(a.calibratedUntil),
  model: a.model,
  conditionedAt: a.conditionedAt?.toISOString() ?? null,
  currentShipmentId: a.currentShipmentId,
  currentTripId: a.currentTripId,
  currentCustodyId: a.currentCustodyId,
  note: a.note,
  version: a.version,
  createdAt: a.createdAt.toISOString(),
  updatedAt: a.updatedAt.toISOString(),
});

export interface PackBox {
  boxNo: number;
  shipperTag: string | null;
  loggerSerial: string | null;
}

/**
 * Cold-chain assets (D-67 Phase 3): shippers, loggers (calibration), coolant. Packing assigns
 * (AVAILABLE → PACKED), the confirmed pickup custody issues them (PACKED → ISSUED, once per custody),
 * a reassignment before departure puts them back (ISSUED → PACKED); returns / cleaning count reuses.
 */
export class AssetsService {
  constructor(private readonly deps: Deps) {}

  private get repo(): AssetsRepository {
    return this.deps.assetsRepository;
  }

  async list(
    caller: Caller,
    q: {
      warehouseId?: string;
      kind?: string;
      status?: string;
      q?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    if (q.warehouseId !== undefined) caller.access.require(KEY, q.warehouseId);
    const rows = await this.repo.list(caller.access.scope(KEY), q, q.cursor, q.limit + 1);
    const page = rows.slice(0, q.limit);
    return {
      items: page.map(view),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async detail(caller: Caller, id: string) {
    const a = await this.repo.find(id);
    if (a === null) throw new NotFoundError('Asset');
    caller.access.require(KEY, a.warehouseId);
    const [movements, calibrations] = await Promise.all([
      this.repo.movements(id, 50),
      this.repo.calibrations(id),
    ]);
    return {
      ...view(a),
      movements: movements.map((m) => ({ ...m, at: m.at.toISOString() })),
      calibrations: calibrations.map((c) => ({
        id: c.id,
        calibratedAt: ymd(c.calibratedAt),
        validUntil: ymd(c.validUntil),
        certificateNo: c.certificateNo,
        hasCertificate: c.mediaKey !== null,
      })),
    };
  }

  /** Register up to 100 tags of one kind at a warehouse (tags are unique everywhere). */
  async create(
    caller: Caller,
    input: {
      warehouseId: string;
      kind: AssetRow['kind'];
      tags: string[];
      reuseLimit?: number | null;
      model?: string | null;
    },
  ) {
    caller.access.require(KEY, input.warehouseId);
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const rows = await this.repo.createMany(
          tx,
          input.tags.map((t) => ({
            warehouseId: input.warehouseId,
            kind: input.kind,
            tag: t.trim().toUpperCase(),
            reuseLimit: input.reuseLimit ?? null,
            model: input.model ?? null,
            createdBy: caller.userId,
          })),
        );
        await this.repo.addMovements(
          tx,
          rows.map((a) => ({
            assetId: a.id,
            kind: 'CREATE',
            toStatus: 'AVAILABLE',
            warehouseId: a.warehouseId,
            actorUserId: caller.userId,
          })),
        );
        await this.audit(tx, caller, 'asset.created', input.warehouseId, {
          kind: input.kind,
          tags: rows.map((r) => r.tag),
        });
        return rows.map(view);
      });
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ConflictError('One of these tags is already registered', {
          details: { reason: 'TAG_TAKEN' },
        });
      throw error;
    }
  }

  /** Staff moves for many assets at once (cleaning, ready, quarantine, lost, retire). */
  async transition(
    caller: Caller,
    input: { assetIds: string[]; to: ManualTarget; reason?: string | null },
  ) {
    const rule = MANUAL[input.to];
    if (rule === undefined)
      throw refuse('INVALID_TARGET', `Assets cannot be moved to ${input.to} here`);
    return this.deps.runInTransaction(async (tx) => {
      const rows = await this.repo.lockByIds(tx, input.assetIds);
      if (rows.length !== new Set(input.assetIds).size) throw new NotFoundError('Asset');
      for (const a of rows) {
        caller.access.require(KEY, a.warehouseId);
        if (!rule.from.includes(a.status))
          throw new ConflictError(`${a.tag} is ${a.status}`, {
            details: { reason: 'INVALID_STATE', tag: a.tag, status: a.status },
          });
      }
      const out: AssetRow[] = [];
      for (const a of rows)
        out.push(
          await this.repo.update(tx, a.id, {
            status: input.to,
            ...(input.to === 'IN_CLEANING' ? { reuseCount: { increment: 1 } } : {}),
            ...(input.to === 'AVAILABLE' || input.to === 'RETIRED' || input.to === 'LOST'
              ? { currentShipmentId: null, currentTripId: null, currentCustodyId: null }
              : {}),
            note: input.reason ?? a.note,
          }),
        );
      await this.repo.addMovements(
        tx,
        rows.map((a) => ({
          assetId: a.id,
          kind: rule.kind,
          fromStatus: a.status,
          toStatus: input.to,
          warehouseId: a.warehouseId,
          tripId: a.currentTripId,
          actorUserId: caller.userId,
          note: input.reason ?? null,
        })),
      );
      return out.map(view);
    });
  }

  /** Logger calibration certificate; `calibratedUntil` = the latest valid-until. */
  async calibrate(
    caller: Caller,
    id: string,
    input: {
      calibratedAt: string;
      validUntil: string;
      certificateNo?: string | null;
      receipt?: string | null;
    },
  ) {
    const media =
      input.receipt == null
        ? null
        : this.deps.mediaClient.verify(
            input.receipt,
            caller.userId,
            'body.receipt',
            'wms_document',
          );
    return this.deps.runInTransaction(async (tx) => {
      const [a] = await this.repo.lockByIds(tx, [id]);
      if (a === undefined) throw new NotFoundError('Asset');
      caller.access.require(KEY, a.warehouseId);
      if (a.kind !== 'LOGGER')
        throw refuse('NOT_A_LOGGER', 'Only temperature loggers are calibrated');
      if (input.validUntil < input.calibratedAt)
        throw refuse('INVALID_RANGE', 'Valid-until is before the calibration date');
      await this.repo.addCalibration(tx, {
        assetId: id,
        calibratedAt: new Date(`${input.calibratedAt}T00:00:00.000Z`),
        validUntil: new Date(`${input.validUntil}T00:00:00.000Z`),
        certificateNo: input.certificateNo ?? null,
        mediaKey: media?.key ?? null,
        createdBy: caller.userId,
      });
      const until = new Date(`${input.validUntil}T00:00:00.000Z`);
      const updated =
        a.calibratedUntil !== null && a.calibratedUntil >= until
          ? a
          : await this.repo.update(tx, id, { calibratedUntil: until });
      await this.audit(tx, caller, 'asset.calibrated', a.id, {
        tag: a.tag,
        validUntil: input.validUntil,
      });
      return view(updated);
    });
  }

  // ── for fulfilment (packing) and dispatch (custody) ──

  /**
   * Packing (same transaction): the shipment's previous assets go back to AVAILABLE, then each box's
   * shipper / logger must be at this warehouse, AVAILABLE, under its reuse limit and (loggers) in
   * calibration → PACKED.
   */
  async packForShipment(
    tx: Tx,
    actor: { userId: string },
    s: { id: string; warehouseId: string },
    boxes: readonly PackBox[],
    on: 'shipment' | 'transfer' = 'shipment',
  ): Promise<void> {
    const shipment = on === 'shipment';
    const ref = shipment ? { shipmentId: s.id } : { transferId: s.id };
    const prev = shipment
      ? await this.repo.lockPackedOf(tx, [s.id])
      : await this.repo.lockPackedOf(tx, [], [s.id]);
    for (const a of prev)
      await this.repo.update(tx, a.id, {
        status: 'AVAILABLE',
        currentShipmentId: null,
        currentTransferId: null,
      });
    await this.repo.addMovements(
      tx,
      prev.map((a) => this.move(a, 'UNPACK', 'AVAILABLE', actor.userId, ref)),
    );
    const wanted = boxes.flatMap((b) => [
      ...(b.shipperTag === null ? [] : [{ tag: b.shipperTag, kind: 'SHIPPER' as const }]),
      ...(b.loggerSerial === null ? [] : [{ tag: b.loggerSerial, kind: 'LOGGER' as const }]),
    ]);
    if (wanted.length === 0) return;
    const tags = wanted.map((w) => w.tag);
    if (new Set(tags).size !== tags.length)
      throw refuse('ASSET_TWICE', 'The same shipper or logger is used for two boxes');
    const rows = new Map((await this.repo.lockByTags(tx, tags)).map((a) => [a.tag, a] as const));
    const today = localDate(new Date(), TZ);
    for (const w of wanted) {
      const a = rows.get(w.tag);
      if (a === undefined)
        throw refuse('ASSET_UNKNOWN', `${w.tag} is not a registered asset`, { tag: w.tag });
      if (a.kind !== w.kind)
        throw refuse('ASSET_KIND', `${w.tag} is a ${a.kind}, not a ${w.kind}`, { tag: w.tag });
      if (a.warehouseId !== s.warehouseId)
        throw refuse('ASSET_OTHER_WAREHOUSE', `${w.tag} belongs to another warehouse`, {
          tag: w.tag,
        });
      if (a.status !== 'AVAILABLE')
        throw new ConflictError(`${w.tag} is ${a.status}`, {
          details: { reason: 'ASSET_NOT_AVAILABLE', tag: w.tag, status: a.status },
        });
      if (a.reuseLimit !== null && a.reuseCount >= a.reuseLimit)
        throw refuse('ASSET_REUSE_LIMIT', `${w.tag} reached its reuse limit`, { tag: w.tag });
      if (
        a.kind === 'LOGGER' &&
        (a.calibratedUntil === null || (ymd(a.calibratedUntil) ?? '') < today)
      )
        throw refuse('LOGGER_CALIBRATION_EXPIRED', `Logger ${w.tag} is out of calibration`, {
          tag: w.tag,
        });
    }
    for (const w of wanted) {
      const a = rows.get(w.tag);
      if (a !== undefined)
        await this.repo.update(
          tx,
          a.id,
          shipment
            ? { status: 'PACKED', currentShipmentId: s.id }
            : { status: 'PACKED', currentTransferId: s.id },
        );
    }
    await this.repo.addMovements(
      tx,
      wanted.flatMap((w) => {
        const a = rows.get(w.tag);
        return a === undefined ? [] : [this.move(a, 'PACK', 'PACKED', actor.userId, ref)];
      }),
    );
  }

  /** Confirmed pickup custody: the trip's PACKED assets → ISSUED (once per custody). */
  async issueForTrip(
    tx: Tx,
    t: {
      tripId: string;
      custodyId: string;
      shipmentIds: readonly string[];
      transferIds?: readonly string[];
    },
  ): Promise<number> {
    const rows = await this.repo.lockPackedOf(tx, t.shipmentIds, t.transferIds ?? []);
    for (const a of rows)
      await this.repo.update(tx, a.id, {
        status: 'ISSUED',
        currentTripId: t.tripId,
        currentCustodyId: t.custodyId,
      });
    await this.repo.addMovements(
      tx,
      rows.map((a) =>
        this.move(a, 'ISSUE', 'ISSUED', null, {
          shipmentId: a.currentShipmentId,
          transferId: a.currentTransferId,
          tripId: t.tripId,
          custodyId: t.custodyId,
        }),
      ),
    );
    return rows.length;
  }

  /** Driver return scan: an ISSUED asset of one of `tripIds` → RETURNED (idempotent per asset). */
  async returnByDriver(code: string, tripIds: readonly string[]) {
    return this.deps.runInTransaction(async (tx) => {
      const [a] = await this.repo.lockByTags(tx, [code.trim().toUpperCase()]);
      if (a === undefined)
        throw refuse('UNKNOWN_ASSET', 'This is not a FarmX shipper or logger', { code });
      if (a.currentTripId === null || !tripIds.includes(a.currentTripId))
        throw refuse('NOT_ON_YOUR_TRIP', `${a.tag} was not handed to you`, { tag: a.tag });
      if (a.status === 'RETURNED')
        throw new ConflictError(`${a.tag} is already returned`, {
          details: { reason: 'ALREADY_RETURNED', tag: a.tag },
        });
      if (a.status !== 'ISSUED')
        throw new ConflictError(`${a.tag} is ${a.status}`, {
          details: { reason: 'INVALID_STATE', status: a.status },
        });
      await this.repo.update(tx, a.id, { status: 'RETURNED' });
      await this.repo.addMovements(tx, [
        this.move(a, 'RETURN', 'RETURNED', null, {
          shipmentId: a.currentShipmentId,
          tripId: a.currentTripId,
          custodyId: a.currentCustodyId,
        }),
      ]);
      return { assetId: a.id, tag: a.tag, kind: a.kind, status: 'RETURNED' as const };
    });
  }

  /** What a trip took and brought back. */
  /** D-78 C46 (the caller is already authorised). */
  returnedOfShipment(shipmentId: string): Promise<{ assetId: string; tag: string; kind: string; at: Date }[]> {
    return this.repo.returnedOfShipment(shipmentId);
  }

  async ofTrip(tripId: string) {
    const rows = await this.repo.ofTrip(tripId);
    return {
      issued: rows.filter((a) => a.status === 'ISSUED').length,
      returned: rows.filter((a) => a.status === 'RETURNED' || a.status === 'IN_CLEANING').length,
      lost: rows.filter((a) => a.status === 'LOST').length,
      assets: rows.map((a) => ({ assetId: a.id, tag: a.tag, kind: a.kind, status: a.status })),
    };
  }

  /**
   * Warehouse confirms a trip's returns: assets still ISSUED become LOST (audited, reason);
   * `dispatch.trip_assets_reconciled.v1` tells logistics (deductions, Phase 6).
   */
  async confirmReturns(
    caller: Caller,
    trip: { id: string; warehouseId: string; driverId: string | null },
    input: { reason: string },
  ) {
    caller.access.require(KEY, trip.warehouseId);
    return this.deps.runInTransaction(async (tx) => {
      const missing = await this.repo.lockIssuedOnTrip(tx, trip.id);
      for (const a of missing)
        await this.repo.update(tx, a.id, { status: 'LOST', note: input.reason });
      await this.repo.addMovements(
        tx,
        missing.map((a) =>
          this.move(a, 'LOST', 'LOST', caller.userId, {
            shipmentId: a.currentShipmentId,
            tripId: trip.id,
            custodyId: a.currentCustodyId,
          }),
        ),
      );
      const all = await this.repo.ofTrip(trip.id);
      const out = {
        tripId: trip.id,
        warehouseId: trip.warehouseId,
        driverId: trip.driverId,
        returned: all.filter((a) => a.status === 'RETURNED' || a.status === 'IN_CLEANING').length,
        lostAssetIds: missing.map((a) => a.id),
        confirmedAt: new Date().toISOString(),
      };
      await emitWarehouseEvent(tx, 'dispatch.trip_assets_reconciled.v1', out, caller.requestId);
      await this.audit(tx, caller, 'asset.returns_confirmed', trip.id, {
        lost: missing.map((a) => a.tag),
        reason: input.reason,
      });
      return out;
    });
  }

  /** Reassignment before departure: the trip's ISSUED assets → PACKED again (a new pickup issues them). */
  async unissueForTrip(tx: Tx, tripId: string, actorUserId: string | null): Promise<number> {
    const rows = await this.repo.lockIssuedOnTrip(tx, tripId);
    for (const a of rows)
      await this.repo.update(tx, a.id, {
        status: 'PACKED',
        currentTripId: null,
        currentCustodyId: null,
      });
    await this.repo.addMovements(
      tx,
      rows.map((a) =>
        this.move(a, 'UNISSUE', 'PACKED', actorUserId, {
          shipmentId: a.currentShipmentId,
          tripId,
          custodyId: a.currentCustodyId,
        }),
      ),
    );
    return rows.length;
  }

  private move(
    a: AssetRow,
    kind: string,
    to: AssetStatus,
    actorUserId: string | null,
    ref: {
      shipmentId?: string | null;
      transferId?: string | null;
      tripId?: string | null;
      custodyId?: string | null;
      toWarehouseId?: string | null;
    },
  ): MovementInput {
    return {
      assetId: a.id,
      kind,
      fromStatus: a.status,
      toStatus: to,
      warehouseId: a.warehouseId,
      shipmentId: ref.shipmentId ?? null,
      tripId: ref.tripId ?? null,
      custodyId: ref.custodyId ?? null,
      transferId: ref.transferId ?? null,
      toWarehouseId: ref.toWarehouseId ?? null,
      actorUserId,
    };
  }

  /**
   * D-67 Phase 7: a received transfer's shippers / loggers MOVE to the destination warehouse and go
   * to cleaning there (they may then be packed at the destination; empties go back with a move).
   */
  async receiveTransfer(
    tx: Tx,
    t: { transferId: string; toWarehouseId: string },
    actorUserId: string | null,
  ): Promise<number> {
    const rows = await this.repo.lockOnTransfer(tx, t.transferId);
    for (const a of rows)
      await this.repo.update(tx, a.id, {
        warehouseId: t.toWarehouseId,
        status: 'IN_CLEANING',
        currentShipmentId: null,
        currentTransferId: null,
        currentTripId: null,
        currentCustodyId: null,
      });
    await this.repo.addMovements(
      tx,
      rows.map((a) =>
        this.move(a, 'MOVE', 'IN_CLEANING', actorUserId, {
          transferId: t.transferId,
          tripId: a.currentTripId,
          toWarehouseId: t.toWarehouseId,
        }),
      ),
    );
    return rows.length;
  }

  /** Empty shippers / loggers sent to another warehouse (audited; in-transit tracking is Future). */
  async moveTo(caller: Caller, input: { assetIds: string[]; toWarehouseId: string; note: string }) {
    return this.deps.runInTransaction(async (tx) => {
      const rows = await this.repo.lockByIds(tx, input.assetIds);
      if (rows.length !== new Set(input.assetIds).size) throw new NotFoundError('Asset');
      for (const a of rows) {
        caller.access.require(KEY, a.warehouseId);
        if (!['AVAILABLE', 'IN_CLEANING', 'QUARANTINE'].includes(a.status))
          throw new ConflictError(`${a.tag} is ${a.status}`, {
            details: { reason: 'ASSET_IN_USE', tag: a.tag, status: a.status },
          });
        if (a.warehouseId === input.toWarehouseId)
          throw refuse('SAME_WAREHOUSE', `${a.tag} is already there`, { tag: a.tag });
        await this.repo.update(tx, a.id, { warehouseId: input.toWarehouseId });
      }
      await this.repo.addMovements(
        tx,
        rows.map((a) => ({
          ...this.move(a, 'MOVE', a.status, caller.userId, { toWarehouseId: input.toWarehouseId }),
          note: input.note,
        })),
      );
      for (const a of rows)
        await this.audit(tx, caller, 'asset.moved', a.id, {
          tag: a.tag,
          from: a.warehouseId,
          to: input.toWarehouseId,
          note: input.note,
        });
      return { moved: rows.length, toWarehouseId: input.toWarehouseId };
    });
  }

  private audit(tx: Tx, caller: Caller, action: string, targetId: string, after: object) {
    return this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      { action, targetType: 'asset', targetId, after: after },
    );
  }
}
