import { AppError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import type { DispatchTripChangedV1 } from '@farmx/infra/events';

import { emitLogisticsEvent } from '../../adapters/events.js';
import type { MediaClient } from '../../adapters/media-client.js';
import type { Drop, Manifest, WarehouseClient } from '../../adapters/warehouse-client.js';
import { type Caller, type Driver, actorOf, driverActorOf } from '../../middleware/guards.js';
import { conflict, versionConflict } from '../../middleware/http.js';
import { listWhere } from '../../middleware/scope.js';
import { type AuditService, SYSTEM } from '../audit/index.js';
import type { DriversService } from '../drivers/index.js';
import type { ExceptionsService } from '../exceptions/index.js';
import type { ReadingsService } from '../readings/index.js';
import type { SettingsService } from '../settings/index.js';
import type { ShiftsService } from '../shifts/index.js';
import type { TripViewRow, TripsService } from '../trips/index.js';
import type { VisitsService } from '../visits/index.js';
import type {
  CustodyRepository,
  CustodyRow,
  CustodyStatus,
  IssueRow,
} from './custody.repository.js';

interface Deps {
  custodyRepository: CustodyRepository;
  tripsService: TripsService;
  shiftsService: ShiftsService;
  readingsService: ReadingsService;
  exceptionsService: ExceptionsService;
  settingsService: SettingsService;
  warehouseClient: WarehouseClient;
  mediaClient: MediaClient;
  auditService: AuditService;
  driversService: DriversService;
  visitsService: VisitsService;
  runInTransaction: RunInTransaction;
  logger: Logger;
}

const KEY = 'logistics.custody_ack';
const COLD_KEY = 'logistics.consignment_view';
const OPEN_TRIP = ['PLANNED', 'LOADING'];

const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...extra } });

/** One box as custody sees it (from the warehouse manifest). */
export interface Box {
  packageId: string;
  boxNo: number;
  /** Label printed on the box: `<shipmentNo>-<boxNo>`. */
  label: string;
  shipperTag: string | null;
  loggerSerial: string | null;
  sealNo: string | null;
  shipmentId: string;
  shipmentNo: string;
  cold: boolean;
  holdActive: boolean;
  tempRange: { minC: number | null; maxC: number | null };
}

/** D-67 Phase 7: boxes of one node drop (transfer boxes; label `<trNo>-<boxNo>`). */
export const dropBoxes = (drop: Drop): Box[] =>
  drop.packages.map((p) => ({
    packageId: p.packageId,
    boxNo: p.boxNo,
    label: `${p.trNo}-${String(p.boxNo)}`,
    shipperTag: p.shipperTag,
    loggerSerial: p.loggerSerial,
    sealNo: p.sealNo,
    shipmentId: p.transferId,
    shipmentNo: p.trNo,
    cold: p.loggerSerial !== null,
    holdActive: false,
    tempRange: p.tempRange,
  }));

/** Every box loaded at the origin: shipment boxes + transfer boxes (TRANSFER trips). */
export const boxesOf = (m: Manifest): Box[] => [
  ...(m.drops ?? []).flatMap(dropBoxes),
  ...m.stops.flatMap((s) =>
    s.packages.map((p) => ({
      packageId: p.packageId,
      boxNo: p.boxNo,
      label: `${s.shipmentNo}-${String(p.boxNo)}`,
      shipperTag: p.shipperTag,
      loggerSerial: p.loggerSerial,
      sealNo: p.sealNo,
      shipmentId: s.shipmentId,
      shipmentNo: s.shipmentNo,
      cold: s.cold,
      holdActive: s.holdActive,
      tempRange: p.tempRange,
    })),
  ),
];

/** Where a custody happens: PICKUP at the origin node, DROP at a destination node. */
interface Stop {
  kind: 'PICKUP' | 'DROP';
  stopRef: string;
  warehouseId: string;
  node: Manifest['warehouse'];
  boxes: Box[];
}

