import { AppError, ErrorCode, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';

import type { MediaClient } from '../../adapters/media-client.js';
import type { Handover, StopDetail, WarehouseClient } from '../../adapters/warehouse-client.js';
import { type Caller, type Driver, actorOf, driverActorOf } from '../../middleware/guards.js';
import { conflict } from '../../middleware/http.js';
import { listWhere } from '../../middleware/scope.js';
import { type AuditService, SYSTEM } from '../audit/index.js';
import type { ExceptionsService } from '../exceptions/index.js';
import type { ReadingsService } from '../readings/index.js';
import type { SettingsService } from '../settings/index.js';
import type { ShiftsService } from '../shifts/index.js';
import { type TripsService, kmBetween } from '../trips/index.js';
import type { VisitRow, VisitStatus, VisitsRepository } from './visits.repository.js';
import { ACTIVE, handoverTime, nextSyncDelayMs } from './visits.rules.js';

interface Deps {
  visitsRepository: VisitsRepository;
  tripsService: TripsService;
  shiftsService: ShiftsService;
  readingsService: ReadingsService;
  exceptionsService: ExceptionsService;
  settingsService: SettingsService;
  warehouseClient: WarehouseClient;
  mediaClient: MediaClient;
  auditService: AuditService;
  runInTransaction: RunInTransaction;
  logger: Logger;
}

interface Photo {
  key: string;
  sha256: string | null;
  storedSha256: string | null;
  lat: number | null;
  lng: number | null;
  capturedAt: string;
}
interface Line {
  lineNo: number;
  delivered: number;
  short: number;
  damaged: number;
  refused: number;
  reason?: string | null;
}
interface Seal {
  packageId: string;
  result: 'OK' | 'BROKEN' | 'MISSING' | 'MISMATCH';
}

const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...extra } });

const STUCK_MS = 24 * 3_600_000;
const num = (v: { toString(): string } | null) => (v === null ? null : Number(v.toString()));
const isTransient = (e: unknown) => !(e instanceof AppError) || e.statusCode >= 500;

const photosOf = (v: VisitRow) => v.photos as unknown as Record<string, Photo>;
const linesOf = (v: VisitRow) => (v.lines ?? null) as unknown as Line[] | null;

const visitView = (v: VisitRow) => ({
  visitId: v.id,
  shipmentId: v.shipmentId,
  tripId: v.tripId,
  attemptNo: v.attemptNo,
  status: v.status,
  startedAt: v.startedAt.toISOString(),
  arrivedAt: v.arrivedAt?.toISOString() ?? null,
  distanceFromDropM: v.distanceFromDropM,
  otpVerifiedAt: v.otpVerifiedAt?.toISOString() ?? null,
  overrideReason: v.overrideReason,
  seals: (v.seals ?? null) as unknown as Seal[] | null,
  photos: Object.keys(photosOf(v)),
  lines: linesOf(v),
  rxConfirmedLineNos: v.rxConfirmedLineNos,
  receiverName: v.receiverName,
  occurredAt: v.occurredAt?.toISOString() ?? null,
  timeSource: v.timeSource,
  warehouseSync: v.warehouseSync,
  lastError: v.lastError,
  failureReason: v.failureReason,
  deliveredAt: v.deliveredAt?.toISOString() ?? null,
  version: v.version,
});

/**
 * Delivery at the farm (D-67 §3.5–3.7): start → arrive → verify the customer's code (or request
 * help) → seals, photos, lines + Rx, final cold check → confirm. Confirm is a saga: the evidence is
 * frozen (CONFIRMING) and warehouse delivers with `sourceRef` = visit (idempotent); a timeout keeps
 * it CONFIRMING for the sync job, a refusal makes it SYNC_REJECTED (+ exception, LOG override).
 */
export class VisitsService {
  constructor(private readonly deps: Deps) {}

  private get repo(): VisitsRepository {
    return this.deps.visitsRepository;
  }

  /** My running trip that carries this shipment (stop actions). */
  private async tripOf(d: Driver, shipmentId: string) {
    const t = await this.deps.tripsService.activeOf(d.driverId);
    if (t?.status !== 'DEPARTED' || !t.shipmentIds.includes(shipmentId))
      throw new NotFoundError('Stop');
    return t;
  }

  /** The current attempt's visit, locked, in one of `from`. */
  private async current(
    tx: Tx,
    shipmentId: string,
    from: readonly VisitStatus[],
  ): Promise<VisitRow> {
    const latest = await this.repo.latest(shipmentId, tx);
    if (latest === null) throw conflict('STOP_NOT_STARTED', 'Start the stop first');
    const v = await this.repo.lock(tx, latest.id);
    if (v === null) throw new NotFoundError('Stop');
    if (!from.includes(v.status))
      throw conflict('INVALID_STATE', `The stop is ${v.status}`, { status: v.status });
    return v;
  }

  // ── stop ──

