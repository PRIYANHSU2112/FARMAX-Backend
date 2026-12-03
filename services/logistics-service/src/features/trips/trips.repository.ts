import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';
import type { DispatchTripChangedV1 } from '@farmx/infra/events';

export type TripViewRow = Prisma.LgxTripViewGetPayload<object>;

const date = (v: string | null) => (v === null ? null : new Date(v));
const ACTIVE = ['PLANNED', 'LOADING', 'DEPARTED'];

/** `logistics_trip_views`: read copy of warehouse trips (highest `sourceVersion` wins). */
export class TripsRepository {
  constructor(private readonly deps: { db: Database }) {}

  /**
   * Upsert unless an equal or newer snapshot was applied; true when applied. A new assignment
   * (driver / vehicle changed) clears the driver's previous answer.
   */
  async apply(tx: Tx, s: DispatchTripChangedV1): Promise<boolean> {
    const data = {
      tripNo: s.tripNo,
      warehouseId: s.warehouseId,
      type: s.type,
      status: s.status,
      driverId: s.driverId,
      vehicleId: s.vehicleId,
      assignmentVersion: s.assignmentVersion,
      shipmentIds: s.shipmentIds,
      plannedDepartAt: date(s.plannedDepartAt),
      departedAt: date(s.departedAt),
      completedAt: date(s.completedAt),
      sourceVersion: s.version,
      // A finished trip needs no completion retry any more.
      ...(s.status === 'COMPLETED' || s.status === 'CANCELLED'
        ? { completionRequestedAt: null }
        : {}),
    };
    const prev = await tx.lgxTripView.findUnique({
      where: { tripId: s.tripId },
      select: { sourceVersion: true, assignmentVersion: true },
    });
    if (prev === null) {
      await tx.lgxTripView.create({ data: { tripId: s.tripId, ...data } });
      return true;
    }
    const reassigned = prev.assignmentVersion !== s.assignmentVersion;
    const { count } = await tx.lgxTripView.updateMany({
      where: { tripId: s.tripId, sourceVersion: { lt: s.version } },
      data: {
        ...data,
        ...(reassigned
          ? {
              driverResponse: null,
              driverResponseAt: null,
              declineReason: null,
              custodyStatus: null,
              // A shift-end request of the previous driver must not complete the new driver's trip.
              completionRequestedAt: null,
            }
          : {}),
      },
    });
    return count === 1;
  }

  /** The driver's running trip (the DB allows at most one PLANNED / LOADING / DEPARTED). */
  activeOf(driverId: string): Promise<TripViewRow | null> {
    return this.deps.db.lgxTripView.findFirst({
      where: { driverId, status: { in: ACTIVE } },
      orderBy: { plannedDepartAt: 'asc' },
    });
  }

  /** Running + most recent finished trips of a driver. */
  recentOf(driverId: string, take: number): Promise<TripViewRow[]> {
    return this.deps.db.lgxTripView.findMany({
      where: { driverId },
      orderBy: [{ plannedDepartAt: { sort: 'desc', nulls: 'first' } }, { tripId: 'desc' }],
      take,
    });
  }

  /** DEPARTED trips in a warehouse scope (live board), newest departure first. */
  running(scope: Prisma.LgxTripViewWhereInput): Promise<TripViewRow[]> {
    return this.deps.db.lgxTripView.findMany({
      where: { ...scope, status: 'DEPARTED' },
      orderBy: { departedAt: 'desc' },
      take: 200,
    });
  }

  find(tripId: string): Promise<TripViewRow | null> {
    return this.deps.db.lgxTripView.findUnique({ where: { tripId } });
  }

  async lock(tx: Tx, tripId: string): Promise<TripViewRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "logistics_trip_views" WHERE "tripId" = ${tripId}::uuid FOR UPDATE`;
    return tx.lgxTripView.findUnique({ where: { tripId } });
  }

  /** Trips of a driver that departed in [from, to] (statement of a day). */
  departedBetween(driverId: string, from: Date, to: Date): Promise<TripViewRow[]> {
    return this.deps.db.lgxTripView.findMany({
      where: { driverId, departedAt: { gte: from, lte: to } },
      orderBy: { departedAt: 'asc' },
    });
  }

  /** dispatch.trip_assets_reconciled.v1: confirmed returns (+ lost ones, which add up). */
  async assetsReconciled(tx: Tx, tripId: string, at: Date, lost: number): Promise<void> {
    await tx.lgxTripView.updateMany({
      where: { tripId },
      data: { assetsReconciledAt: at, lostAssets: { increment: lost } },
    });
  }

  /** Trips of a driver that ran since `since` (end-of-shift sheet). */
  ofDriverSince(driverId: string, since: Date): Promise<TripViewRow[]> {
    return this.deps.db.lgxTripView.findMany({
      where: {
        driverId,
        OR: [
          { status: { in: ['PLANNED', 'LOADING', 'DEPARTED'] } },
          { completedAt: { gte: since } },
        ],
      },
      orderBy: { plannedDepartAt: 'asc' },
    });
  }

  async requestCompletion(tripId: string, tx?: Tx): Promise<void> {
    await (tx ?? this.deps.db).lgxTripView.updateMany({
      where: { tripId, status: 'DEPARTED' },
      data: { completionRequestedAt: new Date() },
    });
  }

  pendingCompletions(): Promise<TripViewRow[]> {
    return this.deps.db.lgxTripView.findMany({
      where: { status: 'DEPARTED', completionRequestedAt: { not: null } },
      take: 100,
    });
  }

  async setCustodyStatus(tx: Tx, tripId: string, status: string | null): Promise<void> {
    await tx.lgxTripView.update({ where: { tripId }, data: { custodyStatus: status } });
  }

  async respond(
    tx: Tx,
    tripId: string,
    data: { driverResponse: string; driverResponseAt: Date; declineReason: string | null },
  ): Promise<void> {
    await tx.lgxTripView.update({ where: { tripId }, data });
  }
}