/** A scanned code → box: shipper tag, box label `<shipmentNo>-<n>` or `<shipmentNo>/<n>`. Printed labels pad the box number (`-01`). */
export const matchBox = (boxes: readonly Box[], raw: string): Box | undefined => {
  const code = raw.trim().toUpperCase().replace('/', '-');
  const label = code.replace(/-0+(\d+)$/, '-$1');
  return boxes.find((b) => b.shipperTag === code || b.label === code || b.label === label);
};

/** A box that needs a logger reading at pickup (it has a logger and a range). */
const needsReading = (b: Box) =>
  b.loggerSerial !== null && (b.tempRange.minC !== null || b.tempRange.maxC !== null);

const num = (v: { toString(): string } | null) => (v === null ? null : Number(v.toString()));

const issueView = (i: IssueRow) => ({
  issueId: i.id,
  type: i.type,
  packageIds: i.packageIds,
  note: i.note,
  photos: (i.photos as { key: string }[]).length,
  status: i.status,
  resolution: i.resolution,
  resolutionNote: i.resolutionNote,
  resolvedAt: i.resolvedAt?.toISOString() ?? null,
  createdAt: i.createdAt.toISOString(),
});

/**
 * Pickup custody (D-67 §3.3, PRD BR-09 dual acknowledgement): the driver scans every box, confirms
 * the condition, reads each logger and submits; the node supervisor confirms (ACCEPTED → warehouse
 * issues the assets, `logistics.custody_changed.v1`) or sends it back to DRAFT. A reassignment or a
 * cancelled trip cancels the live custody (the new driver picks up again).
 */
export class CustodyService {
  constructor(private readonly deps: Deps) {}

  private get repo(): CustodyRepository {
    return this.deps.custodyRepository;
  }

  private stopOf(kind: string, stopRef: string, t: TripViewRow, m: Manifest): Stop {
    if (kind === 'PICKUP')
      return {
        kind: 'PICKUP',
        stopRef: t.warehouseId,
        warehouseId: t.warehouseId,
        node: m.warehouse,
        boxes: boxesOf(m),
      };
    const drop = (m.drops ?? []).find((x) => x.stopRef === stopRef);
    if (drop === undefined) throw new NotFoundError('Drop');
    return {
      kind: 'DROP',
      stopRef,
      warehouseId: stopRef,
      node: drop.warehouse,
      boxes: dropBoxes(drop),
    };
  }

  /**
   * My trip + its manifest + the custody stop. A pickup is written before departure; a node drop
   * (D-67 Phase 7, `stopRef` = destination warehouse) while the trip is on the road.
   */
  private async tripOf(d: Driver, tripId: string, forWrite: boolean, stopRef?: string) {
    const t = await this.deps.tripsService.mine(d.driverId, tripId);
    const kind = stopRef === undefined ? 'PICKUP' : 'DROP';
    const open = kind === 'PICKUP' ? OPEN_TRIP.includes(t.status) : t.status === 'DEPARTED';
    if (forWrite && !open)
      throw conflict('TRIP_NOT_OPEN', `The trip is ${t.status}`, { status: t.status });
    const m = await this.deps.tripsService.manifest(d.driverId, tripId);
    return { t, m, stop: this.stopOf(kind, stopRef ?? t.warehouseId, t, m) };
  }

  // ── driver ──

  /** The pickup stepper: Scan → Condition → Temperature → Accept (`step`), with every box. */
  async view(d: Driver, tripId: string, stopRef?: string) {
    const { t, stop } = await this.tripOf(d, tripId, false, stopRef);
    const c = await this.repo.live(tripId, stop.kind, stop.stopRef);
    return this.assemble(c, t, stop);
  }