  /** Stop detail with the hold banner, the code state and my visit of the current attempt. */
  async stop(d: Driver, shipmentId: string) {
    await this.tripOf(d, shipmentId);
    const [s, visit] = await Promise.all([
      this.deps.warehouseClient.stop(d.driverId, shipmentId),
      this.repo.latest(shipmentId),
    ]);
    const mine = visit !== null && visit.attemptNo === s.attemptNo ? visit : null;
    return {
      ...s,
      receiver: {
        name: s.receiver.name,
        farmName: s.receiver.farmName,
        phoneMasked: mask(s.receiver.phone),
      },
      // Payments are prepaid only (FarmX rule): never anything to collect.
      payment: { prepaid: true, collectionDue: 0 },
      // Not captured at checkout yet (Future).
      deliveryWindow: null,
      clientNotes: null,
      visit: mine === null ? null : visitView(mine),
    };
  }

  /** The receiver's phone, only while the stop is active (PII). */
  async contact(d: Driver, shipmentId: string) {
    await this.tripOf(d, shipmentId);
    const visit = await this.repo.latest(shipmentId);
    if (visit === null || !(ACTIVE as readonly string[]).includes(visit.status))
      throw new ForbiddenError('The phone is shown only while you are at this stop', {
        details: { reason: 'STOP_NOT_ACTIVE' },
      });
    const s = await this.deps.warehouseClient.stop(d.driverId, shipmentId);
    return { name: s.receiver.name, phone: s.receiver.phone };
  }

  /** Out for delivery (the customer gets the code); repeating it is harmless. */
  async start(d: Driver, shipmentId: string) {
    const t = await this.tripOf(d, shipmentId);
    const otp = await this.deps.warehouseClient.startStop(d.driverId, shipmentId);
    const v = await this.deps.runInTransaction(async (tx) => {
      const v = await this.repo.openOrGet(tx, {
        tripId: t.tripId,
        shipmentId,
        attemptNo: otp.attemptNo,
        driverId: d.driverId,
        warehouseId: t.warehouseId,
      });
      await this.deps.auditService.record(tx, driverActorOf(d), {
        action: 'stop.started',
        targetType: 'trip',
        targetId: t.tripId,
        warehouseId: t.warehouseId,
        after: { shipmentId, attemptNo: otp.attemptNo },
      });
      return v;
    });
    await this.deps.tripsService.forget(t.tripId);
    return { ...visitView(v), otp: otp.otp };
  }

  /** At the farm gate: distance to the drop (informational; drop coordinates are not precise yet). */
  async arrive(
    d: Driver,
    shipmentId: string,
    at: { lat: number; lng: number; accuracyM?: number },
  ) {
    await this.tripOf(d, shipmentId);
    const s = await this.deps.warehouseClient.stop(d.driverId, shipmentId);
    const drop =
      s.address.lat === null || s.address.lng === null
        ? null
        : { lat: s.address.lat, lng: s.address.lng };
    return this.deps.runInTransaction(async (tx) => {
      const v = await this.current(tx, shipmentId, ACTIVE);
      if (v.status !== 'STARTED') return visitView(v);
      await this.repo.transition(tx, v.id, ['STARTED'], {
        status: 'ARRIVED',
        arrivedAt: new Date(),
        arrivedLat: at.lat.toFixed(6),
        arrivedLng: at.lng.toFixed(6),
        distanceFromDropM: drop === null ? null : Math.round(kmBetween(at, drop) * 1000),
      });
      return visitView((await this.repo.lock(tx, v.id)) ?? v);
    });
  }

  // ── code ──

  async verifyOtp(d: Driver, shipmentId: string, otp: string) {
    await this.tripOf(d, shipmentId);
    await this.deps.runInTransaction((tx) =>
      this.current(tx, shipmentId, ['STARTED', 'ARRIVED', 'VERIFIED']),
    );
    const state = await this.deps.warehouseClient.verifyOtp(d.driverId, shipmentId, otp);
    await this.deps.runInTransaction(async (tx) => {
      const v = await this.current(tx, shipmentId, ['STARTED', 'ARRIVED', 'VERIFIED']);
      if (v.status !== 'VERIFIED')
        await this.repo.transition(tx, v.id, ['STARTED', 'ARRIVED'], {
          status: 'VERIFIED',
          otpVerifiedAt:
            state.otp?.verifiedAt == null ? new Date() : new Date(state.otp.verifiedAt),
        });
    });
    return { verified: true, attemptsLeft: state.otp?.attemptsLeft ?? null };
  }

  async resendOtp(d: Driver, shipmentId: string) {
    await this.tripOf(d, shipmentId);
    const [state, s] = await Promise.all([
      this.deps.warehouseClient.resendOtp(d.driverId, shipmentId),
      this.deps.warehouseClient.stop(d.driverId, shipmentId),
    ]);
    return {
      resendAvailableAt: state.otp?.resendAvailableAt ?? null,
      resendsLeft: state.otp?.resendsLeft ?? null,
      sentToMasked: mask(s.receiver.phone),
      channels: ['IN_APP'],
    };
  }

