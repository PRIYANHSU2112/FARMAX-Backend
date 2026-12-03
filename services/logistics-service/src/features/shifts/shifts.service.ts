import { AppError, ErrorCode, NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type RunInTransaction, type Tx, isUniqueViolation } from '@farmx/database';

import type { MediaClient } from '../../adapters/media-client.js';
import type { PingPoint, WarehouseClient } from '../../adapters/warehouse-client.js';
import { type Caller, type Driver, driverActorOf } from '../../middleware/guards.js';
import { conflict } from '../../middleware/http.js';
import { listWhere, requireAt } from '../../middleware/scope.js';
import { type AuditService, SYSTEM } from '../audit/index.js';
import { type ChecklistAnswer, type ChecklistsService, evaluate } from '../checklists/index.js';
import type { ExceptionsService } from '../exceptions/index.js';
import type { DriversService } from '../drivers/index.js';
import type { SettingsService } from '../settings/index.js';
import type { TripsService } from '../trips/index.js';
import type { ShiftRow, ShiftsRepository } from './shifts.repository.js';

interface Deps {
  shiftsRepository: ShiftsRepository;
  driversService: DriversService;
  checklistsService: ChecklistsService;
  exceptionsService: ExceptionsService;
  settingsService: SettingsService;
  tripsService: TripsService;
  warehouseClient: WarehouseClient;
  mediaClient: MediaClient;
  auditService: AuditService;
  runInTransaction: RunInTransaction;
  logger: Logger;
}

export interface StartInput {
  vehicleId: string;
  odometerKm: number;
  odometerPhotoReceipt?: string;
  answers: ChecklistAnswer[];
  lat?: number;
  lng?: number;
  accuracyM?: number;
}

const HOUR = 3_600_000;
const PAGE = 100;

const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...extra } });

const num = (v: { toString(): string } | null) => (v === null ? null : Number(v.toString()));

export const shiftView = (s: ShiftRow) => ({
  shiftId: s.id,
  driverId: s.driverId,
  vehicleId: s.vehicleId,
  warehouseId: s.warehouseId,
  status: s.status,
  startedAt: s.startedAt.toISOString(),
  endedAt: s.endedAt?.toISOString() ?? null,
  startOdometerKm: s.startOdometerKm,
  endOdometerKm: s.endOdometerKm,
  coldBlocked: s.coldBlocked,
  coldBlockedReasons: s.coldBlockedReasons,
  lastPosition:
    s.lastPingAt === null
      ? null
      : { lat: num(s.lastLat), lng: num(s.lastLng), at: s.lastPingAt.toISOString() },
  longShiftFlaggedAt: s.longShiftFlaggedAt?.toISOString() ?? null,
  closeReason: s.closeReason,
  version: s.version,
});

/**
 * Driver shifts (D-67 Phase 2, PRD FR-DRV-001): start sheet, start with location, consent,
 * eligibility, odometer (+ photo) and the vehicle checklist; GPS pings only inside the shift
 * (forwarded to warehouse, which attributes them to the running trip); auto-close.
 */
export class ShiftsService {
  constructor(private readonly deps: Deps) {}

  /** The vehicles the driver may take: the running trip's, else the default vehicle. */
  private async vehicleChoices(d: Driver) {
    const [facts, trip] = await Promise.all([
      this.deps.driversService.facts(d.driverId),
      this.deps.tripsService.activeOf(d.driverId),
    ]);
    const ids = [
      ...new Set([trip?.vehicleId, facts.defaultVehicleId].filter((v): v is string => v != null)),
    ];
    const vehicles = await this.deps.driversService.vehicleFacts(ids);
    return {
      facts,
      trip,
      vehicles: ids.flatMap((id) => vehicles.filter((v) => v.vehicleId === id)),
    };
  }

