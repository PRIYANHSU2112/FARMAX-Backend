import type { SlaRow } from '@farmx/common/metrics';
import { type Tx, prismaErrorCode } from '@farmx/database';
import { type Database, Prisma } from '@farmx/database/client';

import { LIVE_RX, type OutsideRxStatus, type RxStatus } from './prescriptions.types.js';

export type RxRow = NonNullable<Awaited<ReturnType<PrescriptionsRepository['byId']>>>;
export type ItemRow = Awaited<ReturnType<PrescriptionsRepository['itemsOf']>>[number];
export type RxFlockRow = Awaited<ReturnType<PrescriptionsRepository['flocksOf']>>[number];
export type OutsideRow = NonNullable<Awaited<ReturnType<PrescriptionsRepository['outsideById']>>>;
export type TemplateRow = Awaited<ReturnType<PrescriptionsRepository['templates']>>[number];

const ISSUED = { not: 'DRAFT' } as const;

/** Prescriptions, items, flocks, warnings, templates, outside Rx, outcomes and share tokens. */
export class PrescriptionsRepository {
  constructor(private readonly deps: { db: Database }) {}

  /** D-76 #74: outside prescriptions (entered = uploaded, decided = countersigned or rejected by a vet). */
  outsideSlaRows(gte: Date, lt: Date): Promise<SlaRow[]> {
    return this.deps.db.$queryRaw<SlaRow[]>`
      SELECT "createdAt" AS "enteredAt", "reviewedAt" AS "decidedAt" FROM "vet_outside_prescriptions"
      WHERE "status" IN ('UPLOADED', 'UNDER_REVIEW')
         OR ("createdAt" >= ${gte} AND "createdAt" < ${lt})`;
  }

  private client(tx?: Tx) {
    return tx ?? this.deps.db;
  }

  byId(id: string, tx?: Tx) {
    return this.client(tx).prescription.findUnique({ where: { id } });
  }

  async lockById(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "vet_prescriptions" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return rows.length === 0 ? null : tx.prescription.findUnique({ where: { id } });
  }

  itemsOf(rxIds: readonly string[], tx?: Tx) {
    if (rxIds.length === 0) return Promise.resolve([]);
    return this.client(tx).rxItem.findMany({
      where: { rxId: { in: [...rxIds] } },
      orderBy: [{ rxId: 'asc' }, { lineNo: 'asc' }],
    });
  }

  flocksOf(rxIds: readonly string[], tx?: Tx) {
    if (rxIds.length === 0) return Promise.resolve([]);
    return this.client(tx).prescriptionFlock.findMany({
      where: { rxId: { in: [...rxIds] } },
      orderBy: { shedName: 'asc' },
    });
  }

  createRx(tx: Tx, data: Prisma.PrescriptionUncheckedCreateInput) {
    return tx.prescription.create({ data });
  }

  /** Replace a DRAFT's lines and flocks (the trigger refuses this once issued). */
  async replaceChildren(
    tx: Tx,
    rxId: string,
    items: Omit<Prisma.RxItemCreateManyInput, 'rxId'>[],
    flocks: Omit<Prisma.PrescriptionFlockCreateManyInput, 'rxId'>[],
  ): Promise<void> {
    await tx.rxItem.deleteMany({ where: { rxId } });
    await tx.prescriptionFlock.deleteMany({ where: { rxId } });
    await tx.rxItem.createMany({ data: items.map((i) => ({ ...i, rxId })) });
    await tx.prescriptionFlock.createMany({ data: flocks.map((f) => ({ ...f, rxId })) });
  }