  /** "Can not deliver · Request help": the handover goes on without the code; LOG decides. */
  async requestOverride(d: Driver, shipmentId: string, input: { reason: string; note?: string }) {
    await this.tripOf(d, shipmentId);
    return this.deps.runInTransaction(async (tx) => {
      const v = await this.current(tx, shipmentId, ['STARTED', 'ARRIVED', 'AWAITING_OVERRIDE']);
      if (v.status !== 'AWAITING_OVERRIDE')
        await this.repo.transition(tx, v.id, ['STARTED', 'ARRIVED'], {
          status: 'AWAITING_OVERRIDE',
          overrideReason: input.reason,
          overrideNote: input.note ?? null,
        });
      return visitView((await this.repo.lock(tx, v.id)) ?? v);
    });
  }

  // ── handover steps (after the code or a help request) ──

  private readonly HANDOVER: readonly VisitStatus[] = ['VERIFIED', 'AWAITING_OVERRIDE'];

  async seals(
    d: Driver,
    shipmentId: string,
    input: { packages: Seal[]; noDamageLeakShortage: boolean },
  ) {
    const t = await this.tripOf(d, shipmentId);
    const s = await this.deps.warehouseClient.stop(d.driverId, shipmentId);
    const unknown = input.packages.filter(
      (p) => !s.packages.some((b) => b.packageId === p.packageId),
    );
    if (unknown.length > 0) throw refuse('UNKNOWN_SHIPPER', 'A box is not part of this stop');
    const missing = s.packages.filter(
      (b) => !input.packages.some((p) => p.packageId === b.packageId),
    );
    if (missing.length > 0)
      throw refuse('SEALS_INCOMPLETE', 'Check every box', {
        missing: missing.map((b) => b.packageId),
      });
    return this.deps.runInTransaction(async (tx) => {
      const v = await this.current(tx, shipmentId, this.HANDOVER);
      await this.repo.transition(tx, v.id, this.HANDOVER, {
        seals: input.packages as unknown as object[],
        noDamageLeakShortage: input.noDamageLeakShortage,
      });
      const bad = input.packages.filter((p) => p.result !== 'OK');
      if (bad.length > 0)
        await this.deps.exceptionsService.raise(
          tx,
          {
            type: 'SEAL_MISMATCH',
            refType: 'visit',
            refId: v.id,
            severity: 'HIGH',
            title: `Seal problem at ${s.shipmentNo}: refuse the affected lines`,
            warehouseId: t.warehouseId,
            driverId: d.driverId,
            tripId: t.tripId,
            shipmentId,
            details: { packages: bad },
          },
          d.requestId,
        );
      return visitView((await this.repo.lock(tx, v.id)) ?? v);
    });
  }

  /** One farm-gate photo per slot; the app's hash must match the bytes media-service received. */
  async photo(
    d: Driver,
    shipmentId: string,
    slot: string,
    input: { receipt: string; sha256: string; lat?: number; lng?: number; capturedAt: string },
  ) {
    await this.tripOf(d, shipmentId);
    const file = this.deps.mediaClient.verify(
      input.receipt,
      d.userId,
      'body.receipt',
      'logistics_evidence',
      true,
    );
    if (file.sha256 !== null && file.sha256 !== input.sha256.toLowerCase())
      throw refuse('EVIDENCE_HASH_MISMATCH', 'The photo changed on the way; take it again');
    return this.deps.runInTransaction(async (tx) => {
      const v = await this.current(tx, shipmentId, this.HANDOVER);
      const photos: Record<string, Photo> = {
        ...photosOf(v),
        [slot]: {
          key: file.key,
          sha256: file.sha256,
          storedSha256: file.storedSha256,
          lat: input.lat ?? null,
          lng: input.lng ?? null,
          capturedAt: input.capturedAt,
        },
      };
      await this.repo.transition(tx, v.id, this.HANDOVER, { photos: photos as unknown as object });
      return visitView({ ...v, photos: photos as unknown as VisitRow['photos'] });
    });
  }

  /** Every line accounted for (delivered + short + damaged + refused = dispatched); Rx confirmed. */
  async lines(
    d: Driver,
    shipmentId: string,
    input: { lines: Line[]; rxConfirmedLineNos: number[] },
  ) {
    await this.tripOf(d, shipmentId);
    const s = await this.deps.warehouseClient.stop(d.driverId, shipmentId);
    const issues: { lineNo: number; message: string }[] = [];
    for (const l of s.lines) {
      const got = input.lines.find((x) => x.lineNo === l.lineNo);
      const sum = got === undefined ? -1 : got.delivered + got.short + got.damaged + got.refused;
      if (sum !== l.qty)
        issues.push({ lineNo: l.lineNo, message: `must add up to ${String(l.qty)}` });
    }
    if (issues.length > 0)
      throw refuse('LINES_MISMATCH', 'Account for every unit of every line', { lines: issues });
    const rx = s.lines.filter(
      (l) => l.rxRequired && (input.lines.find((x) => x.lineNo === l.lineNo)?.delivered ?? 0) > 0,
    );
    const unconfirmed = rx.filter((l) => !input.rxConfirmedLineNos.includes(l.lineNo));
    if (unconfirmed.length > 0)
      throw refuse('RX_NOT_CONFIRMED', 'Confirm the prescription items with the farmer', {
        lineNos: unconfirmed.map((l) => l.lineNo),
      });
    return this.deps.runInTransaction(async (tx) => {
      const v = await this.current(tx, shipmentId, this.HANDOVER);
      await this.repo.transition(tx, v.id, this.HANDOVER, {
        lines: input.lines as unknown as object[],
        rxConfirmedLineNos: input.rxConfirmedLineNos,
      });
      return visitView({
        ...v,
        lines: input.lines as unknown as VisitRow['lines'],
        rxConfirmedLineNos: input.rxConfirmedLineNos,
      });
    });
  }

