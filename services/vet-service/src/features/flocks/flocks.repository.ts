import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import type { LedgerDay } from './flocks.rules.js';
import type { CloseStatus, FlockStatus, ShedStatus } from './flocks.types.js';

const ACTIVE_FLOCK = {
  where: { status: 'ACTIVE' as const },
  select: { id: true, birdType: true, currentCount: true },
};
const SHED_INCLUDE = { flocks: ACTIVE_FLOCK } satisfies Prisma.ShedInclude;
const FLOCK_INCLUDE = { shed: { select: { name: true } } } satisfies Prisma.FlockInclude;

const toInt = (value: bigint | number | null | undefined): number =>
  value === null || value === undefined ? 0 : Number(value);

/** `vet_sheds`, `vet_flocks`, `vet_flock_adjustments` (append-only), `vet_flock_production_logs`. */
export class FlocksRepository {
  constructor(private readonly deps: { db: Database }) {}

  // ── sheds ──

  shedById(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).shed.findUnique({ where: { id }, include: SHED_INCLUDE });
  }

  shedsOfFarm(farmId: string, status?: ShedStatus) {
    return this.deps.db.shed.findMany({
      where: { farmId, status: status ?? { not: 'ARCHIVED' } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      include: SHED_INCLUDE,
    });
  }

  createShed(tx: Tx, data: Prisma.ShedUncheckedCreateInput) {
    return tx.shed.create({ data, include: SHED_INCLUDE });
  }

  /** Versioned edit; a status change also requires the current status to be in `allowedFrom`. */
  async updateShed(
    tx: Tx,
    id: string,
    version: number,
    allowedFrom: readonly ShedStatus[] | undefined,
    data: Prisma.ShedUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const n = await tx.shed.updateMany({
      where: {
        id,
        version,
        ...(allowedFrom === undefined ? {} : { status: { in: [...allowedFrom] } }),
      },
      data: { ...data, version: { increment: 1 } },
    });
    return n.count === 1;
  }

  /** Explicit row lock for an archive (conflicts with the FOR KEY SHARE of a flock placement). */
  async lockShedForUpdate(tx: Tx, id: string): Promise<ShedStatus | null> {
    const rows = await tx.$queryRaw<{ status: ShedStatus }[]>`
      SELECT "status"::text AS "status" FROM "vet_sheds" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return rows[0]?.status ?? null;
  }

  /** Placement lock: many placements / renames share it; an archive (FOR UPDATE) waits for it. */
  async lockShedForKeyShare(tx: Tx, id: string): Promise<ShedStatus | null> {
    const rows = await tx.$queryRaw<{ status: ShedStatus }[]>`
      SELECT "status"::text AS "status" FROM "vet_sheds" WHERE "id" = ${id}::uuid FOR KEY SHARE`;
    return rows[0]?.status ?? null;
  }

  activeFlockCount(tx: Tx, shedId: string): Promise<number> {
    return tx.flock.count({ where: { shedId, status: 'ACTIVE' } });
  }

  async archiveShed(tx: Tx, id: string, allowedFrom: readonly ShedStatus[]): Promise<boolean> {
    const n = await tx.shed.updateMany({
      where: { id, status: { in: [...allowedFrom] } },
      data: { status: 'ARCHIVED', version: { increment: 1 } },
    });
    return n.count === 1;
  }

  // ── flocks ──

  flockById(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).flock.findUnique({ where: { id }, include: FLOCK_INCLUDE });
  }

  flocksByIds(ids: readonly string[]) {
    return this.deps.db.flock.findMany({ where: { id: { in: [...ids] } }, include: FLOCK_INCLUDE });
  }

  /** D-81 vet app patients: ACTIVE flocks of many farms. */
  activeOfFarms(farmIds: readonly string[]) {
    return this.deps.db.flock.findMany({
      where: { farmId: { in: [...farmIds] }, status: 'ACTIVE' },
      orderBy: [{ shed: { name: 'asc' } }, { placedOn: 'desc' }, { id: 'asc' }],
      include: FLOCK_INCLUDE,
    });
  }

  flocksOfFarm(farmId: string, status?: FlockStatus) {
    return this.deps.db.flock.findMany({
      where: { farmId, ...(status === undefined ? {} : { status }) },
      orderBy: [{ shed: { name: 'asc' } }, { placedOn: 'desc' }, { id: 'asc' }],
      include: FLOCK_INCLUDE,
    });
  }

  createFlock(tx: Tx, data: Prisma.FlockUncheckedCreateInput) {
    return tx.flock.create({ data, include: FLOCK_INCLUDE });
  }

  /** Versioned edit of an ACTIVE flock (breed, weight). */
  async updateFlock(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.FlockUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const n = await tx.flock.updateMany({
      where: { id, version, status: 'ACTIVE' },
      data: { ...data, version: { increment: 1 } },
    });
    return n.count === 1;
  }

  async closeFlock(
    tx: Tx,
    id: string,
    to: CloseStatus,
    allowedFrom: readonly FlockStatus[],
  ): Promise<boolean> {
    const n = await tx.flock.updateMany({
      where: { id, status: { in: [...allowedFrom] } },
      data: { status: to, closedAt: new Date(), version: { increment: 1 } },
    });
    return n.count === 1;
  }

  /**
   * The ONLY way the live count changes: one conditional UPDATE in the same transaction as the
   * ledger insert. It also takes the flock row lock, so adjustments of one flock serialize.
   * null = flock not ACTIVE, or the count would drop below 0.
   */
  async applyDelta(
    tx: Tx,
    id: string,
    delta: number,
  ): Promise<{ currentCount: number; initialStrength: number } | null> {
    const rows = await tx.$queryRaw<{ currentCount: number; initialStrength: number }[]>`
      UPDATE "vet_flocks"
      SET "currentCount" = "currentCount" + ${delta}::int, "version" = "version" + 1, "updatedAt" = now()
      WHERE "id" = ${id}::uuid AND "status" = 'ACTIVE' AND "currentCount" + ${delta}::int >= 0
      RETURNING "currentCount", "initialStrength"`;
    return rows[0] ?? null;
  }

  /** Lowest running Σ delta over the flock's days (after this transaction's insert). */
  async minRunningDelta(tx: Tx, flockId: string): Promise<number> {
    const rows = await tx.$queryRaw<{ m: bigint | null }[]>`
      SELECT MIN("c") AS "m" FROM (
        SELECT SUM(SUM("delta")) OVER (ORDER BY "effectiveDate") AS "c"
        FROM "vet_flock_adjustments" WHERE "flockId" = ${flockId}::uuid
        GROUP BY "effectiveDate"
      ) AS t`;
    return toInt(rows[0]?.m);
  }

  insertAdjustment(tx: Tx, data: Prisma.FlockAdjustmentUncheckedCreateInput) {
    return tx.flockAdjustment.create({ data });
  }

  adjustmentById(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).flockAdjustment.findUnique({ where: { id } });
  }

  mortalityOn(flockId: string, date: Date) {
    return this.deps.db.flockAdjustment.findFirst({
      where: { flockId, effectiveDate: date, type: 'MORTALITY' },
      select: { id: true },
    });
  }

  adjustments(flockId: string, cursor: string | undefined, take: number) {
    return this.deps.db.flockAdjustment.findMany({
      where: { flockId },
      orderBy: { id: 'desc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
  }

  /** Σ delta of entries dated on or before `date` (the count AS OF that date − initialStrength). */
  async deltaUntil(flockId: string, date: Date, tx?: Tx): Promise<number> {
    const r = await (tx ?? this.deps.db).flockAdjustment.aggregate({
      where: { flockId, effectiveDate: { lte: date } },
      _sum: { delta: true },
    });
    return r._sum.delta ?? 0;
  }

  async deltaBefore(flockId: string, date: Date): Promise<number> {
    const r = await this.deps.db.flockAdjustment.aggregate({
      where: { flockId, effectiveDate: { lt: date } },
      _sum: { delta: true },
    });
    return r._sum.delta ?? 0;
  }

  /** Per-day ledger totals between `from` and `to` (inclusive). */
  async ledgerDays(flockId: string, from: Date, to: Date): Promise<LedgerDay[]> {
    const rows = await this.deps.db.$queryRaw<
      { date: Date; delta: bigint; deaths: bigint; logged: boolean }[]
    >`
      SELECT "effectiveDate" AS "date",
             SUM("delta") AS "delta",
             COALESCE(SUM(-"delta") FILTER (
               WHERE "type" = 'MORTALITY' OR ("type" = 'CORRECTION' AND "correctsType" = 'MORTALITY')
             ), 0) AS "deaths",
             BOOL_OR("type" = 'MORTALITY' OR ("type" = 'CORRECTION' AND "correctsType" = 'MORTALITY')) AS "logged"
      FROM "vet_flock_adjustments"
      WHERE "flockId" = ${flockId}::uuid AND "effectiveDate" BETWEEN ${from}::date AND ${to}::date
      GROUP BY "effectiveDate"`;
    return rows.map((r) => ({
      date: r.date.toISOString().slice(0, 10),
      delta: toInt(r.delta),
      deaths: toInt(r.deaths),
      mortalityLogged: r.logged,
    }));
  }

  /** D-81 vet app: ledgerDays of many flocks from `from` (one grouped read, index flockId, effectiveDate). */
  async ledgerOf(flockIds: readonly string[], from: Date) {
    const rows = await this.deps.db.$queryRaw<
      { flockId: string; date: Date; delta: bigint; deaths: bigint }[]
    >`
      SELECT "flockId", "effectiveDate" AS "date",
             SUM("delta") AS "delta",
             COALESCE(SUM(-"delta") FILTER (
               WHERE "type" = MORTALITY OR ("type" = CORRECTION AND "correctsType" = MORTALITY)
             ), 0) AS "deaths"
      FROM "vet_flock_adjustments"
      WHERE "flockId" = ANY(${[...flockIds]}::uuid[]) AND "effectiveDate" >= ${from}::date
      GROUP BY "flockId", "effectiveDate"`;
    return rows.map((r) => ({
      flockId: r.flockId,
      date: r.date.toISOString().slice(0, 10),
      delta: toInt(r.delta),
      deaths: toInt(r.deaths),
    }));
  }

  productionOf(flockIds: readonly string[], from: Date) {
    return this.deps.db.flockProductionLog.findMany({
      where: { flockId: { in: [...flockIds] }, date: { gte: from } },
      select: { flockId: true, date: true, eggsCollected: true },
    });
  }

  production(flockId: string, from: Date, to: Date) {
    return this.deps.db.flockProductionLog.findMany({
      where: { flockId, date: { gte: from, lte: to } },
      select: { date: true, eggsCollected: true },
    });
  }

  productionOn(flockId: string, date: Date, tx?: Tx) {
    return (tx ?? this.deps.db).flockProductionLog.findUnique({
      where: { flockId_date: { flockId, date } },
    });
  }

  createProduction(tx: Tx, data: Prisma.FlockProductionLogUncheckedCreateInput) {
    return tx.flockProductionLog.create({ data });
  }

  async updateProduction(
    tx: Tx,
    flockId: string,
    date: Date,
    version: number,
    data: { eggsCollected: number; updatedBy: string },
  ): Promise<boolean> {
    const n = await tx.flockProductionLog.updateMany({
      where: { flockId, date, version },
      data: { ...data, version: { increment: 1 } },
    });
    return n.count === 1;
  }

  // ── reconcile ──

  activeFlockIdsAfter(afterId: string | null, take: number) {
    return this.deps.db.flock.findMany({
      where: { status: 'ACTIVE', ...(afterId === null ? {} : { id: { gt: afterId } }) },
      orderBy: { id: 'asc' },
      take,
      select: { id: true },
    });
  }

  /** Reconcile lock: adjustments update this same row, so they queue behind it. */
  async lockFlockForUpdate(
    tx: Tx,
    id: string,
  ): Promise<{ initialStrength: number; currentCount: number } | null> {
    const rows = await tx.$queryRaw<{ initialStrength: number; currentCount: number }[]>`
      SELECT "initialStrength", "currentCount" FROM "vet_flocks" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return rows[0] ?? null;
  }

  async sumDelta(tx: Tx, flockId: string): Promise<number> {
    const r = await tx.flockAdjustment.aggregate({ where: { flockId }, _sum: { delta: true } });
    return r._sum.delta ?? 0;
  }

  async setCount(tx: Tx, id: string, count: number): Promise<void> {
    await tx.flock.update({
      where: { id },
      data: { currentCount: count, version: { increment: 1 } },
    });
  }
}
