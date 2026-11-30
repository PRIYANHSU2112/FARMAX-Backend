import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

/** `vet_availability_rules`, `vet_availability_versions`, `vet_time_off`, `vet_holidays`. */
export class AvailabilityRepository {
  constructor(private readonly deps: { db: Database }) {}

  rules(vetId: string, tx?: Tx) {
    return (tx ?? this.deps.db).vetAvailabilityRule.findMany({
      where: { vetId },
      orderBy: [{ weekday: 'asc' }, { startMinute: 'asc' }],
    });
  }

  rulesFor(vetIds: readonly string[]) {
    return this.deps.db.vetAvailabilityRule.findMany({
      where: { vetId: { in: [...vetIds] } },
      orderBy: [{ weekday: 'asc' }, { startMinute: 'asc' }],
    });
  }

  async replaceRules(
    tx: Tx,
    vetId: string,
    rows: Prisma.VetAvailabilityRuleCreateManyInput[],
  ): Promise<void> {
    await tx.vetAvailabilityRule.deleteMany({ where: { vetId } });
    if (rows.length > 0) await tx.vetAvailabilityRule.createMany({ data: rows });
  }

  /** Current replace-all version (0 before the first save). */
  async version(tx: Tx | undefined, vetId: string): Promise<number> {
    const row = await (tx ?? this.deps.db).vetAvailabilityVersion.findUnique({ where: { vetId } });
    return row?.version ?? 0;
  }

  async bumpVersion(tx: Tx, vetId: string, by: string): Promise<number> {
    const row = await tx.vetAvailabilityVersion.upsert({
      where: { vetId },
      create: { vetId, version: 1, updatedBy: by },
      update: { version: { increment: 1 }, updatedBy: by },
    });
    return row.version;
  }

  timeOff(vetId: string, endingAfter: Date) {
    return this.deps.db.vetTimeOff.findMany({
      where: { vetId, endsAt: { gt: endingAfter } },
      orderBy: { startsAt: 'asc' },
    });
  }

  /** Time off of one vet overlapping [start, end) (in the booking transaction). */
  overlappingTimeOff(tx: Tx, vetId: string, start: Date, end: Date) {
    return tx.vetTimeOff.count({ where: { vetId, startsAt: { lt: end }, endsAt: { gt: start } } });
  }

  /** Holidays on one IST date that apply to a vet (global, or the vet's warehouse). */
  holidaysOn(tx: Tx, date: Date, nodeId: string | null) {
    return tx.vetHoliday.count({
      where: { date, OR: [{ nodeId: null }, ...(nodeId === null ? [] : [{ nodeId }])] },
    });
  }

  timeOffFor(vetIds: readonly string[], endingAfter: Date) {
    return this.deps.db.vetTimeOff.findMany({
      where: { vetId: { in: [...vetIds] }, endsAt: { gt: endingAfter } },
      select: { vetId: true, startsAt: true, endsAt: true },
    });
  }

  timeOffById(id: string) {
    return this.deps.db.vetTimeOff.findUnique({ where: { id } });
  }

  createTimeOff(tx: Tx, data: Prisma.VetTimeOffUncheckedCreateInput) {
    return tx.vetTimeOff.create({ data });
  }

  async deleteTimeOff(tx: Tx, id: string): Promise<boolean> {
    return (await tx.vetTimeOff.deleteMany({ where: { id } })).count === 1;
  }

  /** Holidays from `from` (IST date): every global one + those of `nodeIds` (undefined = all). */
  holidays(from: Date, nodeIds?: readonly string[]) {
    return this.deps.db.vetHoliday.findMany({
      where: {
        date: { gte: from },
        ...(nodeIds === undefined
          ? {}
          : { OR: [{ nodeId: null }, { nodeId: { in: [...nodeIds] } }] }),
      },
      orderBy: [{ date: 'asc' }, { id: 'asc' }],
      take: 500,
    });
  }

  holidayById(id: string) {
    return this.deps.db.vetHoliday.findUnique({ where: { id } });
  }

  createHoliday(tx: Tx, data: Prisma.VetHolidayUncheckedCreateInput) {
    return tx.vetHoliday.create({ data });
  }

  async deleteHoliday(tx: Tx, id: string): Promise<boolean> {
    return (await tx.vetHoliday.deleteMany({ where: { id } })).count === 1;
  }
}