  /** Final cold check: one reading per logger box (min and max since the start are required). */
  async temperature(
    d: Driver,
    shipmentId: string,
    input: {
      readings: {
        packageId: string;
        loggerSerial: string;
        currentC: number;
        minC: number | null;
        maxC: number | null;
        readAt: string;
        source: 'MANUAL' | 'BLE' | 'NFC';
      }[];
    },
  ) {
    const t = await this.tripOf(d, shipmentId);
    const s = await this.deps.warehouseClient.stop(d.driverId, shipmentId);
    return this.deps.runInTransaction(async (tx) => {
      const v = await this.current(tx, shipmentId, this.HANDOVER);
      const out = [];
      for (const r of input.readings) {
        const box = s.packages.find((b) => b.packageId === r.packageId);
        if (box?.loggerSerial !== r.loggerSerial.toUpperCase())
          throw refuse('LOGGER_MISMATCH', 'This logger is not on that box', {
            packageId: r.packageId,
          });
        const { reading, created } = await this.deps.readingsService.record(
          tx,
          { ...r, loggerSerial: box.loggerSerial, visitId: v.id, stage: 'HANDOVER' },
          box.tempRange,
        );
        if (created && reading.status === 'EXCURSION')
          await this.deps.exceptionsService.raise(
            tx,
            {
              type: 'TEMP_EXCURSION',
              refType: 'reading',
              refId: reading.readingId,
              severity: 'HIGH',
              title: `Logger ${reading.loggerSerial} out of range at handover (${s.shipmentNo})`,
              warehouseId: t.warehouseId,
              driverId: d.driverId,
              tripId: t.tripId,
              shipmentId,
              details: { visitId: v.id, reading },
            },
            d.requestId,
          );
        out.push(reading);
      }
      return out;
    });
  }

  /** "Ready to hand over": every check with its state; `canConfirm` when nothing blocks. */
  async handover(d: Driver, shipmentId: string) {
    await this.tripOf(d, shipmentId);
    const [s, v, rules] = await Promise.all([
      this.deps.warehouseClient.stop(d.driverId, shipmentId),
      this.repo.latest(shipmentId),
      this.deps.settingsService.get('delivery'),
    ]);
    if (v === null) throw conflict('STOP_NOT_STARTED', 'Start the stop first');
    const readings = await this.deps.readingsService.ofVisit(v.id);
    return {
      ...this.checks(s, v, readings, rules.minPhotos),
      status: v.status,
      lastError: v.lastError,
    };
  }

  private checks(
    s: StopDetail,
    v: VisitRow,
    readings: Awaited<ReturnType<ReadingsService['ofVisit']>>,
    minPhotos: number,
  ) {
    const loggers = s.packages.filter(
      (b) => b.loggerSerial !== null && (b.tempRange.minC !== null || b.tempRange.maxC !== null),
    );
    const lines = linesOf(v);
    const delivering = (lines ?? []).some((l) => l.delivered > 0);
    const perPackageTemp = loggers.map((b) => ({
      packageId: b.packageId,
      loggerSerial: b.loggerSerial,
      status: readings.filter((r) => r.packageId === b.packageId).at(-1)?.status ?? 'MISSING',
    }));
    const tempOk = perPackageTemp.every((p) => p.status === 'COMPLIANT') || !delivering;
    const checks = [
      { key: 'code', done: v.otpVerifiedAt !== null || v.status === 'AWAITING_OVERRIDE' },
      { key: 'seals', done: v.seals !== null },
      { key: 'photos', done: Object.keys(v.photos as object).length >= minPhotos },
      { key: 'lines', done: lines !== null },
      { key: 'temperature', done: tempOk },
    ];
    return {
      receiverName: v.receiverName,
      holdActive: s.holdActive,
      checks,
      perPackageTemp,
      canConfirm:
        !s.holdActive &&
        checks.every((c) => c.done) &&
        (ACTIVE as readonly string[]).includes(v.status),
    };
  }

  // ── confirm saga ──

