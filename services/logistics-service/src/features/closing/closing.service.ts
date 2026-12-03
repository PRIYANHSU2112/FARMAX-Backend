import { AppError, ErrorCode } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction } from '@farmx/database';

import type { MediaClient } from '../../adapters/media-client.js';
import type { WarehouseClient } from '../../adapters/warehouse-client.js';
import { type Driver, driverActorOf } from '../../middleware/guards.js';
import { conflict } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { ExceptionsService } from '../exceptions/index.js';
import type { SettingsService } from '../settings/index.js';
import type { StatementsService } from '../statements/index.js';
import { type ShiftsService, shiftView } from '../shifts/index.js';
import { DONE, type TripViewRow, type TripsService } from '../trips/index.js';
import { PENDING_SYNC, type VisitRow, type VisitsService } from '../visits/index.js';

interface Deps {
  shiftsService: ShiftsService;
  tripsService: TripsService;
  visitsService: VisitsService;
  exceptionsService: ExceptionsService;
  settingsService: SettingsService;
  statementsService: StatementsService;
  warehouseClient: WarehouseClient;
  mediaClient: MediaClient;
  auditService: AuditService;
  runInTransaction: RunInTransaction;
  logger: Logger;
}

const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...extra } });

/** A visit outcome that lets the shift end (the sync may still be running). */
const RESOLVED = new Set<string>(['DELIVERED', 'FAILED', ...PENDING_SYNC, 'AWAITING_OVERRIDE']);

/**
 * End of shift (D-67 §3.8): the end sheet, return scans of shippers / loggers and the end itself.
 * Stops whose outcome is recorded but still syncing (CONFIRMING, FAILING, help requested, LOG
 * review) count as done; the trip completion is then deferred and retried by the sync job.
 */
export class ClosingService {
  constructor(private readonly deps: Deps) {}

  private async openShift(d: Driver) {
    const s = await this.deps.shiftsService.openOf(d.driverId);
    if (s === null) throw conflict('NO_OPEN_SHIFT', 'No shift is running');
    return s;
  }

  /** Stops of a running trip without any outcome yet (they block the end of the shift). */
  private async openStops(d: Driver, t: TripViewRow, visits: readonly VisitRow[]) {
    if (t.status !== 'DEPARTED') return [];
    const m = await this.deps.tripsService.manifest(d.driverId, t.tripId);
    return m.stops
      .filter((s) => !DONE.has(s.status))
      .filter((s) => {
        const v = visits
          .filter((x) => x.shipmentId === s.shipmentId)
          .sort((a, b) => b.attemptNo - a.attemptNo)[0];
        return v === undefined || !RESOLVED.has(v.status);
      })
      .map((s) => s.shipmentNo);
  }

  /** "End Shift" sheet: trips of this shift with outcomes, open stops, assets, odometer. */
  async endSheet(d: Driver) {
    const shift = await this.openShift(d);
    const [trips, rules] = await Promise.all([
      this.deps.tripsService.ofDriverSince(d.driverId, shift.startedAt),
      this.deps.settingsService.get('shifts'),
    ]);
    const visits = await this.deps.visitsService.ofTrips(trips.map((t) => t.tripId));
    const rows = await Promise.all(
      trips.map(async (t) => {
        const mine = visits.filter((v) => v.tripId === t.tripId);
        const [open, assets] = await Promise.all([
          this.openStops(d, t, mine),
          this.deps.warehouseClient.tripAssets(d.driverId, t.tripId).catch(() => null),
        ]);
        return {
          tripId: t.tripId,
          tripNo: t.tripNo,
          status: t.status,
          stops: t.shipmentIds.length,
          delivered: mine.filter((v) => v.status === 'DELIVERED').length,
          rescheduled: mine.filter((v) => v.status === 'FAILED').length,
          pendingSync: mine.filter((v) => (PENDING_SYNC as readonly string[]).includes(v.status))
            .length,
          openStops: open,
          assets: assets === null ? null : { issued: assets.issued, returned: assets.returned },
        };
      }),
    );
    return {
      shift: shiftView(shift),
      odometer: { startKm: shift.startOdometerKm, photoRequired: rules.odometerPhotoRequired },
      // Paid trip km come from the trip GPS in the statement (Phase 6).
      tripKm: null,
      trips: rows,
      goodsBack: rows.reduce((n, r) => n + r.rescheduled, 0),
      assets: {
        issued: rows.reduce((n, r) => n + (r.assets?.issued ?? 0), 0),
        returned: rows.reduce((n, r) => n + (r.assets?.returned ?? 0), 0),
      },
      canEnd: rows.every((r) => r.openStops.length === 0),
    };
  }

  /** Return scan of a shipper / logger handed to one of my trips (warehouse: ISSUED → RETURNED). */
  async returnScan(d: Driver, code: string) {
    await this.openShift(d);
    return this.deps.warehouseClient.returnScan(d.driverId, code);
  }

