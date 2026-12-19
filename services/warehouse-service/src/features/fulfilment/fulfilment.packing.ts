import { AppError, ConflictError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import { renderDocPdf } from '../../adapters/doc-pdf.js';
import type { Caller } from '../../middleware/guards.js';
import type { FlowActor } from './fulfilment.flow.js';
import type { MaterialRow, PackageInsert, PackageRow } from './fulfilment.packing.repository.js';
import {
  PACK_CHECKS,
  PACK_CHECK_LABELS,
  chooseCarton,
  dimWeightKg,
  materialStatus,
} from './fulfilment.packing.rules.js';
import type { ScanInsert } from './fulfilment.picking.repository.js';
import type { ShipmentRow } from './fulfilment.repository.js';
import { istDay } from './fulfilment.rules.js';

const actorOf = (c: Caller): FlowActor => ({
  type: 'STAFF',
  id: c.userId,
  requestId: c.requestId,
  access: c.access,
});
const num = (d: { toString(): string } | null): number | null =>
  d === null ? null : Number(d.toString());
const fix = (n: number | null | undefined, digits: number) =>
  n === null || n === undefined ? null : n.toFixed(digits);
const round3 = (n: number) => Math.round(n * 1000) / 1000;
/** Packages per shipment (verified + open). */
const MAX_PACKAGES = 200;
/** Pack-scan refusals: logged as a bad scan (outside the rolled-back tx), 409 with expected vs scanned. */
const SCAN_REASONS = new Set([
  'WRONG_SKU',
  'WRONG_BATCH',
  'EXCESS',
  'UNKNOWN_CODE',
  'UNIT_SCAN_REQUIRED',
  'NOT_PICKED',
  'DUPLICATE',
]);
const invalid = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...extra } });

type PackageType = 'BAG' | 'BOX' | 'PALLET' | 'DRUM' | 'CAN' | 'CASK' | 'TANK';

export interface PackageInput {
  materialId?: string | null;
  packageType?: PackageType;
  count?: number;
  lengthCm?: number | null;
  widthCm?: number | null;
  heightCm?: number | null;
  grossKg?: number | null;
  netKg?: number | null;
  shipperTag?: string | null;
  loggerSerial?: string | null;
  sealNo?: string | null;
  coolantCount?: number;
  note?: string | null;
}

interface Resolved {
  variantId: string;
  /** Batches the scan may count against (one for unit codes / labels). */
  batchIds: string[];
  qty: number;
  /** Unit QR codes behind the scan (unit, or the units of a carton label). */
  units?: string[];
}

/**
 * D-75 packing (06.06–06.40): scan picked units, save packages (material, size, cold assets),
 * verify each package (weight, size, seal, 4 checks, photos), complete (= QC PASS, consumables
 * used) and the delivery note with batch and expiry. The old `pack` / `qc` routes stay.
 */
