import { type Tx, advisoryXactLock, cursorArgs } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { istDay } from '../../adapters/clock.js';

export type TermRow = Prisma.VndTermGetPayload<object>;
export type PayableRow = Prisma.VndPayableGetPayload<object>;
export type DeductionRow = Prisma.VndDeductionGetPayload<object>;
export type RunRow = Prisma.VndRunGetPayload<object>;
export type ReversalRow = Prisma.VndReversalGetPayload<object>;
export type StatementRow = Prisma.VndStatementGetPayload<object>;
export type PayeeRow = Prisma.VndPayeeGetPayload<object>;
/** Write shapes for the services (they never import the client). */
export type PayableUpdate = Prisma.VndPayableUncheckedUpdateInput;
export type JsonValue = Prisma.InputJsonValue;
export interface Page {
  cursor?: string;
  limit: number;
}

/** Tables a row lock may name (never user input). */
const TABLES = {
  term: 'vendor_terms',
  payable: 'vendor_payables',
  deduction: 'vendor_deductions',
  run: 'vendor_runs',
  reversal: 'vendor_reversals',
  payee: 'vendor_payees',
} as const;

const statusIn = (s: readonly string[] | undefined) => (s === undefined ? {} : { status: { in: [...s] } });

/** The only place that touches the vendor_* tables. Unique violations reach the services (they name them). Lists are keyset on the time-ordered UUID v7 id. */
export class SettlementRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  /** Row lock (FOR UPDATE) of one record in the caller's transaction. */
  async lock(tx: Tx, kind: keyof typeof TABLES, id: string): Promise<boolean> {
    const key = kind === 'payee' ? 'vendorId' : 'id';
    const rows = await tx.$queryRaw<unknown[]>(
      Prisma.sql`SELECT 1 FROM ${Prisma.raw(`"${TABLES[kind]}"`)} WHERE ${Prisma.raw(`"${key}"`)} = ${id}::uuid FOR UPDATE`,
    );
    return rows.length > 0;
  }

  /** `KIND-YYMM-NNNN` (IST month), taken last in the transaction (short row lock). */
  async nextNo(tx: Tx, kind: string): Promise<string> {
    const period = istDay().slice(2, 7).replace('-', '');
    const [r] = await tx.$queryRaw<{ n: number }[]>`
      INSERT INTO "vendor_sequences" ("kind", "period", "next") VALUES (${kind}, ${period}, 2)
      ON CONFLICT ("kind", "period") DO UPDATE SET "next" = "vendor_sequences"."next" + 1
      RETURNING ("next" - 1)::int AS "n"`;
    return `${kind}-${period}-${String(r?.n ?? 1).padStart(4, '0')}`;
  }

  // ── terms ──

  terms(f: { vendorId?: string; status?: string[] }, p: Page) {
    return this.db.vndTerm.findMany({
      where: { ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }), ...statusIn(f.status) },
      orderBy: { id: 'desc' },
      ...cursorArgs(p),
    });
  }

  term(id: string, tx?: Tx) {
    return (tx ?? this.db).vndTerm.findUnique({ where: { id } });
  }

  activeTerm(tx: Tx | undefined, vendorId: string, scopeKey: string) {
    return (tx ?? this.db).vndTerm.findFirst({ where: { vendorId, scopeKey, status: 'ACTIVE' } });
  }

  /** The term in force for a SKU: its own, else the vendor's ALL term. */
  async termFor(vendorId: string, variantId: string | null, tx?: Tx): Promise<TermRow | null> {
    const rows = await (tx ?? this.db).vndTerm.findMany({
      where: { vendorId, status: 'ACTIVE', scopeKey: { in: variantId === null ? ['ALL'] : [variantId, 'ALL'] } },
    });
    return rows.find((r) => r.scopeKey !== 'ALL') ?? rows[0] ?? null;
  }

  createTerm(tx: Tx, data: Prisma.VndTermUncheckedCreateInput) {
    return tx.vndTerm.create({ data });
  }

  updateTerm(tx: Tx, id: string, data: Prisma.VndTermUncheckedUpdateInput) {
    return tx.vndTerm.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  // ── payables ──

  /** Insert-once per title event; false when it already exists (redelivery). */
  async insertPayable(tx: Tx, data: Prisma.VndPayableUncheckedCreateInput): Promise<boolean> {
    return (await tx.vndPayable.createMany({ data: [data], skipDuplicates: true })).count === 1;
  }

  payables(f: { vendorId?: string; status?: string[]; kind?: string; runId?: string }, p: Page) {
    return this.db.vndPayable.findMany({
      where: {
        ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
        ...(f.kind === undefined ? {} : { kind: f.kind }),
        ...(f.runId === undefined ? {} : { runId: f.runId }),
        ...statusIn(f.status),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(p),
    });
  }

  payable(id: string, tx?: Tx) {
    return (tx ?? this.db).vndPayable.findUnique({ where: { id } });
  }

  payableByTitle(titleEventId: string, tx?: Tx) {
    return (tx ?? this.db).vndPayable.findUnique({ where: { titleEventId } });
  }

  updatePayable(tx: Tx, id: string, data: Prisma.VndPayableUncheckedUpdateInput) {
    return tx.vndPayable.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  /** Payables still waiting for a price (lost pricing job, missing term, warehouse down). */
  pricingDue(limit: number) {
    return this.db.vndPayable.findMany({
      where: { status: 'PENDING_PRICING', attempts: { lt: 50 }, updatedAt: { lt: new Date(Date.now() - 60_000) } },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true },
    });
  }

  // ── deductions ──

  async insertDeduction(tx: Tx, data: Prisma.VndDeductionUncheckedCreateInput): Promise<boolean> {
    return (await tx.vndDeduction.createMany({ data: [data], skipDuplicates: true })).count === 1;
  }

  deductions(f: { vendorId?: string; status?: string[]; kind?: string; runId?: string }, p: Page) {
    return this.db.vndDeduction.findMany({
      where: {
        ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
        ...(f.kind === undefined ? {} : { kind: f.kind }),
        ...(f.runId === undefined ? {} : { runId: f.runId }),
        ...statusIn(f.status),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(p),
    });
  }

  deduction(id: string, tx?: Tx) {
    return (tx ?? this.db).vndDeduction.findUnique({ where: { id } });
  }

  deductionBySource(kind: string, sourceRef: string, tx?: Tx) {
    return (tx ?? this.db).vndDeduction.findUnique({ where: { kind_sourceRef: { kind, sourceRef } } });
  }

  createDeduction(tx: Tx, data: Prisma.VndDeductionUncheckedCreateInput) {
    return tx.vndDeduction.create({ data });
  }

  updateDeduction(tx: Tx, id: string, data: Prisma.VndDeductionUncheckedUpdateInput) {
    return tx.vndDeduction.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  // ── runs ──

  runs(f: { vendorId?: string; status?: string[]; from?: Date; to?: Date }, p: Page) {
    return this.db.vndRun.findMany({
      where: {
        ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
        ...statusIn(f.status),
        ...(f.from === undefined && f.to === undefined ? {} : { runDate: { gte: f.from, lte: f.to } }),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(p),
    });
  }

  run(id: string, tx?: Tx) {
    return (tx ?? this.db).vndRun.findUnique({ where: { id } });
  }

  runOf(tx: Tx, vendorId: string, runDate: Date) {
    return tx.vndRun.findUnique({ where: { vendorId_runDate: { vendorId, runDate } } });
  }

  createRun(tx: Tx, data: Prisma.VndRunUncheckedCreateInput) {
    return tx.vndRun.create({ data });
  }

  updateRun(tx: Tx, id: string, data: Prisma.VndRunUncheckedUpdateInput) {
    return tx.vndRun.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  /** Vendors with money ready for a run: payables accrued by the cut-off or approved deductions. */
  async vendorsDue(cutoff: Date): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ vendorId: string }[]>`
      SELECT "vendorId" FROM "vendor_payables" WHERE "status" = 'ACCRUED' AND "accruedAt" <= ${cutoff}
      UNION SELECT "vendorId" FROM "vendor_deductions" WHERE "status" = 'APPROVED'`;
    return rows.map((r) => r.vendorId);
  }

  /** Locks what a run would take (payables accrued by the cut-off, approved deductions) and sums it. */
  async lockDue(tx: Tx, vendorId: string, cutoff: Date) {
    const payables = await tx.$queryRaw<{ id: string; amountPaise: bigint; gstPaise: bigint }[]>`
      SELECT "id", "amountPaise", "gstPaise" FROM "vendor_payables"
      WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'ACCRUED' AND "accruedAt" <= ${cutoff}
      ORDER BY "id" FOR UPDATE`;
    const deductions = await tx.$queryRaw<{ id: string; amountPaise: bigint }[]>`
      SELECT "id", "amountPaise" FROM "vendor_deductions"
      WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'APPROVED' ORDER BY "id" FOR UPDATE`;
    return { payables, deductions };
  }

  async claim(tx: Tx, runId: string, payableIds: string[], deductionIds: string[]): Promise<void> {
    const now = new Date();
    await tx.vndPayable.updateMany({ where: { id: { in: payableIds }, status: 'ACCRUED' }, data: { status: 'IN_RUN', runId, version: { increment: 1 } } });
    await tx.vndDeduction.updateMany({
      where: { id: { in: deductionIds }, status: 'APPROVED' },
      data: { status: 'APPLIED', runId, appliedAt: now, version: { increment: 1 } },
    });
  }

  /** A rejected run gives its payables and deductions back for the next run. */
  async unclaim(tx: Tx, runId: string): Promise<void> {
    await tx.vndPayable.updateMany({ where: { runId, status: 'IN_RUN' }, data: { status: 'ACCRUED', runId: null, version: { increment: 1 } } });
    await tx.vndDeduction.updateMany({ where: { runId, status: 'APPLIED' }, data: { status: 'APPROVED', runId: null, appliedAt: null, version: { increment: 1 } } });
  }

  async settle(tx: Tx, runId: string): Promise<void> {
    await tx.vndPayable.updateMany({ where: { runId, status: 'IN_RUN' }, data: { status: 'SETTLED', version: { increment: 1 } } });
  }

  insertPayment(tx: Tx, data: Prisma.VndPaymentUncheckedCreateInput) {
    return tx.vndPayment.create({ data });
  }

  paymentOf(runId: string) {
    return this.db.vndPayment.findUnique({ where: { runId } });
  }

  // ── reversals ──

  reversals(f: { status?: string[]; runId?: string }, p: Page) {
    return this.db.vndReversal.findMany({
      where: { ...statusIn(f.status), ...(f.runId === undefined ? {} : { runId: f.runId }) },
      orderBy: { id: 'desc' },
      ...cursorArgs(p),
    });
  }

  reversal(id: string, tx?: Tx) {
    return (tx ?? this.db).vndReversal.findUnique({ where: { id } });
  }

  /** Approved + pending reversals of a run (cap: never more than was paid). */
  async reversedOf(tx: Tx, runId: string): Promise<bigint> {
    const r = await tx.vndReversal.aggregate({ where: { runId, status: { in: ['PENDING_APPROVAL', 'APPROVED'] } }, _sum: { amountPaise: true } });
    return r._sum.amountPaise ?? 0n;
  }

  createReversal(tx: Tx, data: Prisma.VndReversalUncheckedCreateInput) {
    return tx.vndReversal.create({ data });
  }

  updateReversal(tx: Tx, id: string, data: Prisma.VndReversalUncheckedUpdateInput) {
    return tx.vndReversal.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  // ── statements ──

  statements(f: { vendorId?: string }, p: Page) {
    return this.db.vndStatement.findMany({
      where: f.vendorId === undefined ? {} : { vendorId: f.vendorId },
      orderBy: { id: 'desc' },
      select: { id: true, stmtNo: true, vendorId: true, fromDay: true, toDay: true, totals: true, createdBy: true, createdAt: true },
      ...cursorArgs(p),
    });
  }

  statement(id: string) {
    return this.db.vndStatement.findUnique({ where: { id } });
  }

  createStatement(tx: Tx, data: Prisma.VndStatementUncheckedCreateInput) {
    return tx.vndStatement.create({ data });
  }

  /** What a statement lists: priced payables, applied deductions and payments of the IST days. */
  async ledger(vendorId: string, from: Date, to: Date) {
    const [payables, deductions, payments] = await Promise.all([
      this.db.vndPayable.findMany({
        where: { vendorId, accruedAt: { gte: from, lt: to }, status: { in: ['ACCRUED', 'ON_HOLD', 'IN_RUN', 'SETTLED'] } },
        orderBy: { accruedAt: 'asc' },
        take: 5_000,
      }),
      this.db.vndDeduction.findMany({ where: { vendorId, appliedAt: { gte: from, lt: to } }, orderBy: { appliedAt: 'asc' }, take: 5_000 }),
      this.db.vndPayment.findMany({ where: { vendorId, paidAt: { gte: from, lt: to } }, orderBy: { paidAt: 'asc' }, take: 1_000 }),
    ]);
    return { payables, deductions, payments };
  }

  // ── payees ──

  payee(vendorId: string, tx?: Tx) {
    return (tx ?? this.db).vndPayee.findUnique({ where: { vendorId } });
  }

  upsertPayee(tx: Tx, vendorId: string, data: Omit<Prisma.VndPayeeUncheckedCreateInput, 'vendorId'>) {
    return tx.vndPayee.upsert({
      where: { vendorId },
      create: { ...data, vendorId },
      update: { ...data, version: { increment: 1 } },
    });
  }

  /** A run awaiting approval or payment (payee changes wait for it). */
  async runInFlight(tx: Tx, vendorId: string): Promise<boolean> {
    const r = await tx.vndRun.findFirst({
      where: { vendorId, status: { in: ['PENDING_APPROVAL', 'PENDING_DUAL', 'APPROVED', 'ON_HOLD'] } },
      select: { id: true },
    });
    return r !== null;
  }

  // ── KPIs ──

  /** Serialises the once-a-day exposure alert. */
  async alertLock(tx: Tx): Promise<void> {
    await advisoryXactLock(tx, 'vendor-exposure-alert');
  }

  async kpis(since: Date) {
    const [money] = await this.db.$queryRaw<
      {
        pendingPricing: number;
        onHold: number;
        accrued: bigint;
        inRun: bigint;
        vendors: number;
        awaitingApproval: number;
        awaitingDual: number;
        approvedUnpaid: number;
        paidToday: bigint;
        reversalsPending: number;
        deductionsPending: number;
      }[]
    >`
      SELECT
        (SELECT count(*) FROM "vendor_payables" WHERE "status" = 'PENDING_PRICING')::int AS "pendingPricing",
        (SELECT count(*) FROM "vendor_payables" WHERE "status" = 'ON_HOLD')::int AS "onHold",
        (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payables" WHERE "status" = 'ACCRUED')::bigint AS "accrued",
        (SELECT COALESCE(sum("netPaise"), 0) FROM "vendor_runs" WHERE "status" IN ('DRAFT', 'PENDING_APPROVAL', 'PENDING_DUAL', 'APPROVED', 'ON_HOLD'))::bigint AS "inRun",
        (SELECT count(DISTINCT "vendorId") FROM "vendor_payables" WHERE "status" IN ('ACCRUED', 'IN_RUN'))::int AS "vendors",
        (SELECT count(*) FROM "vendor_runs" WHERE "status" = 'PENDING_APPROVAL')::int AS "awaitingApproval",
        (SELECT count(*) FROM "vendor_runs" WHERE "status" = 'PENDING_DUAL')::int AS "awaitingDual",
        (SELECT count(*) FROM "vendor_runs" WHERE "status" = 'APPROVED')::int AS "approvedUnpaid",
        (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payments" WHERE "paidAt" >= ${since})::bigint AS "paidToday",
        (SELECT count(*) FROM "vendor_reversals" WHERE "status" = 'PENDING_APPROVAL')::int AS "reversalsPending",
        (SELECT count(*) FROM "vendor_deductions" WHERE "status" = 'PENDING_APPROVAL')::int AS "deductionsPending"`;
    if (money === undefined) throw new Error('settlement KPI query returned no row');
    return money;
  }

  /** K2: PAID runs of the IST run days `fromDay`–`toDay` paid on their own run day / all of them. */
  async sameDay(fromDay: string, toDay: string) {
    const [r] = await this.db.$queryRaw<{ paid: number; sameDay: number }[]>`
      SELECT count(*)::int AS "paid",
        count(*) FILTER (WHERE ("paidAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date = "runDate")::int AS "sameDay"
      FROM "vendor_runs" WHERE "status" = 'PAID' AND "runDate" BETWEEN ${fromDay}::date AND ${toDay}::date`;
    return r ?? { paid: 0, sameDay: 0 };
  }

  /** #48: mean hours from the title event (confirmed fulfilment) to the payout, payouts in [gte, lt). */
  async lag(gte: Date, lt: Date) {
    const [r] = await this.db.$queryRaw<{ hours: number | null; n: number }[]>`
      SELECT round(avg(EXTRACT(EPOCH FROM (r."paidAt" - p."occurredAt")) / 3600)::numeric, 1)::float AS "hours", count(*)::int AS "n"
      FROM "vendor_payables" p JOIN "vendor_runs" r ON r."id" = p."runId"
      WHERE p."status" = 'SETTLED' AND p."kind" <> 'REVERSAL' AND p."occurredAt" IS NOT NULL
        AND r."paidAt" >= ${gte} AND r."paidAt" < ${lt}`;
    return r ?? { hours: null, n: 0 };
  }

  /** #51: approved reversals decided in [gte, lt). */
  async reversalTotals(gte: Date, lt: Date) {
    const r = await this.db.vndReversal.aggregate({
      where: { status: 'APPROVED', decidedAt: { gte, lt } },
      _count: { _all: true },
      _sum: { amountPaise: true },
    });
    return { count: r._count._all, amountPaise: r._sum.amountPaise ?? 0n };
  }

  /** LOSS payables (FarmX-borne loss of SOR / JIT) per warehouse, for D-76 K5 (internal read). */
  async lossTotals(from: Date, to: Date) {
    return this.db.$queryRaw<{ warehouseId: string | null; amountPaise: bigint; qty: number }[]>`
      SELECT "warehouseId", COALESCE(sum("amountPaise"), 0)::bigint AS "amountPaise", COALESCE(sum("qty"), 0)::int AS "qty"
      FROM "vendor_payables" WHERE "kind" = 'LOSS' AND "occurredAt" >= ${from} AND "occurredAt" < ${to}
      GROUP BY 1`;
  }
}
