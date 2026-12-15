import { type Tx, cursorArgs } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { istDay } from '../../adapters/clock.js';

export type ApplicationRow = Prisma.VndApplicationGetPayload<object>;
export type DocumentRow = Prisma.VndApplicationDocumentGetPayload<object>;
export type RegistryRow = Prisma.VndRegistryCheckGetPayload<object>;

/** Applications still in front of staff (one per GSTIN at a time). */
export const OPEN_STATUSES = ['SUBMITTED', 'IN_REVIEW', 'RETURNED', 'APPROVING'] as const;

export interface QueueQuery {
  status?: string;
  q?: string;
  cursor?: string;
  limit: number;
}

/** vendor_applications, vendor_application_documents, vendor_registry_checks, vendor_acknowledgements. */
export class ApplicationsRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  find(id: string, tx?: Tx): Promise<ApplicationRow | null> {
    return (tx ?? this.db).vndApplication.findUnique({ where: { id } });
  }

  /** Session check: only what the guard needs. */
  sessionOf(id: string) {
    return this.db.vndApplication.findUnique({ where: { id }, select: { id: true, sessionNo: true, erasedAt: true } });
  }

  /** Row lock in the caller's transaction (lock_timeout 3 s → 503 VENDOR_BUSY). */
  async lock(tx: Tx, id: string): Promise<boolean> {
    const rows = await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT 1 FROM "vendor_applications" WHERE "id" = ${id}::uuid FOR UPDATE`);
    return rows.length > 0;
  }

  async nextNo(tx: Tx): Promise<string> {
    const period = istDay().slice(2, 7).replace('-', '');
    const [r] = await tx.$queryRaw<{ n: number }[]>`
      INSERT INTO "vendor_sequences" ("kind", "period", "next") VALUES ('VAP', ${period}, 2)
      ON CONFLICT ("kind", "period") DO UPDATE SET "next" = "vendor_sequences"."next" + 1
      RETURNING ("next" - 1)::int AS "n"`;
    return `VAP-${period}-${String(r?.n ?? 1).padStart(5, '0')}`;
  }

  create(tx: Tx, data: Prisma.VndApplicationUncheckedCreateInput): Promise<ApplicationRow> {
    return tx.vndApplication.create({ data });
  }

  /** Update at the locked row's version; bumps the version. */
  update(tx: Tx, id: string, data: Prisma.VndApplicationUncheckedUpdateInput): Promise<ApplicationRow> {
    return tx.vndApplication.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  /** Erasure: the given blanks plus the structured address (JSON null). */
  erase(tx: Tx, id: string, data: Prisma.VndApplicationUncheckedUpdateInput): Promise<ApplicationRow> {
    return tx.vndApplication.update({ where: { id }, data: { ...data, address: Prisma.DbNull, version: { increment: 1 } } });
  }

  /** Another open application with this GSTIN (one at a time). */
  openWithGstin(gstin: string, exceptId: string | null, tx?: Tx) {
    return (tx ?? this.db).vndApplication.findFirst({
      where: { gstin, status: { in: [...OPEN_STATUSES] }, ...(exceptId === null ? {} : { id: { not: exceptId } }) },
      select: { id: true, status: true },
    });
  }

  /** Resume request: the latest application of a mobile / email (not erased). */
  latestByContact(by: { mobile?: string; email?: string }) {
    return this.db.vndApplication.findFirst({
      where: { erasedAt: null, ...(by.mobile === undefined ? { contactEmail: by.email ?? '' } : { mobile: by.mobile }) },
      orderBy: { lastActivityAt: 'desc' },
      select: { id: true, contactEmail: true, contactName: true, appNo: true, status: true },
    });
  }

  queue(q: QueueQuery) {
    const text = q.q?.trim();
    return this.db.vndApplication.findMany({
      where: {
        ...(q.status === undefined ? { status: { in: [...OPEN_STATUSES] } } : { status: q.status }),
        ...(text === undefined || text === ''
          ? {}
          : { OR: [{ appNo: text.toUpperCase() }, { gstin: text.toUpperCase() }, { companyName: { contains: text, mode: 'insensitive' } }] }),
      },
      orderBy: { id: 'desc' },
      select: {
        id: true,
        appNo: true,
        status: true,
        companyName: true,
        gstin: true,
        categoryIds: true,
        mobileVerifiedAt: true,
        kycEnteredBy: true,
        kycEnteredAt: true,
        submittedAt: true,
        reviewStartedBy: true,
        returnedAt: true,
        decidedAt: true,
        previousId: true,
        vendorId: true,
        updatedAt: true,
      },
      ...cursorArgs(q),
    });
  }

  /** DRAFTs idle since `before` → ABANDONED (data kept; a resume link reopens them). */
  async abandonIdle(before: Date): Promise<number> {
    const r = await this.db.vndApplication.updateMany({
      where: { status: 'DRAFT', lastActivityAt: { lt: before } },
      data: { status: 'ABANDONED', version: { increment: 1 } },
    });
    return r.count;
  }

  // ── documents ──

  documents(applicationId: string, tx?: Tx): Promise<DocumentRow[]> {
    return (tx ?? this.db).vndApplicationDocument.findMany({
      where: { applicationId, status: { notIn: ['REPLACED', 'REMOVED'] } },
      orderBy: { createdAt: 'asc' },
    });
  }

  allDocuments(applicationId: string, tx?: Tx): Promise<DocumentRow[]> {
    return (tx ?? this.db).vndApplicationDocument.findMany({ where: { applicationId }, orderBy: { createdAt: 'asc' } });
  }

  document(applicationId: string, id: string, tx?: Tx): Promise<DocumentRow | null> {
    return (tx ?? this.db).vndApplicationDocument.findFirst({ where: { id, applicationId } });
  }

  addDocument(tx: Tx, data: Prisma.VndApplicationDocumentUncheckedCreateInput): Promise<DocumentRow> {
    return tx.vndApplicationDocument.create({ data });
  }

  /** Status change guarded by the current status (false = it moved meanwhile). */
  async setDocument(tx: Tx, id: string, from: readonly string[], data: Prisma.VndApplicationDocumentUncheckedUpdateInput): Promise<boolean> {
    const r = await tx.vndApplicationDocument.updateMany({ where: { id, status: { in: [...from] } }, data });
    return r.count === 1;
  }

  /** Erasure: every file row of the application → ERASED; returns the storage keys. */
  async eraseDocuments(tx: Tx, applicationId: string): Promise<string[]> {
    const rows = await tx.vndApplicationDocument.findMany({ where: { applicationId, status: { not: 'ERASED' } }, select: { fileKey: true } });
    await tx.vndApplicationDocument.updateMany({
      where: { applicationId },
      data: { status: 'ERASED', fileName: 'erased', number: null, problem: null, returnReason: null },
    });
    return rows.map((r) => r.fileKey);
  }

  // ── registry checks ──

  registryChecks(applicationId: string, tx?: Tx): Promise<RegistryRow[]> {
    return (tx ?? this.db).vndRegistryCheck.findMany({ where: { applicationId }, orderBy: { createdAt: 'asc' }, take: 100 });
  }

  /** P4 scorecard: signed-off checks of a vendor in [from, to) by result. */
  async registryResultCounts(vendorId: string, from: Date, to: Date): Promise<Record<string, number>> {
    const rows = await this.db.vndRegistryCheck.groupBy({ by: ['result'], where: { vendorId, signedOffAt: { not: null }, checkedAt: { gte: from, lt: to } }, _count: { _all: true } });
    return Object.fromEntries(rows.map((r) => [r.result, r._count._all]));
  }

  /** #111 checks of a live vendor, newest first (100). */
  vendorRegistryChecks(vendorId: string): Promise<RegistryRow[]> {
    return this.db.vndRegistryCheck.findMany({ where: { vendorId }, orderBy: { checkedAt: 'desc' }, take: 100 });
  }

  registryCheck(id: string, tx?: Tx): Promise<RegistryRow | null> {
    return (tx ?? this.db).vndRegistryCheck.findUnique({ where: { id } });
  }

  addRegistryCheck(tx: Tx, data: Prisma.VndRegistryCheckUncheckedCreateInput): Promise<RegistryRow> {
    return tx.vndRegistryCheck.create({ data });
  }

  async signOffRegistryCheck(tx: Tx, id: string, userId: string): Promise<boolean> {
    const r = await tx.vndRegistryCheck.updateMany({ where: { id, signedOffBy: null }, data: { signedOffBy: userId, signedOffAt: new Date() } });
    return r.count === 1;
  }

  // ── acknowledgements (#35) ──

  async acknowledge(data: { vendorId: string; userId: string; documentKey: string; documentVersion: string; ip: string | null }) {
    return this.db.vndAcknowledgement.upsert({
      where: { vendorId_userId_documentKey_documentVersion: { vendorId: data.vendorId, userId: data.userId, documentKey: data.documentKey, documentVersion: data.documentVersion } },
      create: data,
      update: {},
    });
  }

  acknowledgements(vendorId: string, userId: string) {
    return this.db.vndAcknowledgement.findMany({ where: { vendorId, userId }, orderBy: { acknowledgedAt: 'desc' }, take: 20 });
  }
}
