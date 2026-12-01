import { type Tx, prismaErrorCode } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import type { RepeatCycleStatus, RepeatPlanStatus } from './repeats.types.js';

export type PlanRow = NonNullable<Awaited<ReturnType<RepeatsRepository['planById']>>>;
export type CycleRow = Awaited<ReturnType<RepeatsRepository['cyclesOf']>>[number];

/** `vet_repeat_plans` + `vet_repeat_cycles`. */
export class RepeatsRepository {
  constructor(private readonly deps: { db: Database }) {}

  planById(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).repeatPlan.findUnique({ where: { id } });
  }

  planByRx(rxId: string, tx?: Tx) {
    return (tx ?? this.deps.db).repeatPlan.findUnique({ where: { rxId } });
  }

  plansByRx(rxIds: readonly string[]) {
    return this.deps.db.repeatPlan.findMany({ where: { rxId: { in: [...rxIds] } } });
  }

  /** Every plan, newest first (keyset on id). */
  adminList(q: {
    status?: RepeatPlanStatus;
    farmId?: string;
    vetIds?: readonly string[];
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.repeatPlan.findMany({
      where: {
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
        ...(q.vetIds === undefined ? {} : { vetId: { in: [...q.vetIds] } }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  async lockPlan(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT "id" FROM "vet_repeat_plans" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.repeatPlan.findUnique({ where: { id } });
  }

  createPlan(tx: Tx, data: Prisma.RepeatPlanUncheckedCreateInput) {
    return tx.repeatPlan.create({ data });
  }

  createCycles(tx: Tx, rows: Prisma.RepeatCycleCreateManyInput[]) {
    return tx.repeatCycle.createMany({ data: rows });
  }

  cyclesOf(planIds: readonly string[], tx?: Tx) {
    return (tx ?? this.deps.db).repeatCycle.findMany({
      where: { planId: { in: [...planIds] } },
      orderBy: [{ planId: 'asc' }, { cycleNo: 'asc' }],
    });
  }

  cycleByCheckoutRef(checkoutRef: string) {
    return this.deps.db.repeatCycle.findFirst({ where: { checkoutRef } });
  }

  cycleByOrder(orderId: string, tx?: Tx) {
    return (tx ?? this.deps.db).repeatCycle.findFirst({ where: { orderId } });
  }

  async lockCycle(tx: Tx, planId: string, cycleNo: number) {
    await tx.$queryRaw`SELECT "id" FROM "vet_repeat_cycles" WHERE "planId" = ${planId}::uuid AND "cycleNo" = ${cycleNo} FOR UPDATE`;
    return tx.repeatCycle.findUnique({ where: { planId_cycleNo: { planId, cycleNo } } });
  }

  async movePlan(
    tx: Tx,
    id: string,
    from: RepeatPlanStatus,
    to: RepeatPlanStatus,
    reason: string | null,
  ) {
    try {
      return await tx.repeatPlan.update({
        where: { id, status: from },
        data: { status: to, prevStatus: from, statusReason: reason, version: { increment: 1 } },
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }

  async moveCycle(
    tx: Tx,
    id: string,
    from: RepeatCycleStatus,
    to: RepeatCycleStatus,
    data: Prisma.RepeatCycleUncheckedUpdateInput = {},
  ) {
    try {
      return await tx.repeatCycle.update({
        where: { id, status: from },
        data: { ...data, status: to, prevStatus: from },
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }

  setCycleAddress(tx: Tx, id: string, addressId: string) {
    return tx.repeatCycle.updateMany({ where: { id, status: 'SCHEDULED' }, data: { addressId } });
  }

  /** SCHEDULED cycles of ACTIVE plans due on or before `openUntil` and not prompted yet. */
  toPrompt(openUntil: Date) {
    return this.deps.db.repeatCycle.findMany({
      where: { status: 'SCHEDULED', promptedAt: null, dueOn: { lte: openUntil } },
      take: 200,
    });
  }

  markPrompted(tx: Tx, id: string) {
    return tx.repeatCycle.updateMany({
      where: { id, promptedAt: null },
      data: { promptedAt: new Date() },
    });
  }

  scheduledPastCutoff(now: Date) {
    return this.deps.db.repeatCycle.findMany({
      where: { status: 'SCHEDULED', cutoffAt: { lte: now } },
      take: 200,
    });
  }

  cancellingPlans() {
    return this.deps.db.repeatPlan.findMany({
      where: { status: 'CANCELLING' },
      take: 200,
      orderBy: { updatedAt: 'asc' },
    });
  }

  /** Open cycles of a farm's plans (nudges: due for payment). */
  async openCyclesOfFarm(farmId: string, openUntil: Date) {
    const plans = await this.deps.db.repeatPlan.findMany({
      where: { farmId, status: 'ACTIVE' },
      select: { id: true, rxId: true },
    });
    if (plans.length === 0) return [];
    const cycles = await this.deps.db.repeatCycle.findMany({
      where: {
        planId: { in: plans.map((p) => p.id) },
        status: 'SCHEDULED',
        dueOn: { lte: openUntil },
      },
      orderBy: { dueOn: 'asc' },
    });
    return cycles.map((c) => ({ ...c, rxId: plans.find((p) => p.id === c.planId)?.rxId ?? null }));
  }
}