  /** Start Shift screen: who, which vehicle, last odometer, checklist, consent and eligibility. */
  async startSheet(d: Driver) {
    const [{ facts, trip, vehicles }, consent, open, contacts] = await Promise.all([
      this.vehicleChoices(d),
      this.deps.settingsService.get('consent'),
      this.deps.shiftsRepository.openOf(d.driverId),
      this.deps.warehouseClient.drivers([d.driverId]),
    ]);
    const vehicle = vehicles[0] ?? null;
    const [checklist, lastKm, shifts] = await Promise.all([
      this.deps.checklistsService.forVehicle(vehicle?.refrigerated ?? false),
      vehicle === null ? null : this.deps.shiftsRepository.lastOdometer(vehicle.vehicleId),
      this.deps.settingsService.get('shifts'),
    ]);
    const contact = contacts.get(d.driverId);
    return {
      driver: { driverId: d.driverId, name: contact?.name ?? null },
      node: contact?.warehouse ?? null,
      openShift: open === null ? null : shiftView(open),
      tripId: trip?.tripId ?? null,
      vehicle,
      vehicleChoices: vehicles,
      odometer: { lastKm, photoRequired: shifts.odometerPhotoRequired },
      checklist,
      consent: {
        required: facts.locationConsentVersion !== consent.locationVersion,
        requiredVersion: consent.locationVersion,
        acceptedVersion: facts.locationConsentVersion,
      },
      eligibility: {
        driverOk: facts.eligible,
        vehicleOk: vehicle?.eligible ?? false,
        coldOk: facts.coldEligible && (vehicle?.coldEligible ?? false),
        reasons: [...facts.reasons, ...(vehicle?.reasons ?? [])],
      },
    };
  }