  /**
   * End the shift: no stop without an outcome (409 OPEN_STOPS), odometer not below the start (+
   * photo). The running trip is completed in warehouse, or retried later while stops still sync.
   * Unreturned assets raise ASSET_UNRETURNED (they never block the driver).
   */
  async end(
    d: Driver,
    input: {
      odometerKm: number;
      odometerPhotoReceipt?: string;
      coolantReturned?: number;
      lat: number;
      lng: number;
    },
  ) {
    const shift = await this.openShift(d);
    const [trips, rules] = await Promise.all([
      this.deps.tripsService.ofDriverSince(d.driverId, shift.startedAt),
      this.deps.settingsService.get('shifts'),
    ]);
    const running = trips.find((t) => t.status === 'DEPARTED') ?? null;
    if (running !== null) {
      const open = await this.openStops(
        d,
        running,
        await this.deps.visitsService.ofTrips([running.tripId]),
      );
      if (open.length > 0)
        throw conflict('OPEN_STOPS', 'Finish or fail every stop first', { shipmentNos: open });
    }
    if (input.odometerKm < shift.startOdometerKm)
      throw refuse(
        'ODOMETER_BELOW_START',
        `The odometer was ${String(shift.startOdometerKm)} km at the start`,
        {
          startKm: shift.startOdometerKm,
        },
      );
    if (rules.odometerPhotoRequired && input.odometerPhotoReceipt === undefined)
      throw refuse('ODOMETER_PHOTO_REQUIRED', 'Take a photo of the odometer');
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
    const closed = await this.deps.runInTransaction(async (tx) => {
      const s = await this.deps.shiftsService.closeByDriver(tx, d.driverId, {
        endOdometerKm: input.odometerKm,
        endOdometerPhotoKey: photo?.key ?? null,
      });
      if (s === null) throw conflict('NO_OPEN_SHIFT', 'No shift is running');
      // Marked with the close: a crash before the warehouse call below still completes the trip (sync job).
      if (running !== null) await this.deps.tripsService.requestCompletion(running.tripId, tx);
      await this.deps.auditService.record(tx, driverActorOf(d), {
        action: 'shift.ended',
        targetType: 'shift',
        targetId: s.id,
        warehouseId: s.warehouseId,
        after: {
          startKm: s.startOdometerKm,
          endKm: input.odometerKm,
          coolantReturned: input.coolantReturned ?? null,
          lat: input.lat,
          lng: input.lng,
        },
      });
      return s;
    });
    const tripCompletion =
      running === null
        ? 'NONE'
        : (await this.complete(d.driverId, running.tripId))
          ? 'COMPLETED'
          : 'PENDING';
    const unreturnedAssets = await this.flagUnreturned(
      d,
      trips.filter((t) => t.status === 'DEPARTED' || t.status === 'COMPLETED'),
    );
    // The day's statement starts as DRAFT ("Calculating"); the hourly job settles it later.
    await this.deps.statementsService.buildAfterShift(d.driverId, closed.startedAt);
    return { shift: shiftView(closed), tripCompletion, unreturnedAssets };
  }

  /** ASSET_UNRETURNED per trip with shippers / loggers still out (never blocks; one open per trip). */
  private async flagUnreturned(d: Driver, trips: readonly TripViewRow[]): Promise<number> {
    let total = 0;
    for (const t of trips) {
      const a = await this.deps.warehouseClient.tripAssets(d.driverId, t.tripId).catch(() => null);
      if (a === null || a.issued === 0) continue;
      total += a.issued;
      await this.deps.runInTransaction((tx) =>
        this.deps.exceptionsService.raise(
          tx,
          {
            type: 'ASSET_UNRETURNED',
            refType: 'trip',
            refId: t.tripId,
            severity: 'MEDIUM',
            title: `${String(a.issued)} shipper / logger not returned after ${t.tripNo}`,
            warehouseId: t.warehouseId,
            driverId: d.driverId,
            tripId: t.tripId,
            details: { tags: a.assets.filter((x) => x.status === 'ISSUED').map((x) => x.tag) },
          },
          d.requestId,
        ),
      );
    }
    return total;
  }

  /** true = warehouse completed it; false = stops still open / warehouse unreachable (retry later). */
  private async complete(driverId: string, tripId: string): Promise<boolean> {
    try {
      await this.deps.warehouseClient.completeTrip(driverId, tripId, 'SHIFT_END');
      await this.deps.tripsService.forget(tripId);
      return true;
    } catch (err) {
      this.deps.logger.info({ err, tripId }, 'trip completion deferred');
      return false;
    }
  }

  /** Sync job: trips whose shift ended while stops were syncing. */
  async retryCompletions(): Promise<{ completed: number }> {
    let completed = 0;
    for (const t of await this.deps.tripsService.pendingCompletions())
      if (t.driverId !== null && (await this.complete(t.driverId, t.tripId))) completed += 1;
    return { completed };
  }
}