  /**
   * Confirm Delivery. With a verified code: CONFIRMING → warehouse deliver (sourceRef = visit) →
   * DELIVERED (200) / still CONFIRMING on a timeout (202, the job retries) / SYNC_REJECTED on a
   * refusal (goods may be with the farmer: "Recorded, under review"). After a help request:
   * OVERRIDE_PENDING + OTP_OVERRIDE_REQUESTED (LOG overrides). A repeat returns the current state.
   */
  async confirm(
    d: Driver,
    shipmentId: string,
    input: {
      receiverName: string;
      handoverPoint?: string;
      signatureReceipt?: string;
      capturedAt: string;
    },
    deviceTime: string | undefined,
  ): Promise<{ httpStatus: 200 | 202; body: ReturnType<typeof visitView> }> {
    const t = await this.tripOf(d, shipmentId);
    const latest = await this.repo.latest(shipmentId);
    if (latest !== null && !(ACTIVE as readonly string[]).includes(latest.status)) {
      if (latest.status === 'CONFIRMING') return this.syncDelivery(latest.id);
      return { httpStatus: 200, body: visitView(latest) };
    }
    const [s, rules, shift] = await Promise.all([
      this.deps.warehouseClient.stop(d.driverId, shipmentId),
      this.deps.settingsService.get('delivery'),
      this.deps.shiftsService.openOf(d.driverId),
    ]);
    if (s.holdActive)
      throw new AppError(ErrorCode.CONFLICT, 'On hold: do not hand over', 423, {
        details: { reason: 'ON_HOLD' },
      });
    const signature =
      input.signatureReceipt === undefined
        ? null
        : this.deps.mediaClient.verify(
            input.signatureReceipt,
            d.userId,
            'body.signatureReceipt',
            'logistics_evidence',
            true,
          );
    const receivedAt = new Date();
    const v = await this.deps.runInTransaction(async (tx) => {
      const v = await this.current(tx, shipmentId, this.HANDOVER);
      const readings = await this.deps.readingsService.ofVisit(v.id, tx);
      const c = this.checks(s, v, readings, rules.minPhotos);
      const open = c.checks.filter((x) => !x.done).map((x) => x.key);
      if (open.length > 0)
        throw refuse('HANDOVER_INCOMPLETE', 'Finish every step first', { steps: open });
      const time = handoverTime(input.capturedAt, deviceTime, receivedAt, [
        shift === null ? null : new Date(shift.startedAt.getTime() - 60_000),
        v.arrivedAt ?? v.startedAt,
        v.otpVerifiedAt,
      ]);
      const override = v.status === 'AWAITING_OVERRIDE';
      await this.repo.transition(tx, v.id, [v.status], {
        status: override ? 'OVERRIDE_PENDING' : 'CONFIRMING',
        receiverName: input.receiverName,
        handoverPoint: input.handoverPoint ?? null,
        signatureKey: signature?.key ?? null,
        capturedAt: new Date(input.capturedAt),
        skewMs: time.skewMs,
        occurredAt: time.occurredAt,
        receivedAt,
        timeSource: time.timeSource,
        warehouseSync: override ? null : 'PENDING',
        nextSyncAt: null,
      });
      if (override)
        await this.deps.exceptionsService.raise(
          tx,
          {
            type: 'OTP_OVERRIDE_REQUESTED',
            refType: 'visit',
            refId: v.id,
            severity: 'HIGH',
            title: `Delivery without code at ${s.shipmentNo} (${v.overrideReason ?? 'help'})`,
            warehouseId: t.warehouseId,
            driverId: d.driverId,
            tripId: t.tripId,
            shipmentId,
            details: {
              reason: v.overrideReason,
              note: v.overrideNote,
              receiverName: input.receiverName,
            },
          },
          d.requestId,
        );
      await this.deps.auditService.record(tx, driverActorOf(d), {
        action: override ? 'stop.override_requested' : 'stop.confirmed',
        targetType: 'trip',
        targetId: t.tripId,
        warehouseId: t.warehouseId,
        after: {
          shipmentId,
          visitId: v.id,
          occurredAt: time.occurredAt,
          timeSource: time.timeSource,
        },
      });
      return { id: v.id, override };
    });
    if (v.override) {
      const row = await this.repo.find(v.id);
      if (row === null) throw new NotFoundError('Stop');
      return { httpStatus: 200, body: visitView(row) };
    }
    return this.syncDelivery(v.id);
  }

  /** The evidence warehouse records for a visit (sourceRef = visit id). */
  private async handoverOf(v: VisitRow): Promise<Handover> {
    const lines = linesOf(v) ?? [];
    const readings = await this.deps.readingsService.ofVisit(v.id);
    const latestPerLogger = [
      ...new Map(readings.map((r) => [r.loggerSerial, r] as const)).values(),
    ];
    return {
      sourceRef: v.id,
      receiverName: v.receiverName ?? 'Unknown',
      receivedLines: lines.map((l) => ({ lineNo: l.lineNo, qty: l.delivered })),
      mediaKeys: Object.values(photosOf(v)).map((p) => p.key),
      signatureKey: v.signatureKey,
      lat: num(v.arrivedLat),
      lng: num(v.arrivedLng),
      occurredAt: (v.occurredAt ?? v.receivedAt ?? new Date()).toISOString(),
      tempStatus:
        latestPerLogger.length === 0
          ? null
          : latestPerLogger.every((r) => r.status === 'COMPLIANT')
            ? 'COMPLIANT'
            : latestPerLogger.some((r) => r.status === 'EXCURSION')
              ? 'EXCURSION'
              : 'DATA_INCOMPLETE',
      arrivalTempC:
        latestPerLogger.length === 0
          ? null
          : Math.max(...latestPerLogger.map((r) => r.currentC ?? -99)),
      handoverPoint: v.handoverPoint,
    };
  }

