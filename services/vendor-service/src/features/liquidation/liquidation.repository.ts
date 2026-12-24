import { type Tx, cursorArgs } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { istDay } from '../../adapters/clock.js';

export type LadderRow = Prisma.VndLiqLadderGetPayload<object>;
export type LadderChangeRow = Prisma.VndLiqLadderChangeGetPayload<object>;
export type ProgrammeRow = Prisma.VndLiqProgrammeGetPayload<object>;
export type Day180Row = Prisma.VndDay180DecisionGetPayload<object>;
export type JsonValue = Prisma.JsonValue;
export type JsonInput = Prisma.InputJsonValue;
interface Page {
  cursor?: string;
  limit: number;
}

/** vendor_liq_ladders, vendor_liq_ladder_changes, vendor_liq_programmes, vendor_day180_decisions. */
export class LiquidationRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  /** LDC / LIQ numbers: YYMM + a per-month sequence (vendor_sequences). */
  async nextNo(tx: Tx, kind: 'LDC' | 'LIQ'): Promise<string> {
    const period = istDay().slice(2, 7).replace('-', '');
    const [r] = await tx.$queryRaw<{ n: number }[]>`
      INSERT INTO "vendor_sequences" ("kind", "period", "next") VALUES (${kind}, ${period}, 2)
      ON CONFLICT ("kind", "period") DO UPDATE SET "next" = "vendor_sequences"."next" + 1
      RETURNING ("next" - 1)::int AS "n"`;
    return `${kind}-${period}-${String(r?.n ?? 1).padStart(5, '0')}`;
  }

  // ── ladders ──

  ladders(vendorId: string): Promise<LadderRow[]> {
    return this.db.vndLiqLadder.findMany({ where: { vendorId } });
  }

  async lockLadder(tx: Tx, vendorId: string, categoryId: string): Promise<LadderRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "vendor_liq_ladders" WHERE "vendorId" = ${vendorId}::uuid AND "categoryId" = ${categoryId}::uuid FOR UPDATE`;
    return tx.vndLiqLadder.findUnique({ where: { vendorId_categoryId: { vendorId, categoryId } } });
  }

  upsertLadder(tx: Tx, vendorId: string, categoryId: string, tiers: Prisma.InputJsonValue, changeId: string) {
    return tx.vndLiqLadder.upsert({
      where: { vendorId_categoryId: { vendorId, categoryId } },
      create: { vendorId, categoryId, tiers, changeId },
      update: { tiers, changeId, version: { increment: 1 } },
    });
  }

  /** Numbers of the given ladder changes (≤ 100 ids). */
  async changeNos(ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    return (await this.db.vndLiqLadderChange.findMany({ where: { id: { in: ids.slice(0, 100) } }, select: { changeNo: true }, orderBy: { changeNo: 'asc' } })).map((c) => c.changeNo);
  }

  pendingChanges(vendorId: string): Promise<LadderChangeRow[]> {
    return this.db.vndLiqLadderChange.findMany({ where: { vendorId, status: 'PENDING' } });
  }

  /** Serialises ladder edits of one vendor × category (advisory lock until commit). */
  async lockCategory(tx: Tx, vendorId: string, categoryId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`liq-ladder:${vendorId}:${categoryId}`}))`;
  }

  withdrawPending(tx: Tx, vendorId: string, categoryId: string) {
    return tx.vndLiqLadderChange.updateMany({
      where: { vendorId, categoryId, status: 'PENDING' },
      data: { status: 'WITHDRAWN', reason: 'Replaced by a newer change', version: { increment: 1 } },
    });
  }

  createChange(tx: Tx, data: Prisma.VndLiqLadderChangeUncheckedCreateInput) {
    return tx.vndLiqLadderChange.create({ data });
  }

  change(id: string, tx?: Tx): Promise<LadderChangeRow | null> {
    return (tx ?? this.db).vndLiqLadderChange.findUnique({ where: { id } });
  }

  async lockChange(tx: Tx, id: string): Promise<LadderChangeRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "vendor_liq_ladder_changes" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.change(id, tx);
  }

  updateChange(tx: Tx, id: string, data: Prisma.VndLiqLadderChangeUncheckedUpdateInput) {
    return tx.vndLiqLadderChange.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  changes(q: Page & { status?: string; vendorId?: string }): Promise<LadderChangeRow[]> {
    return this.db.vndLiqLadderChange.findMany({
      where: { ...(q.status === undefined ? {} : { status: q.status }), ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }) },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }

  // ── programmes ──

  createProgramme(tx: Tx, data: Prisma.VndLiqProgrammeUncheckedCreateInput) {
    return tx.vndLiqProgramme.create({ data });
  }

  programme(id: string, tx?: Tx): Promise<ProgrammeRow | null> {
    return (tx ?? this.db).vndLiqProgramme.findUnique({ where: { id } });
  }

  async lockProgramme(tx: Tx, id: string): Promise<ProgrammeRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "vendor_liq_programmes" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.programme(id, tx);
  }

  updateProgramme(tx: Tx, id: string, data: Prisma.VndLiqProgrammeUncheckedUpdateInput) {
    return tx.vndLiqProgramme.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  programmes(q: Page & { vendorId?: string; state?: string[]; tool?: string; from?: Date }): Promise<ProgrammeRow[]> {
    return this.db.vndLiqProgramme.findMany({
      where: {
        ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
        ...(q.state === undefined ? {} : { state: { in: q.state } }),
        ...(q.tool === undefined ? {} : { tool: q.tool }),
        ...(q.from === undefined ? {} : { endOn: { gte: q.from } }),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }

  /** Programmes of a vendor ending on or after a day (report, year-end bookings; ≤ 1,000). */
  programmesSince(vendorId: string, from: Date): Promise<ProgrammeRow[]> {
    return this.db.vndLiqProgramme.findMany({ where: { vendorId, endOn: { gte: from } }, orderBy: { id: 'desc' }, take: 1_000 });
  }

  // ── day-180 decisions ──

  decisions(vendorId: string, lotKeys: readonly string[]): Promise<Day180Row[]> {
    return lotKeys.length === 0 ? Promise.resolve([]) : this.db.vndDay180Decision.findMany({ where: { vendorId, lotKey: { in: [...lotKeys] } } });
  }

  decision(id: string, tx?: Tx): Promise<Day180Row | null> {
    return (tx ?? this.db).vndDay180Decision.findUnique({ where: { id } });
  }

  /** Serialises decisions on one lot (advisory lock until commit, so two first submits never race). */
  async lockDecisionByLot(tx: Tx, vendorId: string, lotKey: string): Promise<Day180Row | null> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`d180:${vendorId}:${lotKey}`}))`;
    return tx.vndDay180Decision.findUnique({ where: { vendorId_lotKey: { vendorId, lotKey } } });
  }

  async lockDecision(tx: Tx, id: string): Promise<Day180Row | null> {
    await tx.$queryRaw`SELECT 1 FROM "vendor_day180_decisions" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.decision(id, tx);
  }

  createDecision(tx: Tx, data: Prisma.VndDay180DecisionUncheckedCreateInput) {
    return tx.vndDay180Decision.create({ data });
  }

  updateDecision(tx: Tx, id: string, data: Prisma.VndDay180DecisionUncheckedUpdateInput) {
    return tx.vndDay180Decision.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  decisionQueue(q: Page & { status?: string; vendorId?: string }): Promise<Day180Row[]> {
    return this.db.vndDay180Decision.findMany({
      where: { ...(q.status === undefined ? {} : { status: q.status }), ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }) },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }
}