  private async assemble(c: CustodyRow | null, t: TripViewRow, stop: Stop) {
    const { boxes } = stop;
    const [scans, issues, readings, rules] = await Promise.all([
      c === null ? [] : this.repo.scans(c.id),
      c === null ? [] : this.repo.issues(c.id),
      c === null ? [] : this.deps.readingsService.ofCustody(c.id),
      this.deps.settingsService.get('custody'),
    ]);
    const scanned = new Set(scans.map((s) => s.packageId));
    const expected = boxes.filter((b) => !b.holdActive);
    const checks = (c?.checks ?? []) as { key: string; ok: boolean }[];
    const checksDone = rules.conditionItems.every((i) =>
      checks.some((x) => x.key === i.key && x.ok),
    );
    const readingFor = (b: Box) =>
      readings.filter((r) => r.packageId === b.packageId).at(-1)?.status === 'COMPLIANT';
    const step =
      c === null
        ? 'SCAN'
        : c.status !== 'DRAFT'
          ? 'DONE'
          : expected.some((b) => !scanned.has(b.packageId))
            ? 'SCAN'
            : !checksDone
              ? 'CONDITION'
              : expected.some((b) => needsReading(b) && !readingFor(b))
                ? 'TEMPERATURE'
                : 'ACCEPT';
    return {
      custodyId: c?.id ?? null,
      kind: stop.kind,
      stopRef: stop.stopRef,
      status: c?.status ?? 'NOT_STARTED',
      step,
      node: stop.node,
      tripId: t.tripId,
      tripNo: t.tripNo,
      tripStatus: t.status,
      expectedCount: expected.length,
      scannedCount: expected.filter((b) => scanned.has(b.packageId)).length,
      boxes: boxes.map((b) => ({
        ...b,
        scanned: scanned.has(b.packageId),
        needsReading: needsReading(b),
      })),
      conditionItems: rules.conditionItems,
      checks,
      issues: issues.map(issueView),
      readings,
      rejectReason: c?.rejectReason ?? null,
      mileageStartKm: c?.mileageStartKm ?? null,
      submittedAt: c?.submittedAt?.toISOString() ?? null,
      decidedAt: c?.decidedAt?.toISOString() ?? null,
      version: c?.version ?? null,
    };
  }

  /** The live DRAFT (created on the first scan) under the row lock. */
  private async draft(tx: Tx, d: Driver, t: TripViewRow, stop: Stop, create: boolean) {
    const { boxes } = stop;
    const existing = await this.repo.live(t.tripId, stop.kind, stop.stopRef, tx);
    if (existing === null && !create)
      throw conflict('CUSTODY_NOT_STARTED', 'Scan the first box to start the pickup');
    const c =
      existing ??
      (await this.repo.openOrGet(tx, {
        tripId: t.tripId,
        kind: stop.kind,
        stopRef: stop.stopRef,
        warehouseId: stop.warehouseId,
        driverId: d.driverId,
        vehicleId: t.vehicleId,
        assignmentVersion: t.assignmentVersion,
        expectedCount: boxes.filter((b) => !b.holdActive).length,
      }));
    const locked = await this.repo.lock(tx, c.id);
    if (locked?.status !== 'DRAFT')
      throw conflict('CUSTODY_LOCKED', `The pickup is ${locked?.status ?? 'gone'}`, {
        status: locked?.status,
      });
    if (existing === null && stop.kind === 'PICKUP')
      await this.deps.tripsService.setCustodyStatus(tx, t.tripId, 'DRAFT');
    return locked;
  }

  /** Step 1: scan a box (shipper tag or box label). */
  async scan(d: Driver, tripId: string, code: string, stopRef?: string) {
    const { t, stop } = await this.tripOf(d, tripId, true, stopRef);
    const { boxes } = stop;
    const box = matchBox(boxes, code);
    if (box === undefined)
      throw refuse('UNKNOWN_SHIPPER', 'This box is not on your trip', { code });
    if (box.holdActive)
      throw refuse('SHIPMENT_ON_HOLD', `Shipment ${box.shipmentNo} is on hold: do not load it`, {
        shipmentNo: box.shipmentNo,
      });
    const c = await this.deps.runInTransaction(async (tx) => {
      const c = await this.draft(tx, d, t, stop, true);
      if (
        !(await this.repo.addScan(tx, {
          custodyId: c.id,
          packageId: box.packageId,
          shipmentId: box.shipmentId,
          code: code.trim().toUpperCase(),
        }))
      )
        throw conflict('ALREADY_SCANNED', `${box.label} is already scanned`, {
          packageId: box.packageId,
        });
      return c;
    });
    return this.assemble(c, t, stop);
  }