  /** Conditional update on (id, status[, version]); null when it moved meanwhile. */
  async update(
    tx: Tx,
    id: string,
    where: { status: RxStatus; version?: number },
    data: Prisma.PrescriptionUncheckedUpdateInput,
  ) {
    try {
      return await tx.prescription.update({
        where: { id, ...where },
        data: { ...data, version: { increment: 1 } },
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }

  /** Rx in force on any of these flocks (duplicate therapy / interactions). */
  async liveOnFlocks(flockIds: readonly string[], excludeIds: readonly string[], today: Date) {
    if (flockIds.length === 0) return [];
    const links = await this.deps.db.prescriptionFlock.findMany({
      where: { flockId: { in: [...flockIds] }, rxId: { notIn: [...excludeIds] } },
      select: { rxId: true },
    });
    const ids = [...new Set(links.map((l) => l.rxId))];
    if (ids.length === 0) return [];
    const rx = await this.deps.db.prescription.findMany({
      where: { id: { in: ids }, status: { in: [...LIVE_RX] }, validTill: { gte: today } },
      select: { id: true, rxNo: true },
    });
    const items = await this.itemsOf(rx.map((r) => r.id));
    return rx.map((r) => ({
      rxId: r.id,
      rxNo: r.rxNo,
      molecules: items.filter((i) => i.rxId === r.id).flatMap((i) => i.molecules),
    }));
  }

  /** Farmer list (never drafts), newest first. */
  listForFarm(q: {
    farmId: string;
    statuses?: readonly RxStatus[];
    antimicrobial?: boolean;
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.prescription.findMany({
      where: {
        farmId: q.farmId,
        status: q.statuses === undefined ? ISSUED : { in: [...q.statuses] },
        ...(q.antimicrobial === undefined ? {} : { isAntimicrobial: q.antimicrobial }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  /** D-81 vet app: newest first (index vetId, createdAt), by status and / or farm. */
  appList(q: { vetId: string; status?: RxStatus; farmId?: string; take: number }) {
    return this.deps.db.prescription.findMany({
      where: {
        vetId: q.vetId,
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
      },
      orderBy: { createdAt: 'desc' },
      take: q.take,
    });
  }

  /** Issued from `from`: created at most 30 days earlier (drafts are short-lived; index vetId, createdAt). */
  issuedOfVet(vetId: string, from: Date) {
    return this.deps.db.prescription.findMany({
      where: {
        vetId,
        createdAt: { gte: new Date(from.getTime() - 30 * 86_400_000) },
        issuedAt: { gte: from },
      },
      select: { issuedAt: true, isAntimicrobial: true },
    });
  }

  listForVet(q: { vetId: string; status?: RxStatus; cursor?: string; take: number }) {
    return this.deps.db.prescription.findMany({
      where: {
        vetId: q.vetId,
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  /** Issued prescriptions created in a range (drafts never count; index: createdAt, status). */
  async stats(createdAt: { gte: Date; lt: Date }, vetIds?: readonly string[]) {
    const rows = await this.deps.db.prescription.groupBy({
      by: ['status', 'isAntimicrobial'],
      where: {
        status: ISSUED,
        createdAt,
        ...(vetIds === undefined ? {} : { vetId: { in: [...vetIds] } }),
      },
      _count: { _all: true },
    });
    return rows.map((r) => ({
      status: r.status,
      antimicrobial: r.isAntimicrobial,
      count: r._count._all,
    }));
  }

  /** Rx numbers by id (admin lists). */
  async rxNos(ids: readonly string[]): Promise<Map<string, string | null>> {
    const rows = await this.deps.db.prescription.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, rxNo: true },
    });
    return new Map(rows.map((r) => [r.id, r.rxNo]));
  }

  adminList(q: {
    status?: RxStatus;
    vetIds?: readonly string[];
    farmId?: string;
    antimicrobial?: boolean;
    from?: Date;
    to?: Date;
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.prescription.findMany({
      where: {
        status: q.status ?? ISSUED,
        ...(q.vetIds === undefined ? {} : { vetId: { in: [...q.vetIds] } }),
        ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
        ...(q.antimicrobial === undefined ? {} : { isAntimicrobial: q.antimicrobial }),
        ...(q.from === undefined && q.to === undefined
          ? {}
          : { issuedAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lt: q.to } : {}) } }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  forConsultation(consultationId: string) {
    return this.deps.db.prescription.findMany({
      where: { consultationId, status: ISSUED },
      orderBy: { issuedAt: 'asc' },
    });
  }

  countLive(farmId: string, today: Date) {
    return this.deps.db.prescription.count({
      where: { farmId, status: { in: ['ACTIVE', 'PARTLY_DISPENSED'] }, validTill: { gte: today } },
    });
  }

  /** In-force Rx past their validity (the expiry job filters out open reservations, #27). */
  dueForExpiry(today: Date) {
    return this.deps.db.prescription.findMany({
      where: { status: { in: ['ACTIVE', 'PARTLY_DISPENSED'] }, validTill: { lt: today } },
      select: { id: true },
      take: 1000,
    });
  }

  async expire(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0;
    return this.deps.db.$executeRaw`
      UPDATE "vet_prescriptions"
      SET "prevStatus" = "status", "status" = 'EXPIRED', "statusReason" = 'Validity ended',
          "version" = "version" + 1, "updatedAt" = now()
      WHERE "id" = ANY(${[...ids]}::uuid[]) AND "status" IN ('ACTIVE', 'PARTLY_DISPENSED')`;
  }

  /** FOR UPDATE on Rx lines in id order (checkout cap, commit; #2 two checkouts on one Rx). */
  async lockItems(tx: Tx, ids: readonly string[]) {
    if (ids.length === 0) return [];
    await tx.$queryRaw`SELECT "id" FROM "vet_rx_items" WHERE "id" = ANY(${[...ids].sort()}::uuid[]) ORDER BY "id" FOR UPDATE`;
    return tx.rxItem.findMany({ where: { id: { in: [...ids] } } });
  }

  /** Unbought-Rx reminder stage (once per stage). */
  async claimReminder(id: string, stage: number): Promise<boolean> {
    const n = await this.deps.db.prescription.updateMany({
      where: { id, reminderStage: { lt: stage }, status: 'ACTIVE' },
      data: { reminderStage: stage },
    });
    return n.count === 1;
  }

  /** ACTIVE Rx issued in [from, to) (unbought reminders / nudges). */
  activeIssuedBetween(from: Date, to: Date, farmId?: string) {
    return this.deps.db.prescription.findMany({
      where: {
        status: 'ACTIVE',
        issuedAt: { gte: from, lt: to },
        repeatConfig: { equals: Prisma.AnyNull },
        ...(farmId === undefined ? {} : { farmId }),
      },
      select: {
        id: true,
        rxNo: true,
        farmId: true,
        farmerUserId: true,
        vetId: true,
        issuedAt: true,
        reminderStage: true,
      },
      take: 500,
    });
  }

  /** Reports: issued Rx per vet in [from, to). */
  /** D-76 #62: prescriptions issued in [from, to). */
  async issuedIds(from: Date, to: Date): Promise<string[]> {
    const rows = await this.deps.db.prescription.findMany({
      where: { status: { not: 'DRAFT' }, issuedAt: { gte: from, lt: to } },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /** D-76 #62: how many of these consultations ended in a prescription (not draft, not cancelled). */
  async consultsWithRx(consultIds: readonly string[]): Promise<number> {
    if (consultIds.length === 0) return 0;
    const rows = await this.deps.db.prescription.groupBy({
      by: ['consultationId'],
      where: {
        consultationId: { in: [...consultIds] },
        status: { notIn: ['DRAFT', 'CANCELLED'] },
      },
    });
    return rows.length;
  }

  issuedByVet(from: Date, to: Date) {
    return this.deps.db.prescription.groupBy({
      by: ['vetId'],
      where: { status: { not: 'DRAFT' }, issuedAt: { gte: from, lt: to } },
      _count: { _all: true },
    });
  }

  /** Reports: antimicrobial Rx issued in [from, to) with their lines (FR-RX-15). */
  async antimicrobialIssued(from: Date, to: Date, vetIds?: readonly string[]) {
    const rx = await this.deps.db.prescription.findMany({
      where: {
        status: { not: 'DRAFT' },
        isAntimicrobial: true,
        issuedAt: { gte: from, lt: to },
        ...(vetIds === undefined ? {} : { vetId: { in: [...vetIds] } }),
      },
      select: { id: true, farmId: true, vetId: true },
      take: 5000,
    });
    const items =
      rx.length === 0
        ? []
        : await this.deps.db.rxItem.findMany({
            where: { rxId: { in: rx.map((r) => r.id) } },
            select: {
              rxId: true,
              molecules: true,
              prescribedQty: true,
              packUnit: true,
              productName: true,
            },
          });
    return { rx, items };
  }

  // ── warnings ──

  async replaceShownWarnings(
    tx: Tx,
    rxId: string,
    rows: {
      type: 'DUPLICATE_THERAPY' | 'INTERACTION' | 'OFF_LABEL';
      lineNo: number | null;
      message: string;
      relatedRxId: string | null;
    }[],
  ): Promise<void> {
    await tx.rxWarning.updateMany({
      where: { rxId, status: 'SHOWN' },
      data: { status: 'CHANGED', decidedAt: new Date() },
    });
    if (rows.length > 0)
      await tx.rxWarning.createMany({
        data: rows.map((r) => ({ ...r, rxId, status: 'SHOWN' as const })),
      });
  }

  async overrideWarnings(
    tx: Tx,
    rxId: string,
    rows: {
      type: 'DUPLICATE_THERAPY' | 'INTERACTION' | 'OFF_LABEL';
      lineNo: number | null;
      message: string;
      relatedRxId: string | null;
      overrideReason: string;
    }[],
  ): Promise<void> {
    await tx.rxWarning.updateMany({
      where: { rxId, status: 'SHOWN' },
      data: { status: 'CHANGED', decidedAt: new Date() },
    });
    if (rows.length > 0)
      await tx.rxWarning.createMany({
        data: rows.map((r) => ({
          ...r,
          rxId,
          status: 'OVERRIDDEN' as const,
          decidedAt: new Date(),
        })),
      });
  }

  warnings(q: {
    type?: 'DUPLICATE_THERAPY' | 'INTERACTION' | 'OFF_LABEL';
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.rxWarning.findMany({
      where: {
        status: 'OVERRIDDEN',
        ...(q.type === undefined ? {} : { type: q.type }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  warningsOf(rxId: string) {
    return this.deps.db.rxWarning.findMany({
      where: { rxId, status: { in: ['SHOWN', 'OVERRIDDEN'] } },
      orderBy: { createdAt: 'asc' },
    });
  }

  // ── templates ──

  templates(activeOnly: boolean) {
    return this.deps.db.rxTemplate.findMany({
      where: activeOnly ? { active: true } : {},
      orderBy: { name: 'asc' },
      take: 500,
    });
  }

  templateById(id: string) {
    return this.deps.db.rxTemplate.findUnique({ where: { id } });
  }

  templateItems(templateIds: readonly string[]) {
    if (templateIds.length === 0) return Promise.resolve([]);
    return this.deps.db.rxTemplateItem.findMany({
      where: { templateId: { in: [...templateIds] } },
      orderBy: [{ templateId: 'asc' }, { lineNo: 'asc' }],
    });
  }

  createTemplate(tx: Tx, data: Prisma.RxTemplateUncheckedCreateInput) {
    return tx.rxTemplate.create({ data });
  }

  async updateTemplate(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.RxTemplateUncheckedUpdateInput,
  ) {
    try {
      return await tx.rxTemplate.update({
        where: { id, version },
        data: { ...data, version: { increment: 1 } },
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }

  async replaceTemplateItems(
    tx: Tx,
    templateId: string,
    items: Omit<Prisma.RxTemplateItemCreateManyInput, 'templateId'>[],
  ) {
    await tx.rxTemplateItem.deleteMany({ where: { templateId } });
    if (items.length > 0)
      await tx.rxTemplateItem.createMany({ data: items.map((i) => ({ ...i, templateId })) });
  }

  // ── outside Rx ──

  createOutside(tx: Tx, data: Prisma.OutsidePrescriptionUncheckedCreateInput) {
    return tx.outsidePrescription.create({ data });
  }

  outsideById(id: string, tx?: Tx) {
    return this.client(tx).outsidePrescription.findUnique({ where: { id } });
  }

  listOutside(q: {
    farmId?: string;
    status?: OutsideRxStatus;
    reviewerVetId?: string;
    cursor?: string;
    take: number;
  }) {
    return this.deps.db.outsidePrescription.findMany({
      where: {
        ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.reviewerVetId === undefined ? {} : { reviewerVetId: q.reviewerVetId }),
        ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: q.take,
    });
  }

  async moveOutside(
    tx: Tx,
    id: string,
    from: OutsideRxStatus,
    to: OutsideRxStatus,
    data: Prisma.OutsidePrescriptionUncheckedUpdateInput,
  ) {
    try {
      return await tx.outsidePrescription.update({
        where: { id, status: from },
        data: { ...data, status: to, prevStatus: from, version: { increment: 1 } },
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }

  async assignOutside(
    tx: Tx,
    id: string,
    status: OutsideRxStatus,
    data: Prisma.OutsidePrescriptionUncheckedUpdateInput,
  ) {
    const n = await tx.outsidePrescription.updateMany({
      where: { id, status },
      data: { ...data, version: { increment: 1 } },
    });
    return n.count === 1;
  }

  // ── outcome ──

  /** D-81 vet app: outcomes of many prescriptions. */
  outcomesOf(rxIds: readonly string[]) {
    return this.deps.db.rxOutcome.findMany({ where: { rxId: { in: [...rxIds] } } });
  }

  /** D-81 vet app: many prescriptions by id. */
  byIds(ids: readonly string[]) {
    return this.deps.db.prescription.findMany({ where: { id: { in: [...ids] } } });
  }

  outcome(rxId: string) {
    return this.deps.db.rxOutcome.findUnique({ where: { rxId } });
  }

  createOutcome(tx: Tx, data: Prisma.RxOutcomeUncheckedCreateInput) {
    return tx.rxOutcome.create({ data });
  }

  async updateOutcome(
    tx: Tx,
    rxId: string,
    version: number,
    data: Prisma.RxOutcomeUncheckedUpdateInput,
  ) {
    try {
      return await tx.rxOutcome.update({
        where: { rxId, version },
        data: { ...data, version: { increment: 1 } },
      });
    } catch (err) {
      if (prismaErrorCode(err) === 'P2025') return null;
      throw err;
    }
  }

  // ── share tokens ──

  createToken(data: Prisma.ShareTokenUncheckedCreateInput, tx?: Tx) {
    return this.client(tx).shareToken.create({ data });
  }

  tokenById(id: string) {
    return this.deps.db.shareToken.findUnique({ where: { id } });
  }

  /** The long-lived QR token of an Rx (created at issue). */
  qrToken(rxId: string) {
    return this.deps.db.shareToken.findFirst({
      where: { kind: 'RX', targetId: rxId, revokedAt: null, scope: { equals: { qr: true } } },
      orderBy: { createdAt: 'asc' },
    });
  }
}