export class FulfilmentPacking {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'fulfilmentPackingRepository'
      | 'fulfilmentRepository'
      | 'fulfilmentPickingRepository'
      | 'fulfilmentFloor'
      | 'fulfilmentFefo'
      | 'fulfilmentPackingSetup'
      | 'fulfilmentSettings'
      | 'shipmentFlow'
      | 'stockService'
      | 'stockUnits'
      | 'labelsService'
      | 'assetsService'
      | 'authClient'
      | 'runInTransaction'
      | 'logger'
    >,
  ) {}

  private get repo() {
    return this.deps.fulfilmentPackingRepository;
  }

  private get fr() {
    return this.deps.fulfilmentRepository;
  }

  // ── 06.07 / 06.15 / 06.35 / 06.10 read ──

  /** The pack screen: lines (picked vs pack-scanned, batch, expiry), packages, station, readiness. */
  async view(caller: Caller, shipmentId: string) {
    const { s, header, allocations } = await this.deps.fulfilmentFefo.withAllocations(
      caller,
      shipmentId,
    );
    const [pkgs, history, station, tasks, divisor] = await Promise.all([
      this.repo.packages(s.id),
      this.repo.verifications(s.id),
      s.packStationId === null ? Promise.resolve(null) : this.repo.station(s.packStationId),
      this.fr.tasksOfShipments([s.id]),
      this.deps.fulfilmentSettings.get('fulfilment.carrierDivisor', s.warehouseId),
    ]);
    const task =
      tasks.find((t) => t.status === 'OPEN' || t.status === 'IN_PROGRESS') ?? tasks.at(-1) ?? null;
    const materials = new Map(
      (
        await this.repo.materialsByIds(
          pkgs.flatMap((p) => (p.materialId === null ? [] : [p.materialId])),
        )
      ).map((m) => [m.id, m]),
    );
    const users = [
      ...new Set([
        ...(task?.assigneeUserId == null ? [] : [task.assigneeUserId]),
        ...pkgs.flatMap((p) => (p.verifiedBy === null ? [] : [p.verifiedBy])),
        ...history.flatMap((h) => (h.actorId === null ? [] : [h.actorId])),
      ]),
    ];
    const names = await this.deps.authClient
      .contacts(users)
      .catch(() => new Map<string, { fullName: string | null }>());
    const who = (id: string | null) =>
      id === null ? null : { userId: id, name: names.get(id)?.fullName ?? null };
    const lines = allocations
      .filter((a) => a.status === 'PICKED' || a.status === 'PACKED')
      .map((a) => ({
        allocationId: a.allocationId,
        lineNo: a.lineNo,
        variantId: a.variantId,
        sku: a.sku,
        name: a.name,
        packLabel: a.packLabel,
        batchNo: a.batchNo,
        expiryDate: a.expiryDate,
        picked: a.picked,
        scanned: a.status === 'PACKED' ? a.picked : a.packScanned,
        remaining: a.status === 'PACKED' ? 0 : a.picked - a.packScanned,
        status: a.status,
      }));
    const packages = pkgs.map((p) =>
      this.packageView(s.shipmentNo, p, materials.get(p.materialId ?? ''), divisor, who),
    );
    const toScan = lines.reduce((n, l) => n + l.remaining, 0);
    const unverified = packages.filter((p) => p.status !== 'VERIFIED').map((p) => p.boxNo);
    const blockers = [
      ...(s.status === 'PACKING' ? [] : [`Shipment is ${s.status}`]),
      ...(toScan > 0 ? [`${String(toScan)} picked units not scanned`] : []),
      ...(packages.length === 0 ? ['No packages'] : []),
      ...(unverified.length > 0 ? [`Packages not verified: ${unverified.join(', ')}`] : []),
    ];
    return {
      shipment: { ...header, packer: who(task?.assigneeUserId ?? null), qcPassedAt: s.qcPassedAt },
      station:
        station === null
          ? null
          : {
              id: station.id,
              code: station.code,
              name: station.name,
              coldCapable: station.coldCapable,
            },
      lines,
      packages,
      totals: {
        picked: lines.reduce((n, l) => n + l.picked, 0),
        scanned: lines.reduce((n, l) => n + l.scanned, 0),
        packages: packages.length,
        verified: packages.length - unverified.length,
        netKg: round3(packages.reduce((n, p) => n + (p.netKg ?? 0), 0)),
        grossKg: round3(packages.reduce((n, p) => n + (p.grossKg ?? 0), 0)),
      },
      checks: PACK_CHECKS.map((k) => ({ key: k, label: PACK_CHECK_LABELS[k] })),
      readiness: {
        allScanned: toScan === 0,
        allVerified: packages.length > 0 && unverified.length === 0,
        canComplete: blockers.length === 0,
        blockers,
      },
      history: history.map((h) => ({
        at: h.at,
        action: h.action,
        note: h.note,
        by: who(h.actorId),
      })),
    };
  }

  private packageView(
    shipmentNo: string,
    p: PackageRow,
    m: MaterialRow | undefined,
    divisor: number,
    who: (id: string | null) => { userId: string; name: string | null } | null,
  ) {
    const [l, w, h] = [num(p.lengthCm), num(p.widthCm), num(p.heightCm)];
    // D-78 C39. shortcut: fixed ±5 % (at least 50 g); make it a setting if warehouses disagree.
    const [gross, net, tare] = [num(p.weightKg), num(p.netKg), num(m?.tareKg ?? null)];
    const dim = dimWeightKg(l, w, h, divisor);
    const expected = net === null || tare === null ? null : round3(net + tare);
    const tolerance = expected === null ? null : round3(Math.max(0.05, expected * 0.05));
    const [tMin, tMax] = [num(p.tempMinC), num(p.tempMaxC)];
    const rangeChecks = [
      ...(gross === null || expected === null || tolerance === null
        ? []
        : [{ key: 'WEIGHT', ok: Math.abs(gross - expected) <= tolerance + 1e-9 }]),
      ...(tMin === null || tMax === null
        ? []
        : [{ key: 'TEMPERATURE', ok: tMin >= 2 && tMax <= 8 }]),
    ];
    return {
      expectedGrossKg: expected,
      toleranceKg: tolerance,
      chargeableKg: gross === null ? dim : Math.max(gross, dim ?? 0),
      rangeChecks,
      id: p.id,
      shipmentId: p.shipmentId,
      boxNo: p.boxNo,
      code: `${shipmentNo}-${String(p.boxNo).padStart(2, '0')}`,
      packageType: p.packageType,
      material: m === undefined ? null : { id: m.id, code: m.code, name: m.name },
      lengthCm: l,
      widthCm: w,
      heightCm: h,
      dimWeightKg: dimWeightKg(l, w, h, divisor),
      grossKg: num(p.weightKg),
      netKg: num(p.netKg),
      sealNo: p.sealNo,
      shipperTag: p.shipperTag,
      loggerSerial: p.loggerSerial,
      coolantCount: p.coolantCount,
      tempMinC: num(p.tempMinC),
      tempMaxC: num(p.tempMaxC),
      status: p.status,
      checks: (p.checks ?? null) as { key: string; passed: boolean }[] | null,
      photoKeys: p.photoKeys,
      issueNote: p.issueNote,
      note: p.note,
      verifiedBy: who(p.verifiedBy),
      verifiedAt: p.verifiedAt,
      consumedAt: p.consumedAt,
      version: p.version,
    };
  }

  // ── 06.34 pack scan ──

  /**
   * One pack scan: unit QR (that unit, picked for this order), carton label (its units) or a
   * barcode (`qty`, refused on unit-QR batches) confirms picked units of a line. Never above the
   * picked quantity; a unit is counted once. Every scan is logged.
   */
  async scan(caller: Caller, shipmentId: string, input: { code: string; qty?: number }) {
    const s0 = await this.fr.shipment(shipmentId);
    if (s0 === null) throw new NotFoundError('Shipment');
    caller.access.require('fulfilment.manage', s0.warehouseId);
    const base: Omit<ScanInsert, 'result'> = {
      warehouseId: s0.warehouseId,
      stage: 'PACK',
      code: input.code,
      shipmentId: s0.id,
      userId: caller.userId,
    };
    try {
      const r = await this.resolveScan(s0, input);
      return await this.deps.runInTransaction(async (tx) => {
        const s = await this.fr.lockShipment(tx, shipmentId);
        if (s === null) throw new NotFoundError('Shipment');
        if (s.status !== 'PACKING')
          throw new ConflictError(`The shipment is ${s.status}`, {
            details: { reason: 'INVALID_STATE' },
          });
        const fit = (await this.repo.lockPicked(tx, s.id)).filter(
          (a) => a.variantId === r.variantId && r.batchIds.includes(a.batchId),
        );
        const left = fit.reduce((n, a) => n + a.pickedQty - a.packScannedQty, 0);
        const refuse = (reason: string, message: string, scanned: Record<string, unknown>) =>
          new ConflictError(message, {
            details: { reason, expected: { remaining: left }, scanned },
          });
        if (r.units !== undefined) {
          const notPicked = await this.deps.stockUnits.notPickedFor(tx, r.units, s.id);
          if (notPicked.length > 0)
            throw refuse('NOT_PICKED', 'The unit was not picked for this order', {
              codes: notPicked,
            });
          const seen = await this.repo.packScannedCodes(tx, s.id, [input.code, ...r.units]);
          if (seen.length > 0)
            throw refuse('DUPLICATE', 'Already scanned for this order', { codes: seen });
        }
        if (r.qty > left)
          throw refuse('EXCESS', `Only ${String(left)} picked units left to scan`, { qty: r.qty });
        let rest = r.qty;
        for (const a of fit) {
          const take = Math.min(rest, a.pickedQty - a.packScannedQty);
          if (take <= 0) continue;
          await this.repo.addPackScanned(tx, a.id, take);
          rest -= take;
        }
        await this.deps.fulfilmentPickingRepository.logScan(tx, {
          ...base,
          result: 'OK',
          qty: r.qty,
          allocationId: fit[0]?.id ?? null,
          ...(r.units === undefined ? {} : { detail: { units: r.units } }),
        });
        await this.fr.bumpDaily(tx, s.warehouseId, istDay(new Date()), { scansOk: 1 });
        const all = await this.repo.lockPicked(tx, s.id);
        const remaining = all.reduce((n, a) => n + a.pickedQty - a.packScannedQty, 0);
        return {
          result: 'OK',
          variantId: r.variantId,
          qty: r.qty,
          lineRemaining: left - r.qty,
          remaining,
          allScanned: remaining === 0,
        };
      });
    } catch (err) {
      await this.badScan(base, err);
      throw err;
    }
  }

  private async resolveScan(
    s: ShipmentRow,
    input: { code: string; qty?: number },
  ): Promise<Resolved> {
    const picked = (await this.fr.allocations(s.id)).filter((a) => a.status === 'PICKED');
    const refuse = (reason: string, message: string, scanned: Record<string, unknown>) =>
      new ConflictError(message, {
        details: {
          reason,
          expected: { variantIds: [...new Set(picked.map((a) => a.variantId))] },
          scanned,
        },
      });
    const labels = this.deps.labelsService;
    const r = await labels.lookupCode(input.code);
    if (r === null) throw refuse('UNKNOWN_CODE', 'Unknown code', { code: input.code });
    const same = picked.filter((a) => a.variantId === r.variantId);
    if (same.length === 0)
      throw refuse('WRONG_SKU', 'This product is not in the order', {
        code: input.code,
        variantId: r.variantId,
      });
    const batchIds = [...new Set(same.map((a) => a.batchId))];
    if (r.kind === 'UNIT') {
      if (!batchIds.includes(r.batchId))
        throw refuse('WRONG_BATCH', 'This batch was not picked for the order', {
          code: r.code,
          batchId: r.batchId,
        });
      return { variantId: r.variantId, batchIds: [r.batchId], qty: 1, units: [r.code] };
    }
    if (r.kind === 'PARENT_LABEL') {
      if (!batchIds.includes(r.batchId))
        throw refuse('WRONG_BATCH', 'This batch was not picked for the order', {
          code: r.code,
          batchId: r.batchId,
        });
      const units = (await labels.parentUnits(r.code))?.units ?? [];
      if (units.length === 0)
        throw refuse('UNKNOWN_CODE', 'The label holds no units', { code: r.code });
      return {
        variantId: r.variantId,
        batchIds: [r.batchId],
        qty: units.length,
        units: units.map((u) => u.qrCode),
      };
    }
    const batches = await this.deps.stockService.batchRows(batchIds);
    let fit = batches;
    if (r.kind === 'GS1' && r.batchNo !== null) {
      fit = batches.filter((b) => b.batchNo === r.batchNo);
      if (fit.length === 0)
        throw refuse('WRONG_BATCH', 'This batch was not picked for the order', {
          code: input.code,
          batchNo: r.batchNo,
        });
    }
    const plain = fit.filter((b) => !b.serialized);
    if (plain.length === 0)
      throw refuse(
        'UNIT_SCAN_REQUIRED',
        'This batch has unit QR codes: scan each unit or its carton label',
        { code: input.code },
      );
    return { variantId: r.variantId, batchIds: plain.map((b) => b.id), qty: input.qty ?? 1 };
  }

  /** A refused scan: own tx (the scan tx rolled back), bad-scan counter. Never masks the 409. */
  private async badScan(base: Omit<ScanInsert, 'result'>, err: unknown) {
    if (!(err instanceof ConflictError)) return;
    const reason = (err.details as { reason?: string } | null | undefined)?.reason;
    if (reason === undefined || !SCAN_REASONS.has(reason)) return;
    await this.deps
      .runInTransaction(async (tx) => {
        await this.deps.fulfilmentPickingRepository.logScan(tx, {
          ...base,
          result: reason,
          detail: err.details as Record<string, unknown>,
        });
        await this.fr.bumpDaily(tx, base.warehouseId, istDay(new Date()), { scansBad: 1 });
      })
      .catch((e: unknown) => {
        this.deps.logger.warn({ err: e }, 'bad pack scan not logged');
      });
  }

  // ── 06.07 / 06.08 / 06.15 packages ──

  /**
   * Saves the packages (replaces the OPEN ones; verified ones stay). Cold boxes: the shipper and
   * logger are checked (registered, this warehouse, free, logger calibrated) and bound now.
   */
  async savePackages(
    caller: Caller,
    shipmentId: string,
    input: { stationId?: string | null; packages: PackageInput[] },
  ) {
    const s0 = await this.fr.shipment(shipmentId);
    if (s0 === null) throw new NotFoundError('Shipment');
    caller.access.require('fulfilment.manage', s0.warehouseId);
    const ids = input.packages.flatMap((p) => (p.materialId == null ? [] : [p.materialId]));
    const materials = new Map((await this.repo.materialsByIds(ids)).map((m) => [m.id, m]));
    for (const id of ids) {
      const m = materials.get(id);
      if (m?.active !== true || m.kind !== 'CONTAINER')
        throw invalid('MATERIAL_INVALID', 'Choose an active box, pallet, bag or shipper', {
          materialId: id,
        });
    }
    if (input.stationId != null) {
      const st = await this.repo.station(input.stationId);
      if (st?.warehouseId !== s0.warehouseId || !st.active)
        throw invalid('STATION_INVALID', 'Choose an active packing station of this warehouse');
    }
    const want = input.packages.reduce((n, p) => n + (p.count ?? 1), 0);
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.fr.lockShipment(tx, shipmentId);
      if (s === null) throw new NotFoundError('Shipment');
      if (s.status !== 'PACKING')
        throw new ConflictError(`The shipment is ${s.status}`, {
          details: { reason: 'INVALID_STATE' },
        });
      const { range } = await this.deps.fulfilmentFloor.packRange(tx, s);
      const current = await this.repo.packages(s.id, tx);
      const kept = current.filter((p) => p.status !== 'OPEN');
      if (kept.length + want > MAX_PACKAGES)
        throw invalid(
          'TOO_MANY_PACKAGES',
          `At most ${String(MAX_PACKAGES)} packages per shipment`,
          { kept: kept.length, open: want },
        );
      let boxNo = kept.reduce((n, p) => Math.max(n, p.boxNo), 0);
      const rows: PackageInsert[] = [];
      for (const p of input.packages) {
        const m = p.materialId == null ? undefined : materials.get(p.materialId);
        for (let i = 0; i < (p.count ?? 1); i += 1) {
          boxNo += 1;
          rows.push({
            boxNo,
            packageType: p.packageType ?? m?.packageType ?? 'BOX',
            materialId: m?.id ?? null,
            lengthCm: fix(p.lengthCm ?? num(m?.lengthCm ?? null), 1),
            widthCm: fix(p.widthCm ?? num(m?.widthCm ?? null), 1),
            heightCm: fix(p.heightCm ?? num(m?.heightCm ?? null), 1),
            weightKg: fix(p.grossKg, 3),
            netKg: fix(p.netKg, 3),
            shipperTag: p.shipperTag ?? null,
            loggerSerial: p.loggerSerial ?? null,
            sealNo: p.sealNo ?? null,
            coolantCount: p.coolantCount ?? 0,
            tempMinC: fix(range.minC, 1),
            tempMaxC: fix(range.maxC, 1),
            stationId: input.stationId ?? s.packStationId,
            note: p.note ?? null,
            status: 'OPEN',
            createdBy: caller.userId,
          });
        }
      }
      const tags = (
        list: readonly { shipperTag?: string | null; loggerSerial?: string | null }[],
      ) =>
        list
          .flatMap((b) => [b.shipperTag ?? '', b.loggerSerial ?? ''])
          .filter((t) => t !== '')
          .sort()
          .join('|');
      const boxes = [...kept, ...rows].map((b) => ({
        boxNo: b.boxNo,
        shipperTag: b.shipperTag ?? null,
        loggerSerial: b.loggerSerial ?? null,
      }));
      if (tags(current) !== tags(boxes))
        await this.deps.assetsService.packForShipment(tx, { userId: caller.userId }, s, boxes);
      await this.repo.replaceOpen(tx, s.id, rows);
      if (input.stationId !== undefined && input.stationId !== s.packStationId)
        await this.fr.updateShipment(tx, s.id, { packStationId: input.stationId });
      await this.deps.shipmentFlow.note(
        tx,
        s,
        'PACKAGES_SAVED',
        actorOf(caller),
        `${String(rows.length)} open + ${String(kept.length)} verified packages`,
      );
    });
    return this.view(caller, shipmentId);
  }

  // ── 06.09 / 06.36 / 06.37 verification ──

  /** Weight, size, seal, the 4 checks and photos of one package → VERIFIED, or ISSUE (needs a note). */
  async verify(
    caller: Caller,
    shipmentId: string,
    packageId: string,
    input: {
      expectedVersion: number;
      grossKg: number;
      lengthCm?: number | null;
      widthCm?: number | null;
      heightCm?: number | null;
      sealNo?: string | null;
      checks: { key: string; passed: boolean }[];
      photoKeys?: string[];
      issueNote?: string | null;
    },
  ) {
    const s0 = await this.fr.shipment(shipmentId);
    if (s0 === null) throw new NotFoundError('Shipment');
    caller.access.require('fulfilment.manage', s0.warehouseId);
    const failed = input.checks.filter((c) => !c.passed).map((c) => c.key);
    const note = input.issueNote?.trim() ?? '';
    if (failed.length > 0 && note === '')
      throw invalid('ISSUE_NOTE_REQUIRED', 'Say what is wrong with the package');
    const photos = input.photoKeys ?? [];
    if (input.checks.some((c) => c.key === 'PHOTO_REVIEWED' && c.passed) && photos.length === 0)
      throw invalid('PHOTO_REQUIRED', 'Add a photo of the package');
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.fr.lockShipment(tx, shipmentId);
      if (s === null) throw new NotFoundError('Shipment');
      if (s.status !== 'PACKING')
        throw new ConflictError(`The shipment is ${s.status}`, {
          details: { reason: 'INVALID_STATE' },
        });
      const p = await this.repo.lockPackage(tx, packageId);
      if (p?.shipmentId !== s.id) throw new NotFoundError('Package');
      if (p.version !== input.expectedVersion)
        throw new ConflictError('The package changed', { details: { reason: 'VERSION_CONFLICT' } });
      const ok = failed.length === 0;
      await this.repo.updatePackage(tx, p.id, {
        weightKg: input.grossKg.toFixed(3),
        ...(input.lengthCm == null ? {} : { lengthCm: input.lengthCm.toFixed(1) }),
        ...(input.widthCm == null ? {} : { widthCm: input.widthCm.toFixed(1) }),
        ...(input.heightCm == null ? {} : { heightCm: input.heightCm.toFixed(1) }),
        ...(input.sealNo === undefined
          ? {}
          : { sealNo: input.sealNo, sealed: input.sealNo !== null && input.sealNo !== '' }),
        checks: input.checks.map((c) => ({ key: c.key, passed: c.passed })),
        photoKeys: photos,
        status: ok ? 'VERIFIED' : 'ISSUE',
        issueNote: ok ? null : note,
        verifiedBy: caller.userId,
        verifiedAt: new Date(),
      });
      const code = `${s.shipmentNo}-${String(p.boxNo).padStart(2, '0')}`;
      await this.deps.shipmentFlow.note(
        tx,
        s,
        ok ? 'PACKAGE_VERIFIED' : 'PACKAGE_ISSUE',
        actorOf(caller),
        ok
          ? `${code}: verified, ${input.grossKg.toFixed(1)} kg`
          : `${code}: ${failed.join(', ')} — ${note}`.slice(0, 500),
      );
    });
    return this.view(caller, shipmentId);
  }

  // ── 06.10 / 06.40 complete ──

  /**
   * Every picked unit scanned + every package VERIFIED → stock PICKED → PACKED, consumables used,
   * QC PASS recorded, PACKING → QC with `qcPassedAt` (stage next).
   */
  async complete(
    caller: Caller,
    shipmentId: string,
    input: { stationId?: string | null; note?: string | null },
  ) {
    const s0 = await this.fr.shipment(shipmentId);
    if (s0 === null) throw new NotFoundError('Shipment');
    caller.access.require('fulfilment.manage', s0.warehouseId);
    await this.deps.runInTransaction(async (tx) => {
      const s = await this.fr.lockShipment(tx, shipmentId);
      if (s === null) throw new NotFoundError('Shipment');
      if (s.status !== 'PACKING')
        throw new ConflictError(`The shipment is ${s.status}`, {
          details: { reason: 'INVALID_STATE' },
        });
      const open = (await this.repo.lockPicked(tx, s.id)).filter(
        (a) => a.packScannedQty < a.pickedQty,
      );
      if (open.length > 0)
        throw new ConflictError('Scan every picked unit first', {
          details: {
            reason: 'PACK_SCAN_INCOMPLETE',
            lines: open.map((a) => ({
              allocationId: a.id,
              lineNo: a.lineNo,
              picked: a.pickedQty,
              scanned: a.packScannedQty,
            })),
          },
        });
      const pkgs = await this.repo.packages(s.id, tx);
      if (pkgs.length === 0)
        throw new ConflictError('Save the packages first', { details: { reason: 'NO_PACKAGES' } });
      const notOk = pkgs.filter((p) => p.status !== 'VERIFIED');
      if (notOk.length > 0)
        throw new ConflictError('Verify every package first', {
          details: { reason: 'PACKAGES_NOT_VERIFIED', boxNos: notOk.map((p) => p.boxNo) },
        });
      const { requireColdAssets } = await this.deps.fulfilmentFloor.packRange(tx, s);
      if (
        s.coldRequired &&
        requireColdAssets &&
        pkgs.some((p) => p.shipperTag === null || p.loggerSerial === null)
      )
        throw invalid(
          'COLD_ASSETS_REQUIRED',
          'Every cold box needs a shipper and a temperature logger',
        );
      const actor = actorOf(caller);
      await this.deps.fulfilmentFloor.packStockInTx(tx, caller, s);
      await this.deps.fulfilmentPackingSetup.consumeInTx(
        tx,
        caller.userId,
        s,
        pkgs.filter((p) => p.consumedAt === null),
      );
      const attempts = await this.fr.qcChecks(s.id, tx);
      await this.fr.addQcCheck(tx, {
        shipmentId: s.id,
        attempt: attempts.length + 1,
        checks: PACK_CHECKS.map((k) => ({ key: k, label: PACK_CHECK_LABELS[k], passed: true })),
        tempC: null,
        result: 'PASS',
        note: input.note ?? `${String(pkgs.length)} packages verified`,
        checkedBy: caller.userId,
      });
      if (attempts.length === 0)
        await this.fr.bumpDaily(tx, s.warehouseId, istDay(new Date()), { qcTotal: 1, qcFirst: 1 });
      await this.deps.shipmentFlow.move(tx, s, 'QC', actor, 'PACKED', {
        data: {
          qcPassedAt: new Date(),
          ...(attempts.length === 0 ? { qcFirstPass: true } : {}),
          ...(input.stationId === undefined ? {} : { packStationId: input.stationId }),
          palletCount: pkgs.filter((p) => p.packageType === 'PALLET').length,
        },
        note: `${String(pkgs.length)} packages verified`,
      });
    });
    return this.view(caller, shipmentId);
  }

  // ── 06.31 / 06.33 cartonisation ──

  /** Recommended container + count for the net weight, dimensional weight, consumables needed vs stock. */
  async cartonisation(caller: Caller, shipmentId: string) {
    const header = await this.deps.fulfilmentFefo.header(caller, shipmentId);
    const s = await this.fr.shipment(shipmentId);
    if (s === null) throw new NotFoundError('Shipment');
    const [containers, divisor] = await Promise.all([
      this.repo.materials({ kind: 'CONTAINER', active: true }),
      this.deps.fulfilmentSettings.get('fulfilment.carrierDivisor', s.warehouseId),
    ]);
    const netKg = header.totals.weightKg;
    const ranked = chooseCarton(
      containers.map((m) => ({ ...m, maxKg: num(m.maxKg) })),
      netKg,
      s.coldRequired,
    );
    const best = ranked[0];
    const plan = (o: (typeof ranked)[number]) => {
      const [l, w, h] = [num(o.option.lengthCm), num(o.option.widthCm), num(o.option.heightCm)];
      const tare = num(o.option.tareKg);
      return {
        material: {
          id: o.option.id,
          code: o.option.code,
          name: o.option.name,
          packageType: o.option.packageType,
          note: o.option.note,
        },
        packageCount: o.count,
        netKgPerPackage: o.netKgPerPackage,
        estGrossKgPerPackage: tare === null ? null : round3(o.netKgPerPackage + tare),
        lengthCm: l,
        widthCm: w,
        heightCm: h,
        dimWeightKgPerPackage: dimWeightKg(l, w, h, divisor),
      };
    };
    const requirements =
      best === undefined
        ? []
        : await this.deps.fulfilmentPackingSetup.requirements(
            s.warehouseId,
            Array.from({ length: best.count }, () => ({ materialId: best.option.id })),
          );
    return {
      shipmentId: s.id,
      shipmentNo: s.shipmentNo,
      coldRequired: s.coldRequired,
      netKg,
      carrierDivisor: divisor,
      recommended: best === undefined ? null : plan(best),
      // D-78 C38: only what the data says (no product hazard / fragile master exists).
      handlingFlags: [...(s.coldRequired ? ['COLD_CHAIN'] : []), ...(netKg > 20 ? ['HEAVY'] : [])],
      ruleChecks: [
        { key: 'CONTAINER_AVAILABLE', ok: best !== undefined },
        { key: 'COLD_CAPABLE', ok: !s.coldRequired || best !== undefined },
        {
          key: 'WEIGHT_LIMIT',
          ok:
            best !== undefined &&
            (num(best.option.maxKg) ?? Number.MAX_SAFE_INTEGER) >= best.netKgPerPackage,
        },
        { key: 'MATERIAL_STOCK', ok: requirements.every((r) => r.after >= 0) },
      ],
      alternatives: ranked.slice(1, 4).map(plan),
      requirements,
      warnings: [
        ...(best === undefined
          ? [s.coldRequired ? 'No cold-capable container is set up' : 'No container is set up']
          : []),
        ...requirements.filter((r) => r.after < 0).map((r) => `${r.name}: not enough stock`),
        ...requirements
          .filter((r) => r.after >= 0 && materialStatus(r.after, r.minStock) === 'LOW')
          .map((r) => `${r.name} below minimum stock`),
      ],
    };
  }

  /** Saves the recommended (or chosen) container × count as the OPEN packages. */
  async applyCartonisation(
    caller: Caller,
    shipmentId: string,
    input: {
      materialId?: string;
      packageCount?: number;
      lengthCm?: number | null;
      widthCm?: number | null;
      heightCm?: number | null;
      grossKg?: number | null;
      stationId?: string | null;
    },
  ) {
    const c = await this.cartonisation(caller, shipmentId);
    const materialId = input.materialId ?? c.recommended?.material.id;
    if (materialId === undefined) throw invalid('NO_RECOMMENDATION', 'Choose a container');
    const count =
      input.packageCount ??
      (materialId === c.recommended?.material.id ? c.recommended.packageCount : 1);
    return this.savePackages(caller, shipmentId, {
      ...(input.stationId === undefined ? {} : { stationId: input.stationId }),
      packages: [
        {
          materialId,
          count,
          ...(input.lengthCm === undefined ? {} : { lengthCm: input.lengthCm }),
          ...(input.widthCm === undefined ? {} : { widthCm: input.widthCm }),
          ...(input.heightCm === undefined ? {} : { heightCm: input.heightCm }),
          ...(input.grossKg === undefined ? {} : { grossKg: input.grossKg }),
          netKg: round3(c.netKg / count),
        },
      ],
    });
  }

  // ── 05.04 delivery note ──

  /** Delivery note PDF: one row per lot (batch, expiry), packages and seals. Rendered outside any tx. */
  async deliveryNote(caller: Caller, shipmentId: string) {
    const { s, header, allocations } = await this.deps.fulfilmentFefo.withAllocations(
      caller,
      shipmentId,
    );
    const pkgs = await this.repo.packages(s.id);
    const gross = pkgs.reduce((n, p) => n + (num(p.weightKg) ?? 0), 0);
    const seals = pkgs.flatMap((p) => (p.sealNo === null ? [] : [p.sealNo]));
    const lots = allocations.filter((a) => a.status !== 'RELEASED');
    return {
      name: `${s.shipmentNo}-delivery-note`,
      file: await renderDocPdf({
        kicker: 'Delivery note',
        title: s.shipmentNo,
        subtitle: `Order ${header.order.orderNo} · ${header.order.farmName ?? header.order.customerName ?? 'Customer'}`,
        facts: [
          ['Order', header.order.orderNo],
          ['Customer / farm', header.order.farmName ?? header.order.customerName],
          ['District', header.order.district],
          ['PIN code', header.order.pinCode],
          ['From', header.fulfilFrom?.name ?? null],
          ['Invoice', s.invoiceDocNo],
          [
            'Packages',
            pkgs.length === 0 ? null : `${String(pkgs.length)} (${gross.toFixed(1)} kg gross)`,
          ],
          ['Seals', seals.length === 0 ? null : seals.join(', ')],
        ],
        columns: [
          { label: 'Line', width: 32, align: 'right' },
          { label: 'SKU', width: 80 },
          { label: 'Product', width: 170 },
          { label: 'Batch', width: 80 },
          { label: 'Expiry', width: 70 },
          { label: 'Qty', width: 60, align: 'right' },
        ],
        rows: lots.map((a) => [a.lineNo, a.sku, a.name, a.batchNo, a.expiryDate, a.qty]),
        footer: 'Batch and expiry of every lot shipped. The GST invoice is a separate document.',
        at: new Date(),
      }),
    };
  }
}