  async unscan(d: Driver, tripId: string, packageId: string, stopRef?: string) {
    const { t, stop } = await this.tripOf(d, tripId, true, stopRef);
    const c = await this.deps.runInTransaction(async (tx) => {
      const c = await this.draft(tx, d, t, stop, false);
      if (!(await this.repo.removeScan(tx, c.id, packageId))) throw new NotFoundError('Scan');
      return c;
    });
    return this.assemble(c, t, stop);
  }

  /** Step 2: condition checks (every item of the `custody` setting). */
  async condition(
    d: Driver,
    tripId: string,
    checks: { key: string; ok: boolean }[],
    stopRef?: string,
  ) {
    const { t, stop } = await this.tripOf(d, tripId, true, stopRef);
    const rules = await this.deps.settingsService.get('custody');
    const unknown = checks.filter((x) => !rules.conditionItems.some((i) => i.key === x.key));
    if (unknown.length > 0)
      throw refuse('UNKNOWN_CHECK', 'Unknown condition check', { keys: unknown.map((x) => x.key) });
    const c = await this.deps.runInTransaction(async (tx) => {
      const c = await this.draft(tx, d, t, stop, false);
      await this.repo.transition(tx, c.id, ['DRAFT'], null, { checks });
      return { ...c, checks };
    });
    return this.assemble(c, t, stop);
  }

  /** "Report damage or missing goods": blocks submit until the supervisor resolves it. */
  async raiseIssue(
    d: Driver,
    tripId: string,
    input: { type: string; packageIds: string[]; note?: string; photoReceipts?: string[] },
    stopRef?: string,
  ) {
    const { t, stop } = await this.tripOf(d, tripId, true, stopRef);
    const { boxes } = stop;
    const unknown = input.packageIds.filter((id) => !boxes.some((b) => b.packageId === id));
    if (unknown.length > 0)
      throw refuse('UNKNOWN_SHIPPER', 'A box is not on your trip', { packageIds: unknown });
    const photos = (input.photoReceipts ?? []).map((r, i) =>
      this.deps.mediaClient.verify(
        r,
        d.userId,
        `body.photoReceipts.${String(i)}`,
        'logistics_evidence',
        true,
      ),
    );
    const c = await this.deps.runInTransaction(async (tx) => {
      const c = await this.draft(tx, d, t, stop, true);
      const issue = await this.repo.addIssue(tx, {
        custodyId: c.id,
        type: input.type,
        packageIds: input.packageIds,
        note: input.note ?? null,
        photos: photos.map((p) => ({ key: p.key, sha256: p.sha256, storedSha256: p.storedSha256 })),
      });
      await this.deps.exceptionsService.raise(
        tx,
        {
          type: 'CUSTODY_ISSUE',
          refType: 'custody_issue',
          refId: issue.id,
          severity: 'HIGH',
          title: `${stop.kind === 'PICKUP' ? 'Pickup' : 'Node drop'} ${input.type.toLowerCase().replace('_', ' ')} reported on ${t.tripNo}`,
          warehouseId: stop.warehouseId,
          driverId: d.driverId,
          tripId,
          details: {
            custodyId: c.id,
            type: input.type,
            packageIds: input.packageIds,
            note: input.note ?? null,
          },
        },
        d.requestId,
      );
      return c;
    });
    return this.assemble(c, t, stop);
  }