  /** Start a shift. Cold-only problems open it with `coldBlocked` (no cold loads this shift). */
  async start(d: Driver, input: StartInput) {
    if (input.lat === undefined || input.lng === undefined)
      throw refuse('LOCATION_REQUIRED', 'Turn on location to start the shift');
    const startLat = input.lat.toFixed(6);
    const startLng = input.lng.toFixed(6);
    const [{ facts, vehicles }, consent, shiftRules] = await Promise.all([
      this.vehicleChoices(d),
      this.deps.settingsService.get('consent'),
      this.deps.settingsService.get('shifts'),
    ]);
    if (facts.locationConsentVersion !== consent.locationVersion)
      throw refuse('CONSENT_REQUIRED', 'Accept location tracking first', {
        requiredVersion: consent.locationVersion,
      });
    const vehicle = vehicles.find((v) => v.vehicleId === input.vehicleId);
    if (vehicle === undefined)
      throw refuse('VEHICLE_NOT_ALLOWED', 'Take your trip vehicle or your default vehicle');
    if (vehicle.fleetStatus !== 'ACTIVE')
      throw refuse('VEHICLE_NOT_ACTIVE', `The vehicle is ${vehicle.fleetStatus}`);
    if (!facts.eligible)
      throw refuse('DRIVER_INELIGIBLE', 'Your documents are not complete or have expired', {
        reasons: facts.reasons,
      });
    if (!vehicle.eligible)
      throw refuse('VEHICLE_INELIGIBLE', 'The vehicle documents are not complete or have expired', {
        reasons: vehicle.reasons,
      });
    if (shiftRules.odometerPhotoRequired && input.odometerPhotoReceipt === undefined)
      throw refuse('ODOMETER_PHOTO_REQUIRED', 'Take a photo of the odometer');
    const lastKm = await this.deps.shiftsRepository.lastOdometer(vehicle.vehicleId);
    if (lastKm !== null && input.odometerKm < lastKm)
      throw refuse(
        'ODOMETER_BELOW_LAST',
        `The odometer was ${String(lastKm)} km at the last shift`,
        {
          lastKm,
        },
      );
    const checklist = await this.deps.checklistsService.forVehicle(vehicle.refrigerated);
    const ev = evaluate(checklist.items, input.answers);
    if (ev.missing.length > 0)
      throw refuse('CHECKLIST_INCOMPLETE', 'Answer every check', { missing: ev.missing });
    if (ev.failed.length > 0) {
      // FLT must see it even though the shift does not start.
      await this.deps.runInTransaction((tx) =>
        this.deps.exceptionsService.raise(
          tx,
          {
            type: 'READINESS_FAILED',
            refType: 'vehicle',
            refId: vehicle.vehicleId,
            severity: 'MEDIUM',
            title: `${vehicle.regNo} failed the start checks`,
            warehouseId: facts.warehouseId,
            driverId: d.driverId,
            details: { failed: ev.failed },
          },
          d.requestId,
        ),
      );
      throw refuse('VEHICLE_NOT_READY', 'The vehicle failed a safety check; call Dispatch', {
        failed: ev.failed,
      });
    }
    const coldBlockedReasons = vehicle.refrigerated
      ? [
          ...ev.coldFailed.map((k) => `CHECK_${k.toUpperCase()}`),
          ...(facts.coldEligible ? [] : ['DRIVER_NOT_COLD_ELIGIBLE']),
          ...(vehicle.coldEligible ? [] : ['VEHICLE_NOT_COLD_ELIGIBLE']),
        ]
      : ['NOT_REFRIGERATED'];
    const photo =
      input.odometerPhotoReceipt === undefined
        ? null
        : this.deps.mediaClient.verify(
            input.odometerPhotoReceipt,
            d.userId,
            'body.odometerPhotoReceipt',
            'logistics_evidence',
            true,
          );
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const s = await this.deps.shiftsRepository.create(tx, {
          driverId: d.driverId,
          vehicleId: vehicle.vehicleId,
          warehouseId: facts.warehouseId,
          startOdometerKm: input.odometerKm,
          startOdometerPhotoKey: photo?.key ?? null,
          startOdometerSha256: photo?.sha256 ?? null,
          checklist: { templates: checklist.templates },
          answers: input.answers as unknown as object[],
          coldBlocked: coldBlockedReasons.length > 0,
          coldBlockedReasons,
          startLat,
          startLng,
          startAccuracyM: input.accuracyM ?? null,
        });
        await this.deps.auditService.record(tx, driverActorOf(d), {
          action: 'shift.started',
          targetType: 'shift',
          targetId: s.id,
          warehouseId: s.warehouseId,
          after: {
            vehicleId: s.vehicleId,
            odometerKm: s.startOdometerKm,
            coldBlockedReasons,
            checklistNotOk: input.answers.filter((a) => !a.ok).map((a) => a.key),
          },
        });
        return shiftView(s);
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // One OPEN shift per driver and per vehicle: tell which one is taken.
      if ((await this.deps.shiftsRepository.openOf(d.driverId)) !== null)
        throw conflict('SHIFT_ALREADY_OPEN', 'Your shift is already running');
      throw conflict('VEHICLE_IN_USE', 'Another driver is on a shift with this vehicle');
    }
  }

  async current(d: Driver) {
    const s = await this.deps.shiftsRepository.openOf(d.driverId);
    return s === null ? null : shiftView(s);
  }

  /** End of shift (closing feature): OPEN → CLOSED with the end odometer, under the row lock. */
  async closeByDriver(
    tx: Tx,
    driverId: string,
    data: { endOdometerKm: number; endOdometerPhotoKey: string | null },
  ): Promise<ShiftRow | null> {
    const s = await this.deps.shiftsRepository.lockOpen(tx, driverId);
    if (s === null) return null;
    await this.deps.shiftsRepository.close(tx, s.id, {
      status: 'CLOSED',
      closeReason: 'DRIVER',
      ...data,
    });
    return { ...s, status: 'CLOSED', endedAt: new Date(), closeReason: 'DRIVER', ...data };
  }

  /** Statements: the shifts of one day ([from, to), Asia/Kolkata day). */
  startedBetween(driverId: string, from: Date, to: Date): Promise<ShiftRow[]> {
    return this.deps.shiftsRepository.startedBetween(driverId, from, to);
  }

  endedSince(since: Date, take: number): Promise<{ driverId: string; startedAt: Date }[]> {
    return this.deps.shiftsRepository.endedSince(since, take);
  }

  /** The driver's OPEN shift row (other features: end shift, home). */
  openOf(driverId: string): Promise<ShiftRow | null> {
    return this.deps.shiftsRepository.openOf(driverId);
  }

  /**
   * GPS batch from the app. Only points inside the OPEN shift are kept (DPDP); warehouse stores
   * them on the running trip. Warehouse down → 503 and nothing is acknowledged (the app retries).
   */
  async pings(d: Driver, points: readonly PingPoint[]) {
    const s = await this.deps.shiftsRepository.openOf(d.driverId);
    if (s === null) return { accepted: 0, dropped: points.length, stored: 0, completedTripIds: [] };
    const from = s.startedAt.getTime() - 60_000;
    const to = Date.now() + 120_000;
    const kept = points.filter((p) => {
      const t = Date.parse(p.at);
      return t >= from && t <= to;
    });
    if (kept.length === 0)
      return { accepted: 0, dropped: points.length, stored: 0, completedTripIds: [] };
    const r = await this.deps.warehouseClient.pings(d.driverId, kept);
    const newest = kept.reduce((a, b) => (Date.parse(b.at) > Date.parse(a.at) ? b : a));
    await this.deps.shiftsRepository.advancePosition(s.id, {
      lat: newest.lat,
      lng: newest.lng,
      at: new Date(newest.at),
    });
    for (const tripId of r.completedTripIds) await this.deps.tripsService.forget(tripId);
    return {
      accepted: kept.length,
      dropped: points.length - kept.length,
      stored: r.stored,
      completedTripIds: r.completedTripIds,
    };
  }

  /**
   * Every 10 min: an OPEN shift without a running trip closes after `autoCloseHours`; with a
   * DEPARTED trip (long transfer) it stays open up to `longTripCloseHours` and is flagged at
   * `autoCloseHours` (LONG_SHIFT).
   */
  async autoClose(): Promise<{ closed: number; flagged: number }> {
    const rules = await this.deps.settingsService.get('shifts');
    const now = Date.now();
    let closed = 0;
    let flagged = 0;
    let after: string | null = null;
    for (;;) {
      const rows: ShiftRow[] = await this.deps.shiftsRepository.openBefore(
        new Date(now - rules.autoCloseHours * HOUR),
        after,
        PAGE,
      );
      for (const s of rows) {
        const trip = await this.deps.tripsService.activeOf(s.driverId);
        const running = trip?.status === 'DEPARTED';
        const tooLong = s.startedAt.getTime() < now - rules.longTripCloseHours * HOUR;
        await this.deps.runInTransaction(async (tx) => {
          if (running && !tooLong) {
            if (await this.deps.shiftsRepository.flagLong(tx, s.id)) {
              flagged += 1;
              await this.deps.exceptionsService.raise(
                tx,
                {
                  type: 'LONG_SHIFT',
                  refType: 'shift',
                  refId: s.id,
                  severity: 'MEDIUM',
                  title: `Shift running for ${String(rules.autoCloseHours)} h with a trip on the road`,
                  warehouseId: s.warehouseId,
                  driverId: s.driverId,
                  tripId: trip.tripId,
                },
                'shift-auto-close',
              );
              await this.deps.auditService.record(tx, SYSTEM, {
                action: 'shift.long_flagged',
                targetType: 'shift',
                targetId: s.id,
                warehouseId: s.warehouseId,
                after: { tripId: trip.tripId },
              });
            }
            return;
          }
          const reason = running ? 'AUTO_36H' : 'AUTO_14H';
          if (
            await this.deps.shiftsRepository.close(tx, s.id, {
              status: 'AUTO_CLOSED',
              closeReason: reason,
            })
          ) {
            closed += 1;
            await this.deps.auditService.record(tx, SYSTEM, {
              action: 'shift.auto_closed',
              targetType: 'shift',
              targetId: s.id,
              warehouseId: s.warehouseId,
              reason,
            });
          }
        });
      }
      if (rows.length < PAGE) break;
      after = rows.at(-1)?.id ?? null;
    }
    return { closed, flagged };
  }

  // ── panels ──

  async list(
    caller: Caller,
    q: { warehouseId?: string; status?: string; driverId?: string; cursor?: string; limit: number },
  ) {
    const rows = await this.deps.shiftsRepository.list(
      {
        ...listWhere(caller, 'drivers.view', q.warehouseId),
        ...(q.status === undefined ? {} : { status: q.status as ShiftRow['status'] }),
        ...(q.driverId === undefined ? {} : { driverId: q.driverId }),
      },
      q.cursor,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    const names = await this.deps.warehouseClient.drivers([
      ...new Set(page.map((s) => s.driverId)),
    ]);
    return {
      items: page.map((s) => ({
        ...shiftView(s),
        driverName: names.get(s.driverId)?.name ?? null,
      })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async detail(caller: Caller, id: string) {
    const s = await this.deps.shiftsRepository.find(id);
    if (s === null) throw new NotFoundError('Shift');
    requireAt(caller, 'drivers.view', s.warehouseId, 'Shift');
    const keys = [s.startOdometerPhotoKey, s.endOdometerPhotoKey].filter(
      (k): k is string => k !== null,
    );
    const [names, urls] = await Promise.all([
      this.deps.warehouseClient.drivers([s.driverId]),
      this.deps.mediaClient.signRead(keys),
    ]);
    return {
      ...shiftView(s),
      driverName: names.get(s.driverId)?.name ?? null,
      checklist: s.checklist,
      answers: s.answers,
      start: { lat: num(s.startLat), lng: num(s.startLng), accuracyM: s.startAccuracyM },
      startOdometerPhotoUrl:
        s.startOdometerPhotoKey === null ? null : (urls[s.startOdometerPhotoKey] ?? null),
      endOdometerPhotoUrl:
        s.endOdometerPhotoKey === null ? null : (urls[s.endOdometerPhotoKey] ?? null),
    };
  }
}
