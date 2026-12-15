import { type Tx, withPrismaErrors } from '@farmx/database';
import { Prisma } from '@farmx/database/client';

import { type InboxFilter, type InboxRow, inboxSql } from '../approvals/index.js';
import type { Cradle } from '@fastify/awilix';

import type { WarehouseScope } from '../../middleware/access.js';

const CLAIM = {
  id: true,
  claimNo: true,
  transferId: true,
  status: true,
  liableParty: true,
  reason: true,
  evidenceKeys: true,
  auto: true,
  createdBy: true,
  submittedBy: true,
  submittedAt: true,
  decidedBy: true,
  decidedAt: true,
  decisionNote: true,
  version: true,
  createdAt: true,
  lines: { orderBy: [{ lineNo: 'asc' }, { type: 'asc' }] },
} as const satisfies Prisma.WmsTransferClaimSelect;
export type ClaimRow = Prisma.WmsTransferClaimGetPayload<{ select: typeof CLAIM }>;

const LANE = {
  id: true,
  sourceWarehouseId: true,
  destWarehouseId: true,
  variantId: true,
  sourceMinQty: true,
  destReorderPoint: true,
  destTargetQty: true,
  ruleType: true,
  coverDays: true,
  active: true,
  version: true,
  updatedBy: true,
  updatedAt: true,
} as const satisfies Prisma.WmsTransferLaneSelect;
export type LaneRow = Prisma.WmsTransferLaneGetPayload<{ select: typeof LANE }>;

export type DocRow = Prisma.WmsTransferDocGetPayload<object>;
export type SuggestionRow = Prisma.WmsReplenishmentSuggestionGetPayload<object>;

const inScope = (scope: WarehouseScope, alias: string) =>
  scope === 'ALL'
    ? Prisma.empty
    : Prisma.sql`AND (${Prisma.raw(alias)}."sourceWarehouseId" = ANY(${[...scope]}::uuid[]) OR ${Prisma.raw(alias)}."destWarehouseId" = ANY(${[...scope]}::uuid[]))`;