  /** One push of a CONFIRMING visit to warehouse (request and sync job). */
  async syncDelivery(
    visitId: string,
  ): Promise<{ httpStatus: 200 | 202; body: ReturnType<typeof visitView> }> {
    const v = await this.repo.find(visitId);
    if (v === null) throw new NotFoundError('Stop');
    if (v.status !== 'CONFIRMING') return { httpStatus: 200, body: visitView(v) };
    try {
      await this.deps.warehouseClient.deliver(v.driverId, v.shipmentId, await this.handoverOf(v));
      await this.deps.runInTransaction(async (tx) => {
        if (
          await this.repo.transition(tx, v.id, ['CONFIRMING'], {
            status: 'DELIVERED',
            deliveredAt: new Date(),
            warehouseSync: 'DONE',
            lastError: null,
          })
        )
          await this.deps.auditService.record(tx, SYSTEM, {
            action: 'stop.delivered',
            targetType: 'trip',
            targetId: v.tripId,
            warehouseId: v.warehouseId,
            after: { shipmentId: v.shipmentId, visitId: v.id },
          });
      });
      await this.deps.tripsService.forget(v.tripId);
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
      await this.deps.runInTransaction(async (tx) => {
        if (isTransient(error)) {
          const attempts = v.syncAttempts + 1;
          await this.repo.transition(tx, v.id, ['CONFIRMING'], {
            syncAttempts: attempts,
            nextSyncAt: new Date(Date.now() + nextSyncDelayMs(attempts)),
            lastError: message,
          });
          if (Date.now() - (v.receivedAt ?? v.updatedAt).getTime() > STUCK_MS)
            await this.raiseSync(tx, v, 'DELIVERY_SYNC_STUCK', message);
          return;
        }
        await this.repo.transition(tx, v.id, ['CONFIRMING'], {
          status: 'SYNC_REJECTED',
          warehouseSync: 'REJECTED',
          lastError: message,
        });
        await this.raiseSync(tx, v, 'DELIVERY_SYNC_REJECTED', message);
      });
    }
    const row = await this.repo.find(visitId);
    if (row === null) throw new NotFoundError('Stop');
    return { httpStatus: row.status === 'CONFIRMING' ? 202 : 200, body: visitView(row) };
  }

  private raiseSync(tx: Tx, v: VisitRow, type: string, message: string) {
    return this.deps.exceptionsService.raise(
      tx,
      {
        type,
        refType: 'visit',
        refId: v.id,
        severity: 'HIGH',
        title:
          type === 'DELIVERY_SYNC_REJECTED'
            ? 'Delivery recorded by the driver but refused by warehouse'
            : 'Delivery not confirmed in warehouse for 24 h',
        warehouseId: v.warehouseId,
        driverId: v.driverId,
        tripId: v.tripId,
        shipmentId: v.shipmentId,
        details: { visitId: v.id, error: message },
      },
      v.id,
    );
  }

  // ── cannot deliver ──

  async failureReasons() {
    return (await this.deps.settingsService.get('delivery')).failureReasons.filter((r) => r.active);
  }

  async contactAttempt(d: Driver, shipmentId: string, input: { channel: string; outcome: string }) {
    await this.tripOf(d, shipmentId);
    return this.deps.runInTransaction(async (tx) => {
      const v = await this.current(tx, shipmentId, ACTIVE);
      const row = await this.repo.addContact(tx, {
        visitId: v.id,
        channel: input.channel,
        outcome: input.outcome,
      });
      return { contactId: row.id, at: row.at.toISOString() };
    });
  }

  /**
   * Cannot deliver: the reason's rules (photo, contact attempts), then warehouse records the failed
   * attempt (idempotent per attempt). A timeout keeps it FAILING for the sync job. LOG decides
   * the next step (re-attempt / return) in the warehouse exceptions screen.
   */
  async fail(
    d: Driver,
    shipmentId: string,
    input: {
      reasonCode: string;
      note?: string;
      photoReceipts?: string[];
      lat?: number;
      lng?: number;
    },
  ) {
    await this.tripOf(d, shipmentId);
    const reason = (await this.failureReasons()).find((r) => r.code === input.reasonCode);
    if (reason === undefined) throw refuse('UNKNOWN_REASON', 'Pick a reason from the list');
    if (reason.requiresPhoto && (input.photoReceipts ?? []).length === 0)
      throw refuse('PHOTO_REQUIRED', 'Add a photo for this reason');
    const photos = (input.photoReceipts ?? []).map((r, i) =>
      this.deps.mediaClient.verify(
        r,
        d.userId,
        `body.photoReceipts.${String(i)}`,
        'logistics_evidence',
        true,
      ),
    );
    const v = await this.deps.runInTransaction(async (tx) => {
      const v = await this.current(tx, shipmentId, [...ACTIVE, 'FAILING']);
      if (v.status === 'FAILING') return v;
      const contacts = await this.repo.contacts(v.id, tx);
      if (contacts.length < reason.minContactAttempts)
        throw refuse(
          'CONTACT_ATTEMPTS_REQUIRED',
          `Call the farmer at least ${String(reason.minContactAttempts)} times first`,
          {
            required: reason.minContactAttempts,
            done: contacts.length,
          },
        );
      await this.repo.transition(tx, v.id, ACTIVE, {
        status: 'FAILING',
        failureReason: reason.code,
        failureNote: input.note ?? null,
        failurePhotos: photos.map((p) => ({ key: p.key, sha256: p.sha256 })),
        failedAt: new Date(),
        warehouseSync: 'PENDING',
      });
      await this.deps.auditService.record(tx, driverActorOf(d), {
        action: 'stop.failed',
        targetType: 'trip',
        targetId: v.tripId,
        warehouseId: v.warehouseId,
        after: { shipmentId, visitId: v.id, reason: reason.code },
      });
      return v;
    });
    const out = await this.syncFailure(v.id);
    return {
      ...out,
      proposedAction: reason.proposedAction,
      message: 'LOG will confirm the next step',
    };
  }

