import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type ShiftRow = Prisma.LgxShiftGetPayload<object>;

/** `logistics_shifts`. Partial uniques (SQL): one OPEN shift per driver and per vehicle. */
export class ShiftsRepository {
  constructor(private readonly deps: { db: Database }) {}

  openOf(driverId: string, tx?: Tx): Promise<ShiftRow | null> {
    return (tx ?? this.deps.db).lgxShift.findFirst({ where: { driverId, status: 'OPEN' } });
  }

  find(id: string): Promise<ShiftRow | null> {
    return this.deps.db.lgxShift.findUnique({ where: { id } });
  }

  /** The vehicle's last odometer reading (end of its last shift, else its start). */
  async lastOdometer(vehicleId: string): Promise<number | null> {
    const s = await this.deps.db.lgxShift.findFirst({
      where: { vehicleId },
      orderBy: { startedAt: 'desc' },
      select: { startOdometerKm: true, endOdometerKm: true },
    });
    return s === null ? null : (s.endOdometerKm ?? s.startOdometerKm);
  }

  create(tx: Tx, data: Prisma.LgxShiftUncheckedCreateInput): Promise<ShiftRow> {
    return tx.lgxShift.create({ data });
  }

  /** Last known position: only forward in time. */
  async advancePosition(id: string, p: { lat: number; lng: number; at: Date }): Promise<void> {
    await this.deps.db.lgxShift.updateMany({
      where: { id, status: 'OPEN', OR: [{ lastPingAt: null }, { lastPingAt: { lt: p.at } }] },
      data: { lastLat: p.lat.toFixed(6), lastLng: p.lng.toFixed(6), lastPingAt: p.at },
    });
  }

  /** OPEN → CLOSED / AUTO_CLOSED (guarded): false = already closed. */
  async close(
    tx: Tx,
    id: string,
    data: Prisma.LgxShiftUncheckedUpdateManyInput & { status: 'CLOSED' | 'AUTO_CLOSED' },
  ): Promise<boolean> {
    const { count } = await tx.lgxShift.updateMany({
      where: { id, status: 'OPEN' },
      data: { ...data, endedAt: new Date(), version: { increment: 1 } },
    });
    return count === 1;
  }

  /** Lock the driver's OPEN shift (end of shift). */
  async lockOpen(tx: Tx, driverId: string): Promise<ShiftRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "logistics_shifts" WHERE "driverId" = ${driverId}::uuid AND "status" = 'OPEN' FOR UPDATE`;
    return tx.lgxShift.findFirst({ where: { driverId, status: 'OPEN' } });
  }

  /** Shifts of a driver that started in [from, to) (one statement day). */
  startedBetween(driverId: string, from: Date, to: Date): Promise<ShiftRow[]> {
    return this.deps.db.lgxShift.findMany({
      where: { driverId, startedAt: { gte: from, lt: to } },
      orderBy: { startedAt: 'asc' },
    });
  }

  /** Closed shifts that ended since `since` (statement build job). */
  endedSince(since: Date, take: number) {
    return this.deps.db.lgxShift.findMany({
      where: { status: { not: 'OPEN' }, endedAt: { gte: since } },
      select: { driverId: true, startedAt: true },
      orderBy: { endedAt: 'desc' },
      take,
    });
  }

  async flagLong(tx: Tx, id: string): Promise<boolean> {
    const { count } = await tx.lgxShift.updateMany({
      where: { id, status: 'OPEN', longShiftFlaggedAt: null },
      data: { longShiftFlaggedAt: new Date() },
    });
    return count === 1;
  }

  /** OPEN shifts started before `before` (auto-close job), keyset by id. */
  openBefore(before: Date, after: string | null, take: number): Promise<ShiftRow[]> {
    return this.deps.db.lgxShift.findMany({
      where: {
        status: 'OPEN',
        startedAt: { lt: before },
        ...(after === null ? {} : { id: { gt: after } }),
      },
      orderBy: { id: 'asc' },
      take,
    });
  }

  list(where: Prisma.LgxShiftWhereInput, cursor: string | undefined, take: number) {
    return this.deps.db.lgxShift.findMany({
      where,
      orderBy: { id: 'desc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
  }
}