/** D-77 W12 / W21.08: transfer scans, documents, claims, lanes and engine suggestions. */
export class TransfersRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  // ── scans ──

  /** false = this unit was already scanned at this stage (unique key). */
  async insertScan(tx: Tx, row: Prisma.WmsTransferScanUncheckedCreateInput): Promise<boolean> {
    const r = await tx.wmsTransferScan.createMany({ data: [row], skipDuplicates: true });
    return r.count === 1;
  }

  /** Guarded counter: never above the line quantity. false = it would overflow. */
  async bumpScan(tx: Tx, transferId: string, lineNo: number, stage: 'OUT' | 'IN', n: number) {
    const col = Prisma.raw(stage === 'OUT' ? '"scannedOutQty"' : '"scannedInQty"');
    const hit = await tx.$executeRaw`
      UPDATE "warehouse_transfer_lines" SET ${col} = ${col} + ${n}
      WHERE "transferId" = ${transferId}::uuid AND "lineNo" = ${lineNo} AND ${col} + ${n} <= "qty"`;
    return hit === 1;
  }

  scans(transferId: string, stage?: 'OUT' | 'IN') {
    return withPrismaErrors(() =>
      this.db.wmsTransferScan.findMany({
        where: { transferId, ...(stage === undefined ? {} : { stage }) },
        orderBy: { scannedAt: 'desc' },
        take: 200,
      }),
    );
  }

  // ── documents ──

  createDoc(tx: Tx, data: Prisma.WmsTransferDocUncheckedCreateInput) {
    return tx.wmsTransferDoc.create({ data });
  }

  /** Pass `tx` inside a transaction: a pool read while holding a row lock can starve the pool. */
  docs(transferId: string, tx?: Tx): Promise<DocRow[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsTransferDoc.findMany({ where: { transferId }, orderBy: { issuedAt: 'desc' } }),
    );
  }

  doc(id: string, tx?: Tx): Promise<DocRow | null> {
    return withPrismaErrors(() => (tx ?? this.db).wmsTransferDoc.findUnique({ where: { id } }));
  }

  async cancelDoc(tx: Tx, id: string, by: string, reason: string): Promise<boolean> {
    const r = await tx.wmsTransferDoc.updateMany({
      where: { id, status: 'ISSUED' },
      data: { status: 'CANCELLED', cancelledBy: by, cancelledAt: new Date(), cancelReason: reason },
    });
    return r.count === 1;
  }

  /** The e-way number is entered once (trigger also refuses a change). */
  async setEway(tx: Tx, id: string, ewayNo: string): Promise<boolean> {
    const r = await tx.wmsTransferDoc.updateMany({
      where: { id, status: 'ISSUED', ewayNo: null },
      data: { ewayNo },
    });
    return r.count === 1;
  }

  /** D-77 W20.01 queue: issued documents still waiting for their required e-way bill number. */
  /** D-78 N21: delivery challans / stock-transfer invoices, newest first. */
  docRegister(scope: WarehouseScope, f: { warehouseId?: string; status?: string; q?: string; from?: Date; to?: Date }, limit: number, after: { at: Date; id: string } | null) {
    return withPrismaErrors(() =>
      this.db.$queryRaw<{ id: string; refNo: string; transferId: string; warehouseId: string; status: string; valuePaise: bigint; at: Date }[]>`
        SELECT d."id", d."docNo" AS "refNo", d."transferId", t."sourceWarehouseId" AS "warehouseId",
               CASE WHEN d."status" = 'ISSUED' THEN 'ACTIVE' ELSE d."status" END AS status,
               d."valuePaise" + d."taxPaise" AS "valuePaise", d."issuedAt" AS "at"
        FROM "warehouse_transfer_docs" d JOIN "warehouse_transfers" t ON t."id" = d."transferId"
        WHERE true
          ${f.warehouseId === undefined ? Prisma.empty : Prisma.sql`AND t."sourceWarehouseId" = ${f.warehouseId}::uuid`}
          ${inScope(scope, 't')}
          ${f.status === undefined ? Prisma.empty : f.status === 'CANCELLED' ? Prisma.sql`AND d."status" = 'CANCELLED'` : Prisma.sql`AND d."status" = 'ISSUED'`}
          ${f.q === undefined ? Prisma.empty : Prisma.sql`AND d."docNo" ILIKE ${'%' + f.q + '%'}`}
          ${f.from === undefined ? Prisma.empty : Prisma.sql`AND d."issuedAt" >= ${f.from}`}
          ${f.to === undefined ? Prisma.empty : Prisma.sql`AND d."issuedAt" < ${f.to}`}
          ${after === null ? Prisma.empty : Prisma.sql`AND (d."issuedAt", d."id") < ((${after.at.toISOString()}::timestamptz AT TIME ZONE 'UTC'), ${after.id}::uuid)`}
        ORDER BY d."issuedAt" DESC, d."id" DESC
        LIMIT ${limit + 1}`,
    );
  }

  docsAwaitingEway(scope: WarehouseScope, warehouseId: string | undefined, q: string | undefined, limit: number, after: { at: Date; id: string } | null) {
    return withPrismaErrors(() =>
      this.db.$queryRaw<{ id: string; docNo: string; transferId: string; warehouseId: string; valuePaise: bigint; at: Date }[]>`
        SELECT d."id", d."docNo", d."transferId", t."sourceWarehouseId" AS "warehouseId",
               d."valuePaise" + d."taxPaise" AS "valuePaise", d."issuedAt" AS "at"
        FROM "warehouse_transfer_docs" d JOIN "warehouse_transfers" t ON t."id" = d."transferId"
        WHERE d."status" = 'ISSUED' AND d."ewayRequired" AND d."ewayNo" IS NULL
          ${warehouseId === undefined ? Prisma.empty : Prisma.sql`AND t."sourceWarehouseId" = ${warehouseId}::uuid`}
          ${inScope(scope, 't')}
          ${q === undefined ? Prisma.empty : Prisma.sql`AND d."docNo" ILIKE ${'%' + q + '%'}`}
          ${after === null ? Prisma.empty : Prisma.sql`AND (d."issuedAt", d."id") < ((${after.at.toISOString()}::timestamptz AT TIME ZONE 'UTC'), ${after.id}::uuid)`}
        ORDER BY d."issuedAt" DESC, d."id" DESC
        LIMIT ${limit + 1}`,
    );
  }

  /** D-77 W20.01 review marks: the warehouse a transfer document leaves from. */
  async docWarehouse(id: string): Promise<string | null> {
    const [r] = await this.db.$queryRaw<{ w: string }[]>`
      SELECT t."sourceWarehouseId" AS w FROM "warehouse_transfer_docs" d
      JOIN "warehouse_transfers" t ON t."id" = d."transferId" WHERE d."id" = ${id}::uuid`;
    return r?.w ?? null;
  }

  // ── claims ──

  createClaim(
    tx: Tx,
    data: Omit<Prisma.WmsTransferClaimUncheckedCreateInput, 'lines'>,
    lines: { lineNo: number; type: string; qty: number }[],
  ) {
    return tx.wmsTransferClaim.create({
      data: { ...data, lines: { createMany: { data: lines } } },
      select: CLAIM,
    });
  }

  /** Guarded: only units neither received nor already claimed. false = not that many open. */
  async claimLine(tx: Tx, transferId: string, lineNo: number, n: number): Promise<boolean> {
    const hit = await tx.$executeRaw`
      UPDATE "warehouse_transfer_lines" SET "claimedQty" = "claimedQty" + ${n}
      WHERE "transferId" = ${transferId}::uuid AND "lineNo" = ${lineNo}
        AND "qty" - "receivedQty" - "claimedQty" >= ${n}`;
    return hit === 1;
  }

  async unclaimLine(tx: Tx, transferId: string, lineNo: number, n: number) {
    await tx.$executeRaw`
      UPDATE "warehouse_transfer_lines" SET "claimedQty" = GREATEST("claimedQty" - ${n}, 0)
      WHERE "transferId" = ${transferId}::uuid AND "lineNo" = ${lineNo}`;
  }

  claim(id: string, tx?: Tx): Promise<ClaimRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsTransferClaim.findUnique({ where: { id }, select: CLAIM }),
    );
  }

  async lockClaim(tx: Tx, id: string): Promise<ClaimRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "warehouse_transfer_claims" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.claim(id, tx);
  }

  updateClaim(tx: Tx, id: string, data: Prisma.WmsTransferClaimUncheckedUpdateInput) {
    return tx.wmsTransferClaim.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
      select: CLAIM,
    });
  }

  claimsOf(transferId: string, tx?: Tx): Promise<ClaimRow[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsTransferClaim.findMany({
        where: { transferId },
        select: CLAIM,
        orderBy: { createdAt: 'asc' },
      }),
    );
  }

  /** Keyset by id (uuid v7 = creation order), newest first; scope through the transfer. */
  async claimIds(
    scope: WarehouseScope,
    q: { status?: string; transferId?: string; warehouseId?: string; cursor?: string; limit: number },
  ): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT c."id" FROM "warehouse_transfer_claims" c
      JOIN "warehouse_transfers" t ON t."id" = c."transferId"
      WHERE true ${inScope(scope, 't')}
        ${q.status === undefined ? Prisma.empty : Prisma.sql`AND c."status"::text = ${q.status}`}
        ${q.transferId === undefined ? Prisma.empty : Prisma.sql`AND c."transferId" = ${q.transferId}::uuid`}
        ${q.warehouseId === undefined ? Prisma.empty : Prisma.sql`AND (t."sourceWarehouseId" = ${q.warehouseId}::uuid OR t."destWarehouseId" = ${q.warehouseId}::uuid)`}
        ${q.cursor === undefined ? Prisma.empty : Prisma.sql`AND c."id" < ${q.cursor}::uuid`}
      ORDER BY c."id" DESC LIMIT ${q.limit + 1}`;
    return rows.map((r) => r.id);
  }

  claimsByIds(ids: readonly string[]): Promise<ClaimRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsTransferClaim.findMany({
        where: { id: { in: [...ids] } },
        select: CLAIM,
        orderBy: { id: 'desc' },
      }),
    );
  }

  // ── dashboard ──

  async kpis(scope: WarehouseScope, warehouseId: string | undefined, dayStart: Date) {
    const wh =
      warehouseId === undefined
        ? Prisma.empty
        : Prisma.sql`AND (t."sourceWarehouseId" = ${warehouseId}::uuid OR t."destWarehouseId" = ${warehouseId}::uuid)`;
    const [row] = await this.db.$queryRaw<
      {
        picking: number;
        ready: number;
        inTransit: number;
        receivedToday: number;
        toComplete: number;
        openClaims: number;
        valueInTransitPaise: bigint | null;
      }[]
    >`
      SELECT
        count(*) FILTER (WHERE t."status" = 'PICKING')::int AS "picking",
        count(*) FILTER (WHERE t."status" = 'READY')::int AS "ready",
        count(*) FILTER (WHERE t."status" IN ('IN_TRANSIT', 'PARTIALLY_RECEIVED'))::int AS "inTransit",
        count(*) FILTER (WHERE t."receivedAt" >= ${dayStart})::int AS "receivedToday",
        count(*) FILTER (WHERE t."status" = 'RECEIVED')::int AS "toComplete",
        (SELECT count(*)::int FROM "warehouse_transfer_claims" c JOIN "warehouse_transfers" t2 ON t2."id" = c."transferId"
          WHERE c."status" IN ('DRAFT', 'SUBMITTED') ${inScope(scope, 't2')}
          ${warehouseId === undefined ? Prisma.empty : Prisma.sql`AND (t2."sourceWarehouseId" = ${warehouseId}::uuid OR t2."destWarehouseId" = ${warehouseId}::uuid)`}) AS "openClaims",
        (SELECT sum(d."valuePaise") FROM "warehouse_transfer_docs" d JOIN "warehouse_transfers" t3 ON t3."id" = d."transferId"
          WHERE d."status" = 'ISSUED' AND t3."status" IN ('IN_TRANSIT', 'PARTIALLY_RECEIVED') ${inScope(scope, 't3')}
          ${warehouseId === undefined ? Prisma.empty : Prisma.sql`AND (t3."sourceWarehouseId" = ${warehouseId}::uuid OR t3."destWarehouseId" = ${warehouseId}::uuid)`}) AS "valueInTransitPaise"
      FROM "warehouse_transfers" t
      WHERE t."status" NOT IN ('COMPLETED', 'CANCELLED') OR t."receivedAt" >= ${dayStart}
        ${inScope(scope, 't')} ${wh}`;
    return row;
  }

  /** Requests waiting for approval (TRANSFER), for the dashboard tile. */
  async pendingApproval(scope: WarehouseScope, warehouseId: string | undefined): Promise<number> {
    const [r] = await this.db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM "warehouse_restock_requests" t
      WHERE t."type" = 'TRANSFER' AND t."status" = 'PENDING_APPROVAL' ${inScope(scope, 't')}
        ${warehouseId === undefined ? Prisma.empty : Prisma.sql`AND (t."sourceWarehouseId" = ${warehouseId}::uuid OR t."destWarehouseId" = ${warehouseId}::uuid)`}`;
    return r?.n ?? 0;
  }

  /** Units of QC_HOLD stock of these batches at a warehouse (completion check). */
  async qcHeld(warehouseId: string, batchIds: readonly string[], tx: Tx): Promise<number> {
    const [r] = await tx.$queryRaw<{ n: number }[]>`
      SELECT COALESCE(sum("qcHold"), 0)::int AS n FROM "warehouse_stock_positions"
      WHERE "warehouseId" = ${warehouseId}::uuid AND "batchId" = ANY(${[...batchIds]}::uuid[])`;
    return r?.n ?? 0;
  }

  // ── lanes ──

  lanes(
    scope: WarehouseScope,
    q: {
    sourceWarehouseId?: string;
    destWarehouseId?: string;
    variantId?: string;
    active?: boolean;
    cursor?: string;
    limit: number;
  }): Promise<LaneRow[]> {
    return withPrismaErrors(() =>
      this.db.wmsTransferLane.findMany({
        where: {
          ...(scope === 'ALL'
            ? {}
            : { OR: [{ sourceWarehouseId: { in: [...scope] } }, { destWarehouseId: { in: [...scope] } }] }),
          ...(q.sourceWarehouseId === undefined ? {} : { sourceWarehouseId: q.sourceWarehouseId }),
          ...(q.destWarehouseId === undefined ? {} : { destWarehouseId: q.destWarehouseId }),
          ...(q.variantId === undefined ? {} : { variantId: q.variantId }),
          ...(q.active === undefined ? {} : { active: q.active }),
          ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
        },
        select: LANE,
        orderBy: { id: 'desc' },
        take: q.limit + 1,
      }),
    );
  }

  activeLanes(cursor: string | null, limit: number): Promise<LaneRow[]> {
    return this.db.wmsTransferLane.findMany({
      where: { active: true, ...(cursor === null ? {} : { id: { gt: cursor } }) },
      select: LANE,
      orderBy: { id: 'asc' },
      take: limit,
    });
  }

  lane(id: string, tx?: Tx): Promise<LaneRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsTransferLane.findUnique({ where: { id }, select: LANE }),
    );
  }

  createLane(tx: Tx, data: Prisma.WmsTransferLaneUncheckedCreateInput) {
    return withPrismaErrors(() => tx.wmsTransferLane.create({ data, select: LANE }));
  }

  /** Version-guarded; 0 = stale or gone. */
  async updateLane(
    tx: Tx,
    id: string,
    version: number,
    data: Prisma.WmsTransferLaneUncheckedUpdateManyInput,
  ): Promise<number> {
    const r = await tx.wmsTransferLane.updateMany({
      where: { id, version },
      data: { ...data, version: { increment: 1 } },
    });
    return r.count;
  }

  async deleteLane(tx: Tx, id: string, version: number): Promise<number> {
    const r = await tx.wmsTransferLane.deleteMany({ where: { id, version } });
    return r.count;
  }

  // ── engine ──

  /** 30-day issued units per (warehouse, variant) — DEMAND lanes. */
  async issued30(pairs: readonly { warehouseId: string; variantId: string }[], since: Date) {
    if (pairs.length === 0) return new Map<string, number>();
    const rows = await this.db.$queryRaw<{ k: string; n: number }[]>`
      SELECT m."warehouseId"::text || ':' || m."variantId"::text AS k, sum(m."qty")::int AS n
      FROM "warehouse_stock_movements" m
      WHERE m."type" = 'ISSUE' AND m."createdAt" >= ${since}
        AND (m."warehouseId", m."variantId") IN (
          SELECT * FROM unnest(${pairs.map((p) => p.warehouseId)}::uuid[], ${pairs.map((p) => p.variantId)}::uuid[]))
      GROUP BY 1`;
    return new Map(rows.map((r) => [r.k, r.n]));
  }

  /** In-flight units towards a destination (open transfer requests + transfers on the way). */
  async inbound(pairs: readonly { warehouseId: string; variantId: string }[]) {
    if (pairs.length === 0) return new Map<string, number>();
    const rows = await this.db.$queryRaw<{ k: string; n: number }[]>`
      SELECT k, sum(n)::int AS n FROM (
        SELECT r."destWarehouseId"::text || ':' || l."variantId"::text AS k,
               GREATEST(COALESCE(l."approvedQty", l."requestedQty") - l."dispatchedQty", 0) AS n
        FROM "warehouse_restock_lines" l JOIN "warehouse_restock_requests" r ON r."id" = l."requestId"
        WHERE r."type" = 'TRANSFER' AND r."status" IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED')
          AND (r."destWarehouseId", l."variantId") IN (
            SELECT * FROM unnest(${pairs.map((p) => p.warehouseId)}::uuid[], ${pairs.map((p) => p.variantId)}::uuid[]))
        UNION ALL
        SELECT t."destWarehouseId"::text || ':' || l."variantId"::text, l."qty" - l."receivedQty" - l."claimedQty"
        FROM "warehouse_transfer_lines" l JOIN "warehouse_transfers" t ON t."id" = l."transferId"
        WHERE t."status" IN ('PICKING', 'READY', 'IN_TRANSIT', 'PARTIALLY_RECEIVED')
          AND (t."destWarehouseId", l."variantId") IN (
            SELECT * FROM unnest(${pairs.map((p) => p.warehouseId)}::uuid[], ${pairs.map((p) => p.variantId)}::uuid[]))
      ) x GROUP BY k`;
    return new Map(rows.map((r) => [r.k, r.n]));
  }

  /** AVAILABLE units per (warehouse, variant) from the summary. */
  async available(pairs: readonly { warehouseId: string; variantId: string }[]) {
    if (pairs.length === 0) return new Map<string, number>();
    const rows = await this.db.$queryRaw<{ k: string; n: number }[]>`
      SELECT s."warehouseId"::text || ':' || s."variantId"::text AS k, s."available"::int AS n
      FROM "warehouse_stock_summary" s
      WHERE (s."warehouseId", s."variantId") IN (
        SELECT * FROM unnest(${pairs.map((p) => p.warehouseId)}::uuid[], ${pairs.map((p) => p.variantId)}::uuid[]))`;
    return new Map(rows.map((r) => [r.k, r.n]));
  }

  /** One suggestion per lane and day: a re-run the same day keeps the first (and its decision). */
  async insertSuggestions(rows: Prisma.WmsReplenishmentSuggestionCreateManyInput[]) {
    if (rows.length === 0) return 0;
    const r = await this.db.wmsReplenishmentSuggestion.createMany({
      data: rows,
      skipDuplicates: true,
    });
    return r.count;
  }

  suggestions(
    scope: WarehouseScope,
    q: { status?: string; warehouseId?: string; runDate?: Date; cursor?: string; limit: number },
  ): Promise<SuggestionRow[]> {
    const own =
      scope === 'ALL'
        ? {}
        : {
            OR: [
              { destWarehouseId: { in: [...scope] } },
              { sourceWarehouseId: { in: [...scope] } },
            ],
          };
    return withPrismaErrors(() =>
      this.db.wmsReplenishmentSuggestion.findMany({
        where: {
          AND: [
            own,
            q.warehouseId === undefined
              ? {}
              : { OR: [{ destWarehouseId: q.warehouseId }, { sourceWarehouseId: q.warehouseId }] },
          ],
          ...(q.status === undefined ? {} : { status: q.status }),
          ...(q.runDate === undefined ? {} : { runDate: q.runDate }),
          ...(q.cursor === undefined ? {} : { id: { lt: q.cursor } }),
        },
        orderBy: { id: 'desc' },
        take: q.limit + 1,
      }),
    );
  }

  suggestion(id: string, tx?: Tx): Promise<SuggestionRow | null> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsReplenishmentSuggestion.findUnique({ where: { id } }),
    );
  }

  /** OPEN → status; false = already decided (race-safe). */
  async decideSuggestion(
    tx: Tx | null,
    id: string,
    data: Prisma.WmsReplenishmentSuggestionUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const r = await (tx ?? this.db).wmsReplenishmentSuggestion.updateMany({
      where: { id, status: 'OPEN' },
      data: { ...data, decidedAt: new Date() },
    });
    return r.count === 1;
  }

  /** D-78 C47: transfers created / completed and claims raised in [from, to). */
  async periodCounts(scope: WarehouseScope, warehouseId: string | undefined, from: Date, to: Date) {
    const wh = warehouseId === undefined ? Prisma.empty : Prisma.sql`AND (t."sourceWarehouseId" = ${warehouseId}::uuid OR t."destWarehouseId" = ${warehouseId}::uuid)`;
    const [r] = await this.db.$queryRaw<{ total: number; completed: number; exceptions: number }[]>`
      SELECT
        (SELECT count(*)::int FROM "warehouse_transfers" t WHERE t."createdAt" >= ${from} AND t."createdAt" < ${to} ${inScope(scope, 't')} ${wh}) AS total,
        (SELECT count(*)::int FROM "warehouse_transfers" t WHERE t."completedAt" >= ${from} AND t."completedAt" < ${to} ${inScope(scope, 't')} ${wh}) AS completed,
        (SELECT count(*)::int FROM "warehouse_transfer_claims" c JOIN "warehouse_transfers" t ON t."id" = c."transferId"
          WHERE c."createdAt" >= ${from} AND c."createdAt" < ${to} ${inScope(scope, 't')} ${wh}) AS exceptions`;
    return r ?? { total: 0, completed: 0, exceptions: 0 };
  }

  /** D-78 N17: units of non-cancelled transfers dispatched in [from, to), per month / type / product / other end. */
  async analytics(scope: WarehouseScope, warehouseId: string | undefined, from: Date, to: Date) {
    // "in" = received by the warehouse (or by any warehouse in scope); "out" = sent by it.
    const mine = (col: string) =>
      warehouseId !== undefined
        ? Prisma.sql`${Prisma.raw(col)} = ${warehouseId}::uuid`
        : scope === 'ALL'
          ? Prisma.sql`true`
          : Prisma.sql`${Prisma.raw(col)} = ANY(${[...scope]}::uuid[])`;
    const base = Prisma.sql`FROM "warehouse_transfers" t JOIN "warehouse_transfer_lines" l ON l."transferId" = t."id"
      WHERE t."status" <> 'CANCELLED' AND t."dispatchedAt" >= ${from} AND t."dispatchedAt" < ${to}
        AND (${mine('t."destWarehouseId"')} OR ${mine('t."sourceWarehouseId"')})`;
    const inU = Prisma.sql`sum(l."qty") FILTER (WHERE ${mine('t."destWarehouseId"')})`;
    const outU = Prisma.sql`sum(l."qty") FILTER (WHERE ${mine('t."sourceWarehouseId"')})`;
    const [trend, byType, top, ends] = await Promise.all([
      this.db.$queryRaw<{ month: string; inUnits: number; outUnits: number }[]>`
        SELECT to_char(t."dispatchedAt" AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS month,
          COALESCE(${inU}, 0)::int AS "inUnits", COALESCE(${outU}, 0)::int AS "outUnits"
        ${base} GROUP BY 1 ORDER BY 1`,
      this.db.$queryRaw<{ type: string; count: number }[]>`
        SELECT CASE WHEN t."restockRequestId" IS NOT NULL THEN 'REFILL' ELSE t."origin" END AS type, count(DISTINCT t."id")::int AS count
        ${base} GROUP BY 1 ORDER BY 2 DESC`,
      this.db.$queryRaw<{ variantId: string; units: number }[]>`
        SELECT l."variantId"::text AS "variantId", sum(l."qty")::int AS units ${base} GROUP BY 1 ORDER BY 2 DESC LIMIT 5`,
      this.db.$queryRaw<{ warehouseId: string; inUnits: number; outUnits: number }[]>`
        SELECT CASE WHEN ${mine('t."destWarehouseId"')} THEN t."sourceWarehouseId" ELSE t."destWarehouseId" END::text AS "warehouseId",
          COALESCE(${inU}, 0)::int AS "inUnits", COALESCE(${outU}, 0)::int AS "outUnits"
        ${base} GROUP BY 1 ORDER BY 2 + 3 DESC LIMIT 10`,
    ]);
    return { trend, byType, top, ends };
  }

  /** D-78 N03: the caller's requests in the approvals inbox. */
  inboxRows(f: InboxFilter, take: number): Promise<InboxRow[]> {
    return this.db.$queryRaw<InboxRow[]>(inboxSql(Prisma.sql`SELECT 'TRANSFER_CLAIM'::text AS subject, c."id", c."claimNo" AS "refNo",
        ('Transfer claim · ' || t."trNo") AS title, c."submittedBy" AS "requestedBy", c."submittedAt" AS "requestedAt",
        (CASE c."status"::text WHEN 'APPROVED' THEN 'APPROVED' WHEN 'REJECTED' THEN 'REJECTED' WHEN 'CANCELLED' THEN 'CANCELLED' ELSE 'PENDING' END) AS status,
        c."decidedAt", t."destWarehouseId" AS "warehouseId", ('stock/transfers/' || t."id") AS "deepLink"
      FROM "warehouse_transfer_claims" c JOIN "warehouse_transfers" t ON t."id" = c."transferId"
      WHERE c."submittedBy" IS NOT NULL`, f, take));
  }
}
