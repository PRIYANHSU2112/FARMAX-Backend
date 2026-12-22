import { type Tx, isUniqueViolation } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import type { CallStatus } from './calls.types.js';

export type CallSessionRow = NonNullable<Awaited<ReturnType<CallsRepository['byId']>>>;

/** `vet_call_sessions` + the telephony webhook log. */
export class CallsRepository {
  constructor(private readonly deps: { db: Database }) {}

  byId(id: string, tx?: Tx) {
    return (tx ?? this.deps.db).callSession.findUnique({ where: { id } });
  }

  forConsult(consultationId: string, tx?: Tx) {
    return (tx ?? this.deps.db).callSession.findMany({
      where: { consultationId },
      orderBy: { attempt: 'asc' },
    });
  }

  /** D-81 vet app: call sessions of many consults. */
  forConsults(ids: readonly string[]) {
    return this.deps.db.callSession.findMany({
      where: { consultationId: { in: [...ids] } },
      orderBy: { attempt: 'asc' },
    });
  }

  latestFor(consultationId: string) {
    return this.deps.db.callSession.findFirst({
      where: { consultationId },
      orderBy: { attempt: 'desc' },
    });
  }

  /** Lock the consult's call rows (two parallel "call me" taps serialise here). */
  async lockConsultCalls(tx: Tx, consultationId: string): Promise<void> {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(${`vet-call:${consultationId}`}, 0))`;
  }

  create(tx: Tx, data: Prisma.CallSessionUncheckedCreateInput) {
    return tx.callSession.create({ data });
  }

  update(id: string, data: Prisma.CallSessionUncheckedUpdateInput, tx?: Tx) {
    return (tx ?? this.deps.db).callSession.update({ where: { id }, data });
  }

  async byProviderCallIdForUpdate(tx: Tx, providerCallId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "vet_call_sessions" WHERE "providerCallId" = ${providerCallId} FOR UPDATE`;
    const id = rows[0]?.id;
    return id === undefined ? null : tx.callSession.findUnique({ where: { id } });
  }

  /** One row per (providerCallId, event); false = a duplicate delivery. */
  async recordEvent(
    tx: Tx,
    e: { providerCallId: string; event: string; occurredAt: Date; payload: Prisma.InputJsonValue },
  ): Promise<boolean> {
    try {
      await tx.callWebhookEvent.create({ data: e });
      return true;
    } catch (err) {
      if (isUniqueViolation(err)) return false;
      throw err;
    }
  }

  /** Only a forward move (out-of-order guard is in the service; this is the conditional write). */
  async advance(
    tx: Tx,
    id: string,
    from: CallStatus,
    data: Prisma.CallSessionUncheckedUpdateInput,
  ): Promise<boolean> {
    const n = await tx.callSession.updateMany({ where: { id, status: from }, data });
    return n.count === 1;
  }
}
