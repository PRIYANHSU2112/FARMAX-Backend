import { type Tx, prismaErrorCode } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import type { FollowUpStatus, FollowUpType } from './clinical.types.js';

export type NoteRow = NonNullable<Awaited<ReturnType<ClinicalRepository['note']>>>;
export type FollowUpRow = Awaited<ReturnType<ClinicalRepository['followUps']>>[number];

/** `vet_clinical_notes`, addenda and `vet_follow_ups`. */
export class ClinicalRepository {
  constructor(private readonly deps: { db: Database }) {}

  note(consultationId: string, tx?: Tx) {
    return (tx ?? this.deps.db).clinicalNote.findUnique({ where: { consultationId } });
  }

  notesOf(consultationIds: readonly string[]) {
    return this.deps.db.clinicalNote.findMany({
      where: { consultationId: { in: [...consultationIds] } },
      select: { consultationId: true, finalizedAt: true, provisionalDiagnosis: true },
    });
  }

  createNote(tx: Tx, data: Prisma.ClinicalNoteUncheckedCreateInput) {
    return tx.clinicalNote.create({ data });
  }

  /** Optimistic edit of an unfinalized note (0 rows → version moved or finalized). */
  async updateNote(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.ClinicalNoteUncheckedUpdateInput,
  ) {
    try {
      return await tx.clinicalNote.update({
        where: { id, version, finalizedAt: null },
        data: { ...data, version: { increment: 1 } },
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }

  async finalize(tx: Tx, id: string): Promise<boolean> {
    const n = await tx.clinicalNote.updateMany({
      where: { id, finalizedAt: null },
      data: { finalizedAt: new Date(), version: { increment: 1 } },
    });
    return n.count === 1;
  }

  setReminderStage(tx: Tx, id: string, stage: number) {
    return tx.clinicalNote.updateMany({
      where: { id, reminderStage: { lt: stage }, finalizedAt: null },
      data: { reminderStage: stage },
    });
  }

  addAddendum(tx: Tx, data: Prisma.ClinicalNoteAddendumUncheckedCreateInput) {
    return tx.clinicalNoteAddendum.create({ data });
  }

  addenda(noteId: string) {
    return this.deps.db.clinicalNoteAddendum.findMany({
      where: { noteId },
      orderBy: { createdAt: 'asc' },
      select: { id: true, text: true, createdAt: true },
    });
  }

  /** D-81 vet app: full notes of many consults. */
  fullNotesOf(consultationIds: readonly string[]) {
    return this.deps.db.clinicalNote.findMany({
      where: { consultationId: { in: [...consultationIds] } },
    });
  }

  addendaOf(consultationIds: readonly string[]) {
    return this.deps.db.clinicalNoteAddendum.findMany({
      where: { consultationId: { in: [...consultationIds] } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, consultationId: true, text: true, createdAt: true },
    });
  }

  followUps(consultationIds: readonly string[]) {
    return this.deps.db.followUp.findMany({
      where: { consultationId: { in: [...consultationIds] } },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** Every follow-up, newest first (keyset on id). */
  adminFollowUps(q: {
    status?: FollowUpStatus;
    type?: FollowUpType;
    farmId?: string;
    vetIds?: readonly string[];
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.followUp.findMany({
      where: {
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.type === undefined ? {} : { type: q.type }),
        ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
        ...(q.vetIds === undefined ? {} : { vetId: { in: [...q.vetIds] } }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  /** Field visits of a farm still ahead ("My tests" cards). */
  fieldVisitsOfFarm(farmId: string) {
    return this.deps.db.followUp.findMany({
      where: { farmId, type: 'FIELD_VISIT', status: { in: ['CONDITIONAL', 'CONFIRMED'] } },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
  }

  followUpById(id: string) {
    return this.deps.db.followUp.findUnique({ where: { id } });
  }

  createFollowUps(tx: Tx, rows: Prisma.FollowUpCreateManyInput[]) {
    return rows.length === 0
      ? Promise.resolve({ count: 0 })
      : tx.followUp.createMany({ data: rows });
  }

  async moveFollowUp(id: string, from: FollowUpStatus, to: FollowUpStatus, note: string | null) {
    try {
      return await this.deps.db.followUp.update({
        where: { id, status: from },
        data: {
          status: to,
          prevStatus: from,
          decidedAt: new Date(),
          ...(note === null ? {} : { note }),
          version: { increment: 1 },
        },
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }
}
