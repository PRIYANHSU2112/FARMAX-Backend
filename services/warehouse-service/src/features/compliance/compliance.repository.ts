import type { SlaRow } from '@farmx/common/metrics';
import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';

const CASE = {
  checks: { orderBy: { type: 'asc' } },
} as const satisfies Prisma.WmsComplianceCaseInclude;
export type CaseRow = Prisma.WmsComplianceCaseGetPayload<{ include: typeof CASE }>;
export type CheckRow = Prisma.WmsComplianceCheckGetPayload<object>;
export type RuleRow = Prisma.WmsComplianceRuleVersionGetPayload<object>;
export type LicenceRow = Prisma.WmsBuyerLicenceGetPayload<object>;
export type EwayRow = Prisma.WmsEwayBillGetPayload<object>;
export type JsonInput = Prisma.InputJsonValue;

const scoped = (scope: WarehouseScope, warehouseId?: string) =>
  warehouseId !== undefined
    ? { warehouseId }
    : scope === 'ALL'
      ? {}
      : { warehouseId: { in: [...scope] } };

/** Only place that touches the compliance tables (W3.16). */
export class ComplianceRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /** D-76 #74: compliance cases (open = PENDING or FLAGGED; due = the stored slaDueAt; NOT_REQUIRED never queued). */
  async slaRows(scope: 'ALL' | readonly string[], gte: Date, lt: Date): Promise<SlaRow[]> {
    const rows = await withPrismaErrors(() =>
      this.db.wmsComplianceCase.findMany({
        where: {
          ...(scope === 'ALL' ? {} : { warehouseId: { in: [...scope] } }),
          OR: [
            { status: { in: ['PENDING', 'FLAGGED'] } },
            { createdAt: { gte, lt }, status: { not: 'NOT_REQUIRED' } },
          ],
        },
        select: { createdAt: true, decidedAt: true, updatedAt: true, status: true, slaDueAt: true },
      }),
    );
    return rows.map((r) => ({
      enteredAt: r.createdAt,
      decidedAt:
        r.status === 'PENDING' || r.status === 'FLAGGED' ? null : (r.decidedAt ?? r.updatedAt),
      dueAt: r.slaDueAt,
    }));
  }

  // ── D-77 W20.06 rule versions ──

  /** Versions in force at `at`: per key the APPROVED one with the latest effectiveFrom ≤ at. */
  async rulesInForce(at: Date, tx?: Tx): Promise<RuleRow[]> {
    const rows = await withPrismaErrors(() =>
      (tx ?? this.db).wmsComplianceRuleVersion.findMany({
        where: { status: 'APPROVED', effectiveFrom: { lte: at } },
        orderBy: [{ ruleKey: 'asc' }, { effectiveFrom: 'desc' }, { versionNo: 'desc' }],
      }),
    );
    return rows.filter((r, i) => i === 0 || rows[i - 1]?.ruleKey !== r.ruleKey);
  }

  ruleVersions(f: { ruleKey?: string; status?: string }, limit: number, after: { at: Date; id: string } | null) {
    return withPrismaErrors(() =>
      this.db.wmsComplianceRuleVersion.findMany({
        where: {
          ...(f.ruleKey === undefined ? {} : { ruleKey: f.ruleKey }),
          ...(f.status === undefined ? {} : { status: { in: f.status.split(',') } }),
          ...(after === null
            ? {}
            : { OR: [{ createdAt: { lt: after.at } }, { createdAt: after.at, id: { lt: after.id } }] }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
    );
  }

  ruleVersion(id: string) {
    return withPrismaErrors(() => this.db.wmsComplianceRuleVersion.findUnique({ where: { id } }));
  }

  async lockRuleVersion(tx: Tx, id: string): Promise<RuleRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_compliance_rule_versions" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsComplianceRuleVersion.findUnique({ where: { id } });
  }

  async lastVersionNo(tx: Tx, ruleKey: string): Promise<number> {
    const r = await tx.wmsComplianceRuleVersion.aggregate({ where: { ruleKey }, _max: { versionNo: true } });
    return r._max.versionNo ?? 0;
  }

  createRuleVersion(tx: Tx, data: Prisma.WmsComplianceRuleVersionUncheckedCreateInput) {
    return tx.wmsComplianceRuleVersion.create({ data });
  }

  updateRuleVersion(tx: Tx, id: string, data: Prisma.WmsComplianceRuleVersionUncheckedUpdateInput) {
    return tx.wmsComplianceRuleVersion.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  // ── D-77 W20.07 buyer licences ──

  /** Licences of the buyer valid on `day` (YYYY-MM-DD start, UTC date column). */
  validLicences(tx: Tx, customerUserId: string, day: Date): Promise<LicenceRow[]> {
    return tx.wmsBuyerLicence.findMany({
      where: { customerUserId, validUntil: { gte: day } },
      orderBy: { validUntil: 'desc' },
    });
  }

  upsertLicence(
    tx: Tx,
    key: { customerUserId: string; type: LicenceRow['type']; licenceNo: string },
    data: Omit<Prisma.WmsBuyerLicenceUncheckedCreateInput, 'customerUserId' | 'type' | 'licenceNo'>,
  ) {
    return tx.wmsBuyerLicence.upsert({
      where: { customerUserId_type_licenceNo: key },
      create: { ...key, ...data },
      update: data,
    });
  }

  licences(f: { customerUserId?: string; q?: string }, limit: number, after: { at: Date; id: string } | null) {
    return withPrismaErrors(() =>
      this.db.wmsBuyerLicence.findMany({
        where: {
          ...(f.customerUserId === undefined ? {} : { customerUserId: f.customerUserId }),
          ...(f.q === undefined ? {} : { licenceNo: { contains: f.q, mode: 'insensitive' } }),
          ...(after === null
            ? {}
            : { OR: [{ verifiedAt: { lt: after.at } }, { verifiedAt: after.at, id: { lt: after.id } }] }),
        },
        orderBy: [{ verifiedAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
    );
  }

  // ── D-77 W20.01 review marks ──

  addReview(tx: Tx, data: Prisma.WmsComplianceReviewUncheckedCreateInput) {
    return tx.wmsComplianceReview.create({ data });
  }

  /** Latest review per target (≤ 100 targets). */
  async lastReviews(targetIds: readonly string[]) {
    if (targetIds.length === 0) return new Map<string, { reviewedAt: Date; reviewedBy: string }>();
    const rows = await withPrismaErrors(() =>
      this.db.wmsComplianceReview.findMany({
        where: { targetId: { in: [...targetIds] } },
        orderBy: { reviewedAt: 'desc' },
        select: { targetId: true, reviewedAt: true, reviewedBy: true },
      }),
    );
    const out = new Map<string, { reviewedAt: Date; reviewedBy: string }>();
    for (const r of rows) if (!out.has(r.targetId)) out.set(r.targetId, r);
    return out;
  }

  /** Open cases for the compliance queue (keyset on createdAt, id). */
  queueCases(scope: WarehouseScope, f: { warehouseId?: string; q?: string }, limit: number, after: { at: Date; id: string } | null) {
    return withPrismaErrors(() =>
      this.db.wmsComplianceCase.findMany({
        where: {
          ...scoped(scope, f.warehouseId),
          status: { in: ['PENDING', 'FLAGGED', 'ON_HOLD'] },
          ...(f.q === undefined ? {} : { caseNo: { contains: f.q, mode: 'insensitive' } }),
          ...(after === null
            ? {}
            : { OR: [{ createdAt: { lt: after.at } }, { createdAt: after.at, id: { lt: after.id } }] }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: { id: true, caseNo: true, orderId: true, warehouseId: true, status: true, slaDueAt: true, createdAt: true },
      }),
    );
  }

  // ── D-77 W20.03 e-way bill register ──

  /** Cancels the subject's ACTIVE bill (if any); returns it. */
  async cancelEwayOfSubject(tx: Tx, subjectType: string, subjectId: string, by: string | null, reason: string) {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      UPDATE "warehouse_eway_bills"
      SET "status" = 'CANCELLED', "cancelledBy" = ${by}::uuid, "cancelledAt" = now() AT TIME ZONE 'UTC',
          "cancelReason" = ${reason}, "version" = "version" + 1
      WHERE "subjectType" = ${subjectType} AND "subjectId" = ${subjectId}::uuid AND "status" = 'ACTIVE'
      RETURNING "id"`;
    return row?.id ?? null;
  }

  createEway(tx: Tx, data: Prisma.WmsEwayBillUncheckedCreateInput) {
    return tx.wmsEwayBill.create({ data });
  }

  addEwayEvent(tx: Tx, data: Prisma.WmsEwayEventUncheckedCreateInput) {
    return tx.wmsEwayEvent.create({ data, select: { id: true } });
  }

  eway(id: string) {
    return withPrismaErrors(() => this.db.wmsEwayBill.findUnique({ where: { id } }));
  }

  async lockEway(tx: Tx, id: string): Promise<EwayRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_eway_bills" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.wmsEwayBill.findUnique({ where: { id } });
  }

  updateEway(tx: Tx, id: string, data: Prisma.WmsEwayBillUncheckedUpdateInput) {
    return tx.wmsEwayBill.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  ewayEvents(ewbId: string) {
    return withPrismaErrors(() =>
      this.db.wmsEwayEvent.findMany({ where: { ewbId }, orderBy: { at: 'asc' }, take: 100 }),
    );
  }

  /** status: ACTIVE (valid or no validity) · EXPIRING (≤ 24 h) · EXPIRED · CANCELLED. */
  ewayBills(
    scope: WarehouseScope,
    f: { warehouseId?: string; status?: string; subjectType?: string; q?: string; from?: Date; to?: Date },
    limit: number,
    after: { at: Date; id: string } | null,
  ) {
    const now = new Date();
    const soon = new Date(now.getTime() + 86_400_000);
    const status: Prisma.WmsEwayBillWhereInput =
      f.status === 'CANCELLED'
        ? { status: 'CANCELLED' }
        : f.status === 'EXPIRED'
          ? { status: 'ACTIVE', validUntil: { lt: now } }
          : f.status === 'EXPIRING'
            ? { status: 'ACTIVE', validUntil: { gte: now, lt: soon } }
            : f.status === 'ACTIVE'
              ? { status: 'ACTIVE', OR: [{ validUntil: null }, { validUntil: { gte: now } }] }
              : {};
    return withPrismaErrors(() =>
      this.db.wmsEwayBill.findMany({
        where: {
          ...(f.from === undefined && f.to === undefined
            ? {}
            : { createdAt: { ...(f.from === undefined ? {} : { gte: f.from }), ...(f.to === undefined ? {} : { lt: f.to }) } }),
          AND: [
            scoped(scope, f.warehouseId),
            status,
            f.subjectType === undefined ? {} : { subjectType: f.subjectType },
            f.q === undefined
              ? {}
              : { OR: [{ ewbNo: { startsWith: f.q } }, { subjectNo: { contains: f.q, mode: 'insensitive' } }] },
            after === null
              ? {}
              : { OR: [{ createdAt: { lt: after.at } }, { createdAt: after.at, id: { lt: after.id } }] },
          ],
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      }),
    );
  }

  /** KPI: active bills expiring within 24 h. */
  ewayExpiringCount(scope: WarehouseScope, warehouseId?: string) {
    const now = new Date();
    return withPrismaErrors(() =>
      this.db.wmsEwayBill.count({
        where: {
          ...scoped(scope, warehouseId),
          status: 'ACTIVE',
          validUntil: { gte: now, lt: new Date(now.getTime() + 86_400_000) },
        },
      }),
    );
  }

  byOrder(orderId: string, tx?: Tx): Promise<CaseRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsComplianceCase.findUnique({ where: { orderId }, include: CASE }),
    );
  }

  case(id: string, tx?: Tx): Promise<CaseRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsComplianceCase.findUnique({ where: { id }, include: CASE }),
    );
  }

  async lock(tx: Tx, id: string): Promise<CaseRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_compliance_cases" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.case(id, tx);
  }

  async create(
    tx: Tx,
    data: Prisma.WmsComplianceCaseUncheckedCreateInput,
    checks: Omit<Prisma.WmsComplianceCheckCreateManyInput, 'caseId'>[],
  ): Promise<CaseRow> {
    const c = await tx.wmsComplianceCase.create({ data, select: { id: true } });
    if (checks.length > 0)
      await tx.wmsComplianceCheck.createMany({ data: checks.map((x) => ({ ...x, caseId: c.id })) });
    const row = await this.case(c.id, tx);
    if (row === null) throw new Error('case vanished');
    return row;
  }

  async update(tx: Tx, id: string, data: Prisma.WmsComplianceCaseUncheckedUpdateInput) {
    await tx.wmsComplianceCase.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: { id: true },
    });
  }

  async updateCheck(tx: Tx, id: string, data: Prisma.WmsComplianceCheckUncheckedUpdateInput) {
    await tx.wmsComplianceCheck.update({ where: { id }, data, select: { id: true } });
  }

  cases(
    scope: WarehouseScope,
    f: { status?: string; q?: string; warehouseId?: string; orderIds?: string[] },
    page: { limit: number; offset: number | null; cursor?: string },
  ) {
    return withPrismaErrors(() =>
      this.db.wmsComplianceCase.findMany({
        where: {
          ...scoped(scope, f.warehouseId),
          ...(f.status === undefined ? {} : { status: f.status as CaseRow['status'] }),
          ...(f.q === undefined
            ? {}
            : {
                OR: [
                  { caseNo: { contains: f.q, mode: 'insensitive' } },
                  { orderId: { in: f.orderIds ?? [] } },
                ],
              }),
          ...(page.cursor === undefined ? {} : { id: { gt: page.cursor } }),
        },
        include: CASE,
        orderBy: [{ slaDueAt: 'asc' }, { id: 'asc' }],
        take: page.limit + 1,
        ...(page.offset === null ? {} : { skip: page.offset }),
      }),
    );
  }

  countCases(scope: WarehouseScope, f: { status?: string; warehouseId?: string }) {
    return withPrismaErrors(() =>
      this.db.wmsComplianceCase.count({
        where: {
          ...scoped(scope, f.warehouseId),
          ...(f.status === undefined ? {} : { status: f.status as CaseRow['status'] }),
        },
        take: 10_001,
      }),
    );
  }

  async statusCounts(scope: WarehouseScope, warehouseId?: string) {
    const rows = await withPrismaErrors(() =>
      this.db.wmsComplianceCase.groupBy({
        by: ['status'],
        where: scoped(scope, warehouseId),
        _count: { _all: true },
      }),
    );
    return Object.fromEntries(rows.map((r) => [r.status, r._count._all])) as Record<string, number>;
  }

  async avgDecisionMinutes(
    scope: WarehouseScope,
    since: Date,
    warehouseId?: string,
  ): Promise<number | null> {
    const [r] = await this.db.$queryRaw<{ m: number | null }[]>`
      SELECT avg(EXTRACT(EPOCH FROM ("decidedAt" - "createdAt")) / 60)::float8 AS m
      FROM "warehouse_compliance_cases"
      WHERE "decidedAt" IS NOT NULL AND "decidedAt" >= ${since}
        ${warehouseId !== undefined ? Prisma.sql`AND "warehouseId" = ${warehouseId}::uuid` : scope === 'ALL' ? Prisma.empty : Prisma.sql`AND "warehouseId" = ANY(${[...scope]}::uuid[])`}`;
    return r?.m === null || r === undefined ? null : Math.round(r.m);
  }

  dueForEscalation(now: Date, limit: number) {
    return this.db.wmsComplianceCase.findMany({
      where: { status: { in: ['PENDING', 'FLAGGED'] }, slaDueAt: { lte: now } },
      select: { id: true },
      orderBy: { slaDueAt: 'asc' },
      take: limit,
    });
  }

  evidence(caseId: string) {
    return withPrismaErrors(() =>
      this.db.wmsComplianceEvidence.findMany({
        where: { caseId },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
    );
  }

  async addEvidence(tx: Tx, data: Prisma.WmsComplianceEvidenceUncheckedCreateInput) {
    return tx.wmsComplianceEvidence.create({ data });
  }

  notes(caseId: string) {
    return withPrismaErrors(() =>
      this.db.wmsComplianceNote.findMany({
        where: { caseId },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
    );
  }

  async addNote(tx: Tx, data: Prisma.WmsComplianceNoteUncheckedCreateInput) {
    return tx.wmsComplianceNote.create({ data });
  }

  inspectors() {
    return withPrismaErrors(() =>
      this.db.wmsComplianceInspector.findMany({ orderBy: { displayName: 'asc' } }),
    );
  }

  inspector(userId: string) {
    return withPrismaErrors(() => this.db.wmsComplianceInspector.findUnique({ where: { userId } }));
  }

  upsertInspector(
    tx: Tx,
    userId: string,
    data: Omit<Prisma.WmsComplianceInspectorUncheckedCreateInput, 'userId'>,
  ) {
    return tx.wmsComplianceInspector.upsert({
      where: { userId },
      create: { userId, ...data },
      update: { ...data, version: { increment: 1 } },
    });
  }

  async addWaiver(tx: Tx, data: Prisma.WmsComplianceWaiverUncheckedCreateInput) {
    await tx.wmsComplianceWaiver.create({ data, select: { id: true } });
  }

  waivers(caseId: string) {
    return withPrismaErrors(() =>
      this.db.wmsComplianceWaiver.findMany({ where: { caseId }, orderBy: { createdAt: 'desc' } }),
    );
  }

  /** D-78 C48: buyer licences on file, and how many are still valid. */
  async licenceCoverage(today: Date) {
    const [total, valid] = await Promise.all([
      this.db.wmsBuyerLicence.count(),
      this.db.wmsBuyerLicence.count({ where: { validUntil: { gte: today } } }),
    ]);
    return { total, valid };
  }

  /** D-78 C48: Rx checks of cases created since `since`, and how many are documented (verified or waived). */
  async rxCoverage(scope: WarehouseScope, warehouseId: string | undefined, since: Date) {
    const base = { type: 'VET_RX' as const, case: { ...scoped(scope, warehouseId), createdAt: { gte: since } } };
    const [total, documented] = await Promise.all([
      this.db.wmsComplianceCheck.count({ where: base }),
      this.db.wmsComplianceCheck.count({ where: { ...base, status: { in: ['VERIFIED', 'WAIVED'] } } }),
    ]);
    return { total, documented };
  }

  /** D-78 N22: Rx checks (newest case first), page + total. */
  async rxRegister(
    scope: WarehouseScope,
    f: { warehouseId?: string; q?: string; validOn?: Date },
    limit: number,
    offset: number,
  ) {
    const where = {
      type: 'VET_RX' as const,
      case: scoped(scope, f.warehouseId),
      ...(f.validOn === undefined ? {} : { validUntil: { gte: f.validOn } }),
      ...(f.q === undefined
        ? {}
        : { OR: [{ documentNo: { contains: f.q, mode: 'insensitive' as const } }, { issuerName: { contains: f.q, mode: 'insensitive' as const } }] }),
    };
    const [rows, total] = await Promise.all([
      this.db.wmsComplianceCheck.findMany({
        where,
        include: { case: { select: { id: true, caseNo: true, orderId: true, warehouseId: true } } },
        orderBy: { id: 'desc' },
        skip: offset,
        take: limit + 1,
      }),
      this.db.wmsComplianceCheck.count({ where, take: 10_001 }),
    ]);
    return { rows, total };
  }

  /** D-78 N20: cases and e-way bills of the scope created in the range (audit targets). shortcut: 5,000 each. */
  async auditTargets(scope: WarehouseScope, warehouseId: string | undefined, from: Date, to: Date) {
    const range = { createdAt: { gte: from, lt: to } };
    const [cases, bills] = await Promise.all([
      this.db.wmsComplianceCase.findMany({ where: { ...scoped(scope, warehouseId), ...range }, select: { id: true }, take: 5000 }),
      this.db.wmsEwayBill.findMany({ where: { ...scoped(scope, warehouseId), ...range }, select: { id: true }, take: 5000 }),
    ]);
    return [...cases, ...bills].map((x) => x.id);
  }

  /** D-78 N20: case / e-way bill numbers of audit targets. */
  async refNos(ids: readonly string[]) {
    if (ids.length === 0) return new Map<string, string>();
    const [cases, bills] = await Promise.all([
      this.db.wmsComplianceCase.findMany({ where: { id: { in: [...ids] } }, select: { id: true, caseNo: true } }),
      this.db.wmsEwayBill.findMany({ where: { id: { in: [...ids] } }, select: { id: true, ewbNo: true } }),
    ]);
    return new Map([...cases.map((c) => [c.id, c.caseNo] as const), ...bills.map((b) => [b.id, b.ewbNo] as const)]);
  }
}