  /** Step 3: one logger reading per cold box (out of range → TEMP_EXCURSION exception). */
  async reading(
    d: Driver,
    tripId: string,
    input: {
      packageId: string;
      loggerSerial: string;
      currentC: number;
      minC?: number | null;
      maxC?: number | null;
      loggerStarted: boolean;
      batteryPct?: number | null;
      readAt: string;
      source: 'MANUAL' | 'BLE' | 'NFC';
      photoReceipt?: string;
    },
    stopRef?: string,
  ) {
    const { t, stop } = await this.tripOf(d, tripId, true, stopRef);
    const { boxes } = stop;
    const box = boxes.find((b) => b.packageId === input.packageId);
    if (box === undefined) throw refuse('UNKNOWN_SHIPPER', 'This box is not on your trip');
    if (box.loggerSerial !== input.loggerSerial.toUpperCase())
      throw refuse('LOGGER_MISMATCH', `This box carries logger ${box.loggerSerial ?? '(none)'}`, {
        expected: box.loggerSerial,
      });
    const photo =
      input.photoReceipt === undefined
        ? null
        : this.deps.mediaClient.verify(
            input.photoReceipt,
            d.userId,
            'body.photoReceipt',
            'logistics_evidence',
            true,
          );
    return this.deps.runInTransaction(async (tx) => {
      const c = await this.draft(tx, d, t, stop, false);
      const scans = await this.repo.scans(c.id, tx);
      if (!scans.some((s) => s.packageId === box.packageId))
        throw conflict('NOT_SCANNED', `Scan ${box.label} first`);
      const { reading, created } = await this.deps.readingsService.record(
        tx,
        {
          custodyId: c.id,
          packageId: box.packageId,
          loggerSerial: box.loggerSerial ?? input.loggerSerial,
          stage: stop.kind,
          currentC: input.currentC,
          minC: input.minC ?? null,
          maxC: input.maxC ?? null,
          loggerStarted: input.loggerStarted,
          batteryPct: input.batteryPct ?? null,
          readAt: input.readAt,
          source: input.source,
          photoKey: photo?.key ?? null,
          photoSha256: photo?.sha256 ?? null,
        },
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
            title: `Logger ${reading.loggerSerial} at ${String(reading.currentC)} °C at ${stop.kind === 'PICKUP' ? 'pickup' : 'the node drop'} (${box.label})`,
            warehouseId: stop.warehouseId,
            driverId: d.driverId,
            tripId,
            // Transfer boxes carry a transfer id here, never a shipment.
            shipmentId: t.shipmentIds.includes(box.shipmentId) ? box.shipmentId : null,
            details: { custodyId: c.id, stage: stop.kind, reading },
          },
          d.requestId,
        );
      return reading;
    });
  }

  /** Step 4: submit to the supervisor (every box scanned, checks OK, no open issue, loggers OK). */
  async submit(
    d: Driver,
    tripId: string,
    input: { mileageStartKm?: number; lat: number; lng: number },
    stopRef?: string,
  ) {
    const { t, stop } = await this.tripOf(d, tripId, true, stopRef);
    const { boxes } = stop;
    const shift = await this.deps.shiftsService.openOf(d.driverId);
    if (shift === null) throw conflict('SHIFT_REQUIRED', 'Start your shift first');
    if (t.vehicleId !== null && shift.vehicleId !== t.vehicleId)
      throw conflict(
        'VEHICLE_MISMATCH',
        'Your shift vehicle is not the trip vehicle; call Dispatch',
      );
    const rules = await this.deps.settingsService.get('custody');
    const c = await this.deps.runInTransaction(async (tx) => {
      const c = await this.draft(tx, d, t, stop, false);
      const [scans, issues, readings] = await Promise.all([
        this.repo.scans(c.id, tx),
        this.repo.issues(c.id, tx),
        this.deps.readingsService.ofCustody(c.id, tx),
      ]);
      const expected = boxes.filter((b) => !b.holdActive);
      const missing = expected.filter((b) => !scans.some((s) => s.packageId === b.packageId));
      if (missing.length > 0)
        throw refuse('SCANS_INCOMPLETE', 'Scan every box first', {
          missing: missing.map((b) => b.label),
        });
      const checks = (c.checks ?? []) as { key: string; ok: boolean }[];
      const notOk = rules.conditionItems.filter(
        (i) => !checks.some((x) => x.key === i.key && x.ok),
      );
      if (notOk.length > 0)
        throw refuse(
          'CONDITION_INCOMPLETE',
          'Confirm every condition check (report damage as an issue)',
          {
            keys: notOk.map((i) => i.key),
          },
        );
      if (issues.some((i) => i.status === 'OPEN'))
        throw conflict('OPEN_ISSUES', 'A reported issue is waiting for the supervisor');
      const loggers = expected.filter(needsReading);
      const unread = loggers.filter(
        (b) => readings.filter((r) => r.packageId === b.packageId).at(-1)?.status !== 'COMPLIANT',
      );
      if (unread.length > 0)
        throw refuse('READINGS_INCOMPLETE', 'Read every logger (in range)', {
          loggers: unread.map((b) => b.loggerSerial),
        });
      const excursions = await this.deps.exceptionsService.openOf(
        tx,
        'reading',
        readings.map((r) => r.readingId),
        'TEMP_EXCURSION',
      );
      if (excursions.length > 0)
        throw conflict(
          'TEMP_EXCURSION',
          'A temperature excursion is open; LOG must clear it first',
        );
      if (stop.kind === 'PICKUP' && shift.coldBlocked && expected.some((b) => b.cold))
        throw refuse('COLD_BLOCKED', 'Cold loads are blocked on this shift', {
          reasons: shift.coldBlockedReasons,
        });
      const at = new Date();
      if (
        !(await this.repo.transition(tx, c.id, ['DRAFT'], null, {
          status: 'SUBMITTED',
          mileageStartKm: input.mileageStartKm ?? null,
          submittedAt: at,
          submittedLat: input.lat.toFixed(6),
          submittedLng: input.lng.toFixed(6),
          expectedCount: expected.length,
        }))
      )
        throw versionConflict(c.version);
      if (stop.kind === 'PICKUP')
        await this.deps.tripsService.setCustodyStatus(tx, tripId, 'SUBMITTED');
      await this.emit(tx, c, 'SUBMITTED', [], d.requestId);
      await this.deps.auditService.record(tx, driverActorOf(d), {
        action: 'custody.submitted',
        targetType: 'custody',
        targetId: c.id,
        warehouseId: c.warehouseId,
        after: { boxes: scans.length, mileageStartKm: input.mileageStartKm },
      });
      return {
        ...c,
        status: 'SUBMITTED' as const,
        submittedAt: at,
        mileageStartKm: input.mileageStartKm ?? null,
      };
    });
    return this.assemble(c, t, stop);
  }

  /** Statements: confirmed node drops per trip. */
  acceptedDrops(tripIds: readonly string[]): Promise<Map<string, number>> {
    return this.repo.acceptedDrops(tripIds);
  }

  // ── supervisor (origin node) ──

  private canAck(caller: Caller, c: CustodyRow) {
    if (!caller.access.can(KEY, c.warehouseId)) throw new NotFoundError('Custody');
  }

  async list(
    caller: Caller,
    q: { warehouseId?: string; status?: string; cursor?: string; limit: number },
  ) {
    const rows = await this.repo.list(
      {
        ...listWhere(caller, KEY, q.warehouseId),
        status: (q.status ?? 'SUBMITTED') as CustodyStatus,
      },
      q.cursor,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    const names = await this.deps.warehouseClient.drivers([
      ...new Set(page.map((c) => c.driverId)),
    ]);
    return {
      items: page.map((c) => ({
        custodyId: c.id,
        kind: c.kind,
        status: c.status,
        tripId: c.tripId,
        warehouseId: c.warehouseId,
        driverId: c.driverId,
        driverName: names.get(c.driverId)?.name ?? null,
        expectedCount: c.expectedCount,
        submittedAt: c.submittedAt?.toISOString() ?? null,
        rejectCount: c.rejectCount,
        version: c.version,
      })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /**
   * D-75 W18.12 (staff): the cold-chain record of one trip: logger readings at pickup, node drops
   * and farm handovers (oldest first, at most 500) and its TEMP_EXCURSION exceptions.
   */
  async coldChain(caller: Caller, tripId: string) {
    const t = await this.deps.tripsService.find(tripId);
    if (t === null || !caller.access.can(COLD_KEY, t.warehouseId)) throw new NotFoundError('Trip');
    const [custodyIds, visits, excursions] = await Promise.all([
      this.repo.idsOfTrip(tripId),
      this.deps.visitsService.ofTrips([tripId]),
      this.deps.exceptionsService.ofTrip(tripId, 'TEMP_EXCURSION'),
    ]);
    const readings = await this.deps.readingsService.ofRefs(
      custodyIds,
      visits.map((v) => v.id),
    );
    const values = readings
      .flatMap((r) => [r.currentC, r.minC, r.maxC])
      .filter((v): v is number => v !== null);
    return {
      tripId: t.tripId,
      tripNo: t.tripNo,
      status: t.status,
      warehouseId: t.warehouseId,
      vehicleId: t.vehicleId,
      summary: {
        readings: readings.length,
        excursions: readings.filter((r) => r.status === 'EXCURSION').length,
        openExceptions: excursions.filter((e) => e.status !== 'RESOLVED').length,
        minC: values.length === 0 ? null : Math.min(...values),
        maxC: values.length === 0 ? null : Math.max(...values),
        lastReadAt: readings.at(-1)?.readAt ?? null,
      },
      readings,
      excursions,
    };
  }

  async detail(caller: Caller, id: string) {
    const c = await this.repo.find(id);
    if (c === null) throw new NotFoundError('Custody');
    this.canAck(caller, c);
    const [t, m, names] = await Promise.all([
      this.deps.tripsService.find(c.tripId),
      this.deps.warehouseClient.manifest(c.driverId, c.tripId),
      this.deps.warehouseClient.drivers([c.driverId]),
    ]);
    if (t === null) throw new NotFoundError('Trip');
    const view = await this.assemble(c, t, this.stopOf(c.kind, c.stopRef, t, m));
    return {
      ...view,
      driver: { driverId: c.driverId, name: names.get(c.driverId)?.name ?? null },
      vehicle: m.vehicle,
      submittedAt: c.submittedAt?.toISOString() ?? null,
      submittedPosition:
        c.submittedLat === null ? null : { lat: num(c.submittedLat), lng: num(c.submittedLng) },
      rejectCount: c.rejectCount,
    };
  }

  /** Dual acknowledgement: the supervisor confirms the handover → warehouse issues the assets. */
  async confirm(caller: Caller, id: string, expectedVersion: number) {
    return this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.lock(tx, id);
      if (c === null) throw new NotFoundError('Custody');
      this.canAck(caller, c);
      if (c.status !== 'SUBMITTED')
        throw conflict('NOT_SUBMITTED', `The pickup is ${c.status}`, { status: c.status });
      const t = await this.deps.tripsService.find(c.tripId);
      const live =
        c.kind === 'PICKUP' ? OPEN_TRIP.includes(t?.status ?? '') : t?.status === 'DEPARTED';
      if (t?.assignmentVersion !== c.assignmentVersion || !live)
        throw conflict(
          'CUSTODY_STALE',
          'The trip was reassigned or has left; the driver must pick up again',
        );
      const at = new Date();
      if (
        !(await this.repo.transition(tx, id, ['SUBMITTED'], expectedVersion, {
          status: 'ACCEPTED',
          decidedAt: at,
          decidedBy: caller.userId,
        }))
      )
        throw versionConflict(c.version);
      if (c.kind === 'PICKUP')
        await this.deps.tripsService.setCustodyStatus(tx, c.tripId, 'ACCEPTED');
      const scans = await this.repo.scans(id, tx);
      await this.emit(
        tx,
        c,
        'ACCEPTED',
        scans.map((s) => s.packageId),
        caller.requestId,
      );
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'custody.accepted',
        targetType: 'custody',
        targetId: id,
        warehouseId: c.warehouseId,
        after: { boxes: scans.length },
      });
      return {
        custodyId: id,
        status: 'ACCEPTED' as const,
        decidedAt: at.toISOString(),
        version: c.version + 1,
      };
    });
  }

  /** Send back to the driver (DRAFT, scans kept) with the reason; never a final refusal. */
  async reject(caller: Caller, id: string, input: { reason: string; expectedVersion: number }) {
    return this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.lock(tx, id);
      if (c === null) throw new NotFoundError('Custody');
      this.canAck(caller, c);
      if (c.status !== 'SUBMITTED')
        throw conflict('NOT_SUBMITTED', `The pickup is ${c.status}`, { status: c.status });
      const at = new Date();
      if (
        !(await this.repo.transition(tx, id, ['SUBMITTED'], input.expectedVersion, {
          status: 'DRAFT',
          rejectReason: input.reason,
          rejectCount: { increment: 1 },
          decidedAt: at,
          decidedBy: caller.userId,
        }))
      )
        throw versionConflict(c.version);
      if (c.kind === 'PICKUP') await this.deps.tripsService.setCustodyStatus(tx, c.tripId, 'DRAFT');
      await this.emit(tx, c, 'REJECTED', [], caller.requestId);
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'custody.sent_back',
        targetType: 'custody',
        targetId: id,
        warehouseId: c.warehouseId,
        reason: input.reason,
      });
      return {
        custodyId: id,
        status: 'DRAFT' as const,
        rejectReason: input.reason,
        version: c.version + 1,
      };
    });
  }

  async resolveIssue(
    caller: Caller,
    custodyId: string,
    issueId: string,
    input: { action: 'ACCEPT_AS_IS' | 'REMOVE_PACKAGES' | 'REPACKED'; note: string },
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const c = await this.repo.lock(tx, custodyId);
      if (c === null) throw new NotFoundError('Custody');
      this.canAck(caller, c);
      if (
        !(await this.repo.resolveIssue(tx, issueId, custodyId, {
          resolution: input.action,
          resolutionNote: input.note,
          resolvedBy: caller.userId,
          resolvedAt: new Date(),
        }))
      )
        throw conflict('ISSUE_NOT_OPEN', 'This issue is not open');
      await this.deps.exceptionsService.resolveFor(
        tx,
        { type: 'CUSTODY_ISSUE', refType: 'custody_issue', refId: issueId },
        caller.userId,
        `${input.action}: ${input.note}`,
      );
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'custody.issue_resolved',
        targetType: 'custody',
        targetId: custodyId,
        warehouseId: c.warehouseId,
        after: { issueId, action: input.action },
        reason: input.note,
      });
      return { issueId, status: 'RESOLVED' as const, resolution: input.action };
    });
  }

  // ── events ──

  /** A reassignment (newer assignment) or a cancelled trip cancels the live pickup custody. */
  async onTripChanged(tx: Tx, s: DispatchTripChangedV1, correlationId: string): Promise<void> {
    const live = await this.repo.liveOfTrip(tx, s.tripId);
    for (const c of live) {
      const reason =
        s.status === 'CANCELLED'
          ? 'TRIP_CANCELLED'
          : c.assignmentVersion < s.assignmentVersion
            ? 'REASSIGNED'
            : null;
      if (reason === null) continue;
      if (
        !(await this.repo.transition(tx, c.id, ['DRAFT', 'SUBMITTED', 'ACCEPTED'], null, {
          status: 'CANCELLED',
          cancelReason: reason,
        }))
      )
        continue;
      await this.emit(tx, c, 'CANCELLED', [], correlationId);
      await this.deps.auditService.record(tx, SYSTEM, {
        action: 'custody.cancelled',
        targetType: 'custody',
        targetId: c.id,
        warehouseId: c.warehouseId,
        reason,
      });
      this.deps.logger.info({ custodyId: c.id, reason }, 'custody cancelled');
    }
    if (live.length > 0 && s.status === 'CANCELLED')
      await this.deps.tripsService.setCustodyStatus(tx, s.tripId, null);
  }

  private async emit(
    tx: Tx,
    c: CustodyRow,
    status: 'SUBMITTED' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED',
    packageIds: string[],
    correlationId: string,
  ) {
    const userId = await this.deps.driversService.userIdOf(c.driverId, tx);
    await emitLogisticsEvent(
      tx,
      'logistics.custody_changed.v1',
      {
        custodyId: c.id,
        tripId: c.tripId,
        kind: c.kind,
        stopRef: c.stopRef,
        status,
        driverId: c.driverId,
        vehicleId: c.vehicleId,
        assignmentVersion: c.assignmentVersion,
        packageIds,
        userId,
        at: new Date().toISOString(),
      },
      correlationId,
    );
  }
}