  async syncFailure(visitId: string) {
    const v = await this.repo.find(visitId);
    if (v === null) throw new NotFoundError('Stop');
    if (v.status !== 'FAILING') return visitView(v);
    const reasons = (await this.deps.settingsService.get('delivery')).failureReasons;
    const label =
      reasons.find((r) => r.code === v.failureReason)?.label ?? v.failureReason ?? 'failed';
    try {
      await this.deps.warehouseClient.fail(v.driverId, v.shipmentId, {
        attemptNo: v.attemptNo,
        reason: `${v.failureReason ?? 'OTH-99'} ${label}`,
        note: v.failureNote,
      });
      await this.deps.runInTransaction((tx) =>
        this.repo.transition(tx, v.id, ['FAILING'], {
          status: 'FAILED',
          warehouseSync: 'DONE',
          lastError: null,
        }),
      );
      await this.deps.tripsService.forget(v.tripId);
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
      await this.deps.runInTransaction(async (tx) => {
        if (isTransient(error)) {
          await this.repo.transition(tx, v.id, ['FAILING'], {
            syncAttempts: v.syncAttempts + 1,
            nextSyncAt: new Date(Date.now() + nextSyncDelayMs(v.syncAttempts + 1)),
            lastError: message,
          });
          return;
        }
        await this.repo.transition(tx, v.id, ['FAILING'], {
          status: 'FAILED',
          warehouseSync: 'REJECTED',
          lastError: message,
        });
        await this.raiseSync(tx, v, 'DELIVERY_SYNC_REJECTED', message);
      });
    }
    const row = await this.repo.find(visitId);
    if (row === null) throw new NotFoundError('Stop');
    return visitView(row);
  }

  /** Every minute: push CONFIRMING / FAILING visits whose retry time has come. */
  async syncDue(): Promise<{ pushed: number }> {
    const rows = await this.repo.dueForSync(new Date(), 50);
    for (const v of rows)
      try {
        if (v.status === 'CONFIRMING') await this.syncDelivery(v.id);
        else await this.syncFailure(v.id);
      } catch (err) {
        this.deps.logger.warn({ err, visitId: v.id }, 'visit sync failed');
      }
    return { pushed: rows.length };
  }

  /** "Delivered with care" receipt of my last attempt at this stop. */
  async receipt(d: Driver, shipmentId: string) {
    const v = await this.repo.latest(shipmentId);
    if (v?.driverId !== d.driverId) throw new NotFoundError('Stop');
    const readings = await this.deps.readingsService.ofVisit(v.id);
    return {
      ...visitView(v),
      photosCount: Object.keys(v.photos as object).length,
      readings,
      underReview: v.status === 'SYNC_REJECTED' || v.status === 'OVERRIDE_PENDING',
    };
  }

  /** Visits of some trips (end-of-shift sheet). */
  async ofTrips(tripIds: readonly string[]): Promise<VisitRow[]> {
    const out: VisitRow[] = [];
    for (const id of tripIds) out.push(...(await this.repo.ofTrip(id)));
    return out;
  }

  // ── LOG (panels) ──

  /** Visits needing LOG (override pending, refused, confirming) or of one trip. */
  async list(
    caller: Caller,
    q: { warehouseId?: string; status?: string; tripId?: string; cursor?: string; limit: number },
  ) {
    const rows = await this.repo.list(
      {
        ...listWhere(caller, 'logistics.exceptions_manage', q.warehouseId),
        ...(q.tripId === undefined
          ? {
              status:
                q.status === undefined
                  ? { in: ['OVERRIDE_PENDING', 'SYNC_REJECTED', 'CONFIRMING'] }
                  : (q.status as VisitStatus),
            }
          : { tripId: q.tripId }),
      },
      q.cursor,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    return {
      items: page.map(visitView),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /** Evidence of one visit: signed photo links, readings, contacts, seals, lines, timeline. */
  async evidence(caller: Caller, id: string) {
    const v = await this.repo.find(id);
    if (v === null || !caller.access.can('logistics.exceptions_manage', v.warehouseId))
      throw new NotFoundError('Visit');
    const photos = photosOf(v);
    const keys = [
      ...Object.values(photos).map((p) => p.key),
      ...(v.signatureKey === null ? [] : [v.signatureKey]),
    ];
    const [urls, readings, contacts] = await Promise.all([
      this.deps.mediaClient.signRead(keys),
      this.deps.readingsService.ofVisit(v.id),
      this.repo.contacts(v.id),
    ]);
    return {
      ...visitView(v),
      photos: Object.entries(photos).map(([slot, p]) => ({ slot, ...p, url: urls[p.key] ?? null })),
      signatureUrl: v.signatureKey === null ? null : (urls[v.signatureKey] ?? null),
      readings,
      contacts: contacts.map((c) => ({
        channel: c.channel,
        outcome: c.outcome,
        at: c.at.toISOString(),
      })),
      timeline: {
        capturedAt: v.capturedAt?.toISOString() ?? null,
        skewMs: v.skewMs,
        receivedAt: v.receivedAt?.toISOString() ?? null,
      },
    };
  }

  /**
   * LOG override-deliver (dispatcher called the farmer): OVERRIDE_PENDING or SYNC_REJECTED → warehouse
   * delivers by override with the driver's stored evidence (second approval in W3.10) → DELIVERED.
   */
  async overrideDeliver(caller: Caller, shipmentId: string, reason: string) {
    if (!caller.access.isGlobal('logistics.delivery_override')) throw new ForbiddenError();
    const v = await this.repo.latest(shipmentId);
    if (v === null) throw new NotFoundError('Stop');
    if (v.status !== 'OVERRIDE_PENDING' && v.status !== 'SYNC_REJECTED')
      throw conflict('NOT_OVERRIDABLE', `The stop is ${v.status}`, { status: v.status });
    await this.deps.warehouseClient.override(v.driverId, shipmentId, {
      ...(await this.handoverOf(v)),
      actorUserId: caller.userId,
      reason,
    });
    return this.deps.runInTransaction(async (tx) => {
      await this.repo.transition(tx, v.id, ['OVERRIDE_PENDING', 'SYNC_REJECTED'], {
        status: 'DELIVERED',
        deliveredAt: new Date(),
        warehouseSync: 'DONE',
        lastError: null,
      });
      for (const type of [
        'OTP_OVERRIDE_REQUESTED',
        'DELIVERY_SYNC_REJECTED',
        'DELIVERY_SYNC_STUCK',
      ])
        await this.deps.exceptionsService.resolveFor(
          tx,
          { type, refType: 'visit', refId: v.id },
          caller.userId,
          `Override: ${reason}`,
        );
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'stop.override_delivered',
        targetType: 'trip',
        targetId: v.tripId,
        warehouseId: v.warehouseId,
        after: { shipmentId, visitId: v.id },
        reason,
      });
      return { visitId: v.id, status: 'DELIVERED' as const };
    });
  }

  /** Live board: running trips in scope with the driver's last position and stop progress. */
  async live(caller: Caller, q: { warehouseId?: string }) {
    const trips = await this.deps.tripsService.running(
      listWhere(caller, 'logistics.exceptions_manage', q.warehouseId),
    );
    const [counts, names] = await Promise.all([
      this.repo.countsByTrip(trips.map((t) => t.tripId)),
      this.deps.warehouseClient.drivers([
        ...new Set(trips.flatMap((t) => (t.driverId === null ? [] : [t.driverId]))),
      ]),
    ]);
    const shifts = await Promise.all(
      trips.map((t) =>
        t.driverId === null ? Promise.resolve(null) : this.deps.shiftsService.openOf(t.driverId),
      ),
    );
    return trips.map((t, i) => {
      const sh = shifts[i] ?? null;
      const mine = counts.filter((c) => c.tripId === t.tripId);
      const by = (s: string) =>
        mine.filter((c) => c.status === s).reduce((n, c) => n + c._count._all, 0);
      return {
        tripId: t.tripId,
        tripNo: t.tripNo,
        warehouseId: t.warehouseId,
        driver:
          t.driverId === null
            ? null
            : { driverId: t.driverId, name: names.get(t.driverId)?.name ?? null },
        departedAt: t.departedAt?.toISOString() ?? null,
        stops: t.shipmentIds.length,
        delivered: by('DELIVERED'),
        failed: by('FAILED'),
        pendingSync:
          by('CONFIRMING') + by('FAILING') + by('OVERRIDE_PENDING') + by('SYNC_REJECTED'),
        lastPosition:
          sh?.lastPingAt == null
            ? null
            : { lat: num(sh.lastLat), lng: num(sh.lastLng), at: sh.lastPingAt.toISOString() },
      };
    });
  }

  /** D-76 #63: visits that delivered in the range (cold-chain metrics). */
  deliveredIn(range: { gte: Date; lt: Date }): Promise<{ id: string; warehouseId: string }[]> {
    return this.repo.deliveredIn(range.gte, range.lt);
  }
}

/** `+91 98•••••210` style: never the full number outside an active stop. */
const mask = (phone: string | null) =>
  phone === null
    ? null
    : phone.length <= 6
      ? '••••'
      : `${phone.slice(0, 5)}•••••${phone.slice(-3)}`;
