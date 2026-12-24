import { FEED_ORDER, type FeedPosition, feedWhere } from '@farmx/common/feeds';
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
export type TaxInvoiceRow = Prisma.VndTaxInvoiceGetPayload<object>;
export type PaymentRow = Prisma.VndPaymentGetPayload<object>;
export type PaymentReturnRow = Prisma.VndPaymentReturnGetPayload<object>;
export type PayeeChangeRow = Prisma.VndPayeeChangeGetPayload<object>;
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
  invoice: 'vendor_tax_invoices',
  paymentReturn: 'vendor_payment_returns',
  payeeChange: 'vendor_payee_changes',
} as const;

/** D-84: GST of the daily bills not paid yet (partial index `vendor_payables_gst_unpaid`). */
const GST_UNPAID = Prisma.sql`"billId" IS NOT NULL AND "gstRunId" IS NULL AND "gstPaise" <> 0 AND "status" <> 'CLOSED'`;
/** Its goods are paid already: with `gstReleasedAt` set (the invoice matched since) the next run pays it. */
const GST_TO_PAY = Prisma.sql`${GST_UNPAID} AND "status" = 'SETTLED'`;

const statusIn = (s: readonly string[] | undefined) =>
  s === undefined ? {} : { status: { in: [...s] } };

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
      where: {
        ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
        ...statusIn(f.status),
      },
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
      where: {
        vendorId,
        status: 'ACTIVE',
        scopeKey: { in: variantId === null ? ['ALL'] : [variantId, 'ALL'] },
      },
    });
    return rows.find((r) => r.scopeKey !== 'ALL') ?? rows[0] ?? null;
  }

  /** The term in force per vendor × variant: the variant's own, else the vendor-wide one. */
  async termsOf(pairs: readonly { vendorId: string; variantId: string }[]) {
    const terms = await this.db.vndTerm.findMany({
      where: {
        status: 'ACTIVE',
        vendorId: { in: [...new Set(pairs.map((p) => p.vendorId))] },
        scopeKey: { in: ['ALL', ...new Set(pairs.map((p) => p.variantId))] },
      },
      select: {
        vendorId: true,
        scopeKey: true,
        termNo: true,
        basis: true,
        ratePaise: true,
        commissionBps: true,
        gstRateBps: true,
      },
    });
    const by = new Map(terms.map((t) => [`${t.vendorId}:${t.scopeKey}`, t]));
    return pairs.map((p) => {
      const t = by.get(`${p.vendorId}:${p.variantId}`) ?? by.get(`${p.vendorId}:ALL`);
      return {
        ...p,
        term:
          t === undefined
            ? null
            : { ...t, ratePaise: t.ratePaise === null ? null : Number(t.ratePaise) },
      };
    });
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

  payables(
    f: { vendorId?: string; status?: string[]; kind?: string; runId?: string; due?: boolean },
    p: Page,
  ) {
    return this.db.vndPayable.findMany({
      where: {
        ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
        ...(f.kind === undefined ? {} : { kind: f.kind }),
        ...(f.runId === undefined ? {} : { runId: f.runId }),
        ...(f.due === undefined ? {} : { dueAt: f.due ? { not: null } : null }),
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
    return (tx ?? this.db).vndPayable.findUnique({
      where: { titleEventId_part: { titleEventId, part: 0 } },
    });
  }

  /** The payable of a title event and the undelivered units split off it (D-84). */
  payableParts(titleEventId: string, tx?: Tx) {
    return (tx ?? this.db).vndPayable.findMany({
      where: { titleEventId },
      orderBy: { part: 'asc' },
    });
  }

  /** Row locks on every part of a title event (id order). */
  async lockTitle(tx: Tx, titleEventId: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM "vendor_payables" WHERE "titleEventId" = ${titleEventId}::uuid ORDER BY "id" FOR UPDATE`;
  }

  /** The units left of a split payable: same facts, status and hold as the row they come from, not due. */
  async insertRest(
    tx: Tx,
    p: PayableRow,
    rest: Pick<
      PayableRow,
      'qty' | 'grossPaise' | 'commissionPaise' | 'gstPaise' | 'amountPaise' | 'tdsPaise'
    >,
  ): Promise<void> {
    const own = { id: undefined, version: undefined, createdAt: undefined, updatedAt: undefined };
    await tx.vndPayable.create({
      data: {
        ...p,
        ...own,
        ...rest,
        part: p.part + 1,
        dueAt: null,
        basisSnapshot: p.basisSnapshot ?? Prisma.DbNull,
      },
    });
  }

  // ── D-84 accounting: quotes + feed ──

  quote(allocationId: string, tx?: Tx) {
    return (tx ?? this.db).vndQuote.findUnique({ where: { allocationId } });
  }

  async putQuote(
    tx: Tx,
    { allocationId, ...q }: Prisma.VndQuoteUncheckedCreateInput,
  ): Promise<void> {
    await tx.vndQuote.upsert({
      where: { allocationId },
      create: { allocationId, ...q },
      update: q,
    });
  }

  /** Priced payables in change order, with the amounts of the whole title event (all its parts). */
  async accounting(after: FeedPosition, limit: number) {
    const rows = await this.db.vndPayable.findMany({
      where: { AND: [feedWhere(after), { accruedAt: { not: null } }] },
      orderBy: FEED_ORDER,
      take: limit,
      omit: { basisSnapshot: true, lastError: true },
    });
    const whole = await this.db.vndPayable.groupBy({
      by: ['titleEventId'],
      where: { titleEventId: { in: rows.map((r) => r.titleEventId) } },
      _sum: {
        qty: true,
        grossPaise: true,
        commissionPaise: true,
        gstPaise: true,
        amountPaise: true,
        tdsPaise: true,
      },
    });
    const by = new Map(whole.map((w) => [w.titleEventId, w._sum]));
    return rows.map((r) => ({ ...r, title: by.get(r.titleEventId) ?? null }));
  }

  /** Undue payables: of one shipment, or the ones nobody looked at since `before` (the sweep). */
  undue(f: { shipmentId: string } | { before: Date }, limit: number, tx?: Tx) {
    return (tx ?? this.db).vndPayable.findMany({
      where: {
        dueAt: null,
        accruedAt: { not: null },
        status: { in: ['ACCRUED', 'ON_HOLD'] },
        ...('shipmentId' in f ? { shipmentId: f.shipmentId } : { updatedAt: { lt: f.before } }),
      },
      orderBy: { updatedAt: 'asc' },
      take: limit,
      select: { titleEventId: true },
    });
  }

  /** Looked at and still undue: to the back of the sweep's queue (no new version). */
  async touchUndue(titleEventId: string): Promise<void> {
    await this.db.vndPayable.updateMany({
      where: { titleEventId, dueAt: null },
      data: { updatedAt: new Date() },
    });
  }

  updatePayable(tx: Tx, id: string, data: Prisma.VndPayableUncheckedUpdateInput) {
    return tx.vndPayable.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  /** Payables still waiting for a price (lost pricing job, missing term, warehouse down). */
  pricingDue(limit: number) {
    return this.db.vndPayable.findMany({
      where: {
        status: 'PENDING_PRICING',
        attempts: { lt: 50 },
        updatedAt: { lt: new Date(Date.now() - 60_000) },
      },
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
    return (tx ?? this.db).vndDeduction.findUnique({
      where: { kind_sourceRef: { kind, sourceRef } },
    });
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
        ...(f.from === undefined && f.to === undefined
          ? {}
          : { runDate: { gte: f.from, lte: f.to } }),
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

  /**
   * Vendors with money ready for a run: payables due by the cut-off (goods delivered, D-84), GST of
   * goods already paid whose invoice matched since, or approved deductions.
   */
  async vendorsDue(cutoff: Date): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ vendorId: string }[]>`
      SELECT "vendorId" FROM "vendor_payables" WHERE "status" = 'ACCRUED' AND "accruedAt" <= ${cutoff} AND "dueAt" <= ${cutoff}
      UNION SELECT "vendorId" FROM "vendor_payables" WHERE ${GST_TO_PAY} AND "gstReleasedAt" <= ${cutoff}
      UNION SELECT "vendorId" FROM "vendor_deductions" WHERE "status" = 'APPROVED'`;
    return rows.map((r) => r.vendorId);
  }

  /**
   * Locks what a run would take: payables priced and due by the cut-off (never undelivered goods),
   * released GST of goods paid earlier, approved deductions. `held` = the GST part waits.
   */
  async lockDue(tx: Tx, vendorId: string, cutoff: Date) {
    const payables = await tx.$queryRaw<
      {
        id: string;
        amountPaise: bigint;
        gstPaise: bigint;
        tdsPaise: bigint | null;
        held: boolean;
      }[]
    >`
      SELECT "id", "amountPaise", "gstPaise", "tdsPaise", ("billId" IS NOT NULL AND "gstReleasedAt" IS NULL) AS "held"
      FROM "vendor_payables"
      WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'ACCRUED' AND "accruedAt" <= ${cutoff} AND "dueAt" <= ${cutoff}
      ORDER BY "id" FOR UPDATE`;
    const gst = await tx.$queryRaw<{ id: string; gstPaise: bigint }[]>`
      SELECT "id", "gstPaise" FROM "vendor_payables"
      WHERE "vendorId" = ${vendorId}::uuid AND ${GST_TO_PAY} AND "gstReleasedAt" <= ${cutoff}
      ORDER BY "id" FOR UPDATE`;
    const deductions = await tx.$queryRaw<{ id: string; amountPaise: bigint }[]>`
      SELECT "id", "amountPaise" FROM "vendor_deductions"
      WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'APPROVED' ORDER BY "id" FOR UPDATE`;
    return { payables, gst, deductions };
  }

  async claim(
    tx: Tx,
    runId: string,
    due: Awaited<ReturnType<SettlementRepository['lockDue']>>,
  ): Promise<void> {
    const ids = (rows: readonly { id: string }[]) => rows.map((r) => r.id);
    await tx.vndPayable.updateMany({
      where: { id: { in: ids(due.payables) }, status: 'ACCRUED' },
      data: { status: 'IN_RUN', runId, version: { increment: 1 } },
    });
    // The GST part: with its goods, or on its own once the invoice matched after they were paid.
    await tx.vndPayable.updateMany({
      where: { id: { in: [...ids(due.payables.filter((p) => !p.held)), ...ids(due.gst)] } },
      data: { gstRunId: runId },
    });
    await tx.vndDeduction.updateMany({
      where: { id: { in: ids(due.deductions) }, status: 'APPROVED' },
      data: { status: 'APPLIED', runId, appliedAt: new Date(), version: { increment: 1 } },
    });
  }

  /** A rejected run gives its payables, GST and deductions back for the next run. */
  async unclaim(tx: Tx, runId: string): Promise<void> {
    await tx.vndPayable.updateMany({ where: { gstRunId: runId }, data: { gstRunId: null } });
    await tx.vndPayable.updateMany({
      where: { runId, status: 'IN_RUN' },
      data: { status: 'ACCRUED', runId: null, version: { increment: 1 } },
    });
    await tx.vndDeduction.updateMany({
      where: { runId, status: 'APPLIED' },
      data: { status: 'APPROVED', runId: null, appliedAt: null, version: { increment: 1 } },
    });
  }

  async settle(tx: Tx, runId: string): Promise<void> {
    await tx.vndPayable.updateMany({
      where: { runId, status: 'IN_RUN' },
      data: { status: 'SETTLED', version: { increment: 1 } },
    });
  }

  /** The bank sent the money back: the run is to be paid again. */
  async unsettle(tx: Tx, runId: string): Promise<void> {
    await tx.vndPayable.updateMany({
      where: { runId, status: 'SETTLED' },
      data: { status: 'IN_RUN', version: { increment: 1 } },
    });
  }

  /** What was bought from a vendor in the runs of a financial year so far, before GST (TDS limit). */
  async purchased(tx: Tx, vendorId: string, from: Date, to: Date): Promise<bigint> {
    const r = await tx.vndRun.aggregate({
      where: { vendorId, runDate: { gte: from, lte: to }, status: { not: 'REJECTED' } },
      _sum: { grossPaise: true },
    });
    return r._sum.grossPaise ?? 0n;
  }

  /**
   * The same from the purchases themselves (TDS taken when the goods leave).
   * shortcut: sums the vendor's year on every sale; keep a yearly total per vendor past ~100k payables.
   */
  async accruedValue(tx: Tx, vendorId: string, from: Date): Promise<bigint> {
    await advisoryXactLock(tx, `vendor-tds:${vendorId}`);
    const [r] = await tx.$queryRaw<{ paise: bigint }[]>`
      SELECT COALESCE(sum("grossPaise" - "commissionPaise"), 0)::bigint AS "paise"
      FROM "vendor_payables" WHERE "vendorId" = ${vendorId}::uuid AND "accruedAt" >= ${from}`;
    return r?.paise ?? 0n;
  }

  insertPayment(tx: Tx, data: Prisma.VndPaymentUncheckedCreateInput) {
    return tx.vndPayment.create({ data });
  }

  payment(id: string) {
    return this.db.vndPayment.findUnique({ where: { id } });
  }

  /** The payments of a run, first one first; a second one follows a payment the bank returned. */
  payments(runId: string, tx?: Tx) {
    return (tx ?? this.db).vndPayment.findMany({ where: { runId }, orderBy: { attempt: 'asc' } });
  }

  // ── D-84 returned payments ──

  returns(f: { status?: string[]; vendorId?: string; runId?: string }, p: Page) {
    return this.db.vndPaymentReturn.findMany({
      where: {
        ...statusIn(f.status),
        ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
        ...(f.runId === undefined ? {} : { runId: f.runId }),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(p),
    });
  }

  paymentReturn(id: string, tx?: Tx) {
    return (tx ?? this.db).vndPaymentReturn.findUnique({ where: { id } });
  }

  returnsOf(runIds: readonly string[], status: string, tx?: Tx) {
    if (runIds.length === 0) return Promise.resolve([]);
    return (tx ?? this.db).vndPaymentReturn.findMany({
      where: { runId: { in: [...runIds] }, status },
      orderBy: { returnedAt: 'asc' },
    });
  }

  createReturn(tx: Tx, data: Prisma.VndPaymentReturnUncheckedCreateInput) {
    return tx.vndPaymentReturn.create({ data });
  }

  updateReturn(tx: Tx, id: string, data: Prisma.VndPaymentReturnUncheckedUpdateInput) {
    return tx.vndPaymentReturn.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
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
    const r = await tx.vndReversal.aggregate({
      where: { runId, status: { in: ['PENDING_APPROVAL', 'APPROVED'] } },
      _sum: { amountPaise: true },
    });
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
      select: {
        id: true,
        stmtNo: true,
        vendorId: true,
        fromDay: true,
        toDay: true,
        totals: true,
        createdBy: true,
        createdAt: true,
      },
      ...cursorArgs(p),
    });
  }

  statement(id: string) {
    return this.db.vndStatement.findUnique({ where: { id } });
  }

  createStatement(tx: Tx, data: Prisma.VndStatementUncheckedCreateInput) {
    return tx.vndStatement.create({ data });
  }

  /** What a statement lists: priced payables, applied deductions, payments (and returned ones) and TDS of the IST days. */
  async ledger(vendorId: string, from: Date, to: Date) {
    const [payables, deductions, payments, returns, tds] = await Promise.all([
      this.db.vndPayable.findMany({
        where: {
          vendorId,
          accruedAt: { gte: from, lt: to },
          status: { in: ['ACCRUED', 'ON_HOLD', 'IN_RUN', 'SETTLED', 'CLOSED'] },
          // KEPT changes nothing for the vendor.
          kind: { not: 'KEPT' },
        },
        orderBy: { accruedAt: 'asc' },
        take: 5_000,
      }),
      this.db.vndDeduction.findMany({
        where: { vendorId, appliedAt: { gte: from, lt: to } },
        orderBy: { appliedAt: 'asc' },
        take: 5_000,
      }),
      this.db.vndPayment.findMany({
        where: { vendorId, paidAt: { gte: from, lt: to } },
        orderBy: { paidAt: 'asc' },
        take: 1_000,
      }),
      this.db.vndPaymentReturn.findMany({
        where: { vendorId, status: 'APPROVED', returnedAt: { gte: from, lt: to } },
        orderBy: { returnedAt: 'asc' },
        take: 1_000,
      }),
      this.db.$queryRaw<{ runId: string; runNo: string; at: Date; amountPaise: bigint }[]>`
        SELECT r."id" AS "runId", r."runNo", p."paidAt" AS "at", r."tdsPaise" AS "amountPaise"
        FROM "vendor_payments" p JOIN "vendor_runs" r ON r."id" = p."runId"
        WHERE p."vendorId" = ${vendorId}::uuid AND p."attempt" = 1 AND p."paidAt" >= ${from} AND p."paidAt" < ${to}
          AND r."tdsPaise" > 0 ORDER BY p."paidAt" LIMIT 1000`,
    ]);
    return { payables, deductions, payments, returns, tds };
  }

  // ── payees ──

  payee(vendorId: string, tx?: Tx) {
    return (tx ?? this.db).vndPayee.findUnique({ where: { vendorId } });
  }

  upsertPayee(
    tx: Tx,
    vendorId: string,
    data: Omit<Prisma.VndPayeeUncheckedCreateInput, 'vendorId'>,
  ) {
    return tx.vndPayee.upsert({
      where: { vendorId },
      create: { ...data, vendorId },
      update: { ...data, version: { increment: 1 } },
    });
  }

  // ── D-84 payout account changes ──

  payeeChanges(f: { status?: string[]; vendorId?: string }, p: Page) {
    return this.db.vndPayeeChange.findMany({
      where: {
        ...statusIn(f.status),
        ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(p),
    });
  }

  payeeChange(id: string, tx?: Tx) {
    return (tx ?? this.db).vndPayeeChange.findUnique({ where: { id } });
  }

  /** The newest change of a vendor in this status (at most one is PENDING). */
  lastPayeeChange(vendorId: string, status: 'PENDING' | 'APPROVED', tx?: Tx) {
    return (tx ?? this.db).vndPayeeChange.findFirst({
      where: { vendorId, status },
      orderBy: { createdAt: 'desc' },
    });
  }

  createPayeeChange(tx: Tx, data: Prisma.VndPayeeChangeUncheckedCreateInput) {
    return tx.vndPayeeChange.create({ data });
  }

  updatePayeeChange(tx: Tx, id: string, data: Prisma.VndPayeeChangeUncheckedUpdateInput) {
    return tx.vndPayeeChange.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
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
        notDue: bigint;
        inRun: bigint;
        vendors: number;
        awaitingApproval: number;
        awaitingDual: number;
        approvedUnpaid: number;
        paidToday: bigint;
        reversalsPending: number;
        deductionsPending: number;
        gstHeld: bigint;
        returnsPending: number;
        bankChangesPending: number;
      }[]
    >`
      SELECT
        (SELECT count(*) FROM "vendor_payables" WHERE "status" = 'PENDING_PRICING')::int AS "pendingPricing",
        (SELECT count(*) FROM "vendor_payables" WHERE "status" = 'ON_HOLD')::int AS "onHold",
        (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payables" WHERE "status" = 'ACCRUED')::bigint AS "accrued",
        (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payables" WHERE "status" = 'ACCRUED' AND "dueAt" IS NULL)::bigint AS "notDue",
        (SELECT COALESCE(sum("netPaise"), 0) FROM "vendor_runs" WHERE "status" IN ('DRAFT', 'PENDING_APPROVAL', 'PENDING_DUAL', 'APPROVED', 'ON_HOLD'))::bigint AS "inRun",
        (SELECT count(DISTINCT "vendorId") FROM "vendor_payables" WHERE "status" IN ('ACCRUED', 'IN_RUN'))::int AS "vendors",
        (SELECT count(*) FROM "vendor_runs" WHERE "status" = 'PENDING_APPROVAL')::int AS "awaitingApproval",
        (SELECT count(*) FROM "vendor_runs" WHERE "status" = 'PENDING_DUAL')::int AS "awaitingDual",
        (SELECT count(*) FROM "vendor_runs" WHERE "status" = 'APPROVED')::int AS "approvedUnpaid",
        ((SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payments" WHERE "paidAt" >= ${since})
          - (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payment_returns" WHERE "status" = 'APPROVED' AND "returnedAt" >= ${since}))::bigint AS "paidToday",
        (SELECT COALESCE(sum("gstPaise"), 0) FROM "vendor_payables" WHERE ${GST_UNPAID} AND "status" IN ('IN_RUN', 'SETTLED'))::bigint AS "gstHeld",
        (SELECT count(*) FROM "vendor_payment_returns" WHERE "status" = 'PENDING')::int AS "returnsPending",
        (SELECT count(*) FROM "vendor_payee_changes" WHERE "status" = 'PENDING')::int AS "bankChangesPending",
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

  /** #48: mean hours from the due date (delivery) to the payout, payouts in [gte, lt). */
  async lag(gte: Date, lt: Date) {
    const [r] = await this.db.$queryRaw<{ hours: number | null; n: number }[]>`
      SELECT round(avg(EXTRACT(EPOCH FROM (r."paidAt" - p."dueAt")) / 3600)::numeric, 1)::float AS "hours", count(*)::int AS "n"
      FROM "vendor_payables" p JOIN "vendor_runs" r ON r."id" = p."runId"
      WHERE p."status" = 'SETTLED' AND p."kind" <> 'REVERSAL' AND p."dueAt" IS NOT NULL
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

  /**
   * What the loss of vendor-owned goods cost FarmX per warehouse, for D-76 K5 (internal read): LOSS
   * payables, and the units of a sale it (or the carrier) lost while the vendor kept the money.
   */
  async lossTotals(from: Date, to: Date) {
    return this.db.$queryRaw<{ warehouseId: string | null; amountPaise: bigint; qty: number }[]>`
      SELECT "warehouseId", COALESCE(sum("grossPaise" - "commissionPaise" + "gstPaise"), 0)::bigint AS "amountPaise", COALESCE(sum("qty"), 0)::int AS "qty"
      FROM "vendor_payables" WHERE "kind" IN ('LOSS', 'KEPT') AND "borneBy" IS DISTINCT FROM 'BUYER'
        AND "occurredAt" >= ${from} AND "occurredAt" < ${to}
      GROUP BY 1`;
  }

  /** D-79 P7: units of each batch paid to the vendor (settled sales and losses minus settled reversals). */
  settledUnits(vendorId: string, batchIds: readonly string[]) {
    return this.db.$queryRaw<{ batchId: string; settled: number }[]>`
      SELECT "batchId", COALESCE(sum(CASE WHEN "kind" = 'REVERSAL' THEN -"qty" ELSE "qty" END), 0)::int AS "settled"
      FROM "vendor_payables"
      WHERE "vendorId" = ${vendorId}::uuid AND "batchId" = ANY(${[...batchIds]}::uuid[]) AND "status" = 'SETTLED'
      GROUP BY 1`;
  }
  // ── D-79 vendor portal reads (always filtered by the caller's vendorId) ──

  /** #79: money of one vendor in one round trip (settled / reversed / deducted since `monthStart`). */
  async vendorSummary(vendorId: string, monthStart: Date) {
    const [r] = await this.db.$queryRaw<
      {
        settled: bigint;
        unclaimed: bigint;
        notDue: bigint;
        scheduled: bigint;
        inTransit: bigint;
        reversals: bigint;
        deductions: bigint;
        gstHeld: bigint;
      }[]
    >`
      SELECT
        ((SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payments" WHERE "vendorId" = ${vendorId}::uuid AND "paidAt" >= ${monthStart})
          - (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payment_returns" WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'APPROVED' AND "returnedAt" >= ${monthStart}))::bigint AS "settled",
        (SELECT COALESCE(sum("gstPaise"), 0) FROM "vendor_payables" WHERE "vendorId" = ${vendorId}::uuid AND ${GST_UNPAID} AND "gstReleasedAt" IS NULL)::bigint AS "gstHeld",
        (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payables" WHERE "vendorId" = ${vendorId}::uuid AND "status" IN ('ACCRUED', 'ON_HOLD'))::bigint AS "unclaimed",
        (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payables" WHERE "vendorId" = ${vendorId}::uuid AND "status" IN ('ACCRUED', 'ON_HOLD') AND "dueAt" IS NULL)::bigint AS "notDue",
        (SELECT COALESCE(sum("netPaise"), 0) FROM "vendor_runs" WHERE "vendorId" = ${vendorId}::uuid AND "status" IN ('DRAFT', 'PENDING_APPROVAL', 'PENDING_DUAL', 'ON_HOLD'))::bigint AS "scheduled",
        (SELECT COALESCE(sum("netPaise"), 0) FROM "vendor_runs" WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'APPROVED')::bigint AS "inTransit",
        (SELECT COALESCE(-sum("amountPaise"), 0) FROM "vendor_payables" WHERE "vendorId" = ${vendorId}::uuid AND "kind" = 'REVERSAL' AND "occurredAt" >= ${monthStart})::bigint AS "reversals",
        (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_deductions" WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'APPLIED' AND "appliedAt" >= ${monthStart})::bigint AS "deductions"`;
    return (
      r ?? {
        settled: 0n,
        unclaimed: 0n,
        notDue: 0n,
        scheduled: 0n,
        inTransit: 0n,
        reversals: 0n,
        deductions: 0n,
        gstHeld: 0n,
      }
    );
  }

  /** The next run to be paid (approved or on its way to approval), oldest first. */
  nextRun(vendorId: string) {
    return this.db.vndRun.findFirst({
      where: {
        vendorId,
        status: { in: ['DRAFT', 'PENDING_APPROVAL', 'PENDING_DUAL', 'APPROVED'] },
      },
      orderBy: { runDate: 'asc' },
      select: { runDate: true, netPaise: true, status: true },
    });
  }

  /** Orders and units per run (≤ 100 run ids). */
  runCounts(runIds: readonly string[]) {
    if (runIds.length === 0) return Promise.resolve([]);
    return this.db.$queryRaw<{ runId: string; orders: number; units: number }[]>`
      SELECT "runId", count(DISTINCT "orderId")::int AS "orders",
             COALESCE(sum(CASE WHEN "kind" = 'REVERSAL' THEN -"qty" ELSE "qty" END), 0)::int AS "units"
      FROM "vendor_payables" WHERE "runId" = ANY(${[...runIds]}::uuid[]) GROUP BY 1`;
  }

  paymentsOf(runIds: readonly string[]) {
    if (runIds.length === 0) return Promise.resolve([]);
    return this.db.vndPayment.findMany({
      where: { runId: { in: [...runIds] } },
      orderBy: { attempt: 'asc' },
      select: { runId: true, utr: true, paidAt: true },
    });
  }

  /**
   * #82: one vendor's month (IST) as a ledger: what was owed before it, priced sales and reversals,
   * applied deductions and payments inside it, and sales by product (top 20).
   * shortcut: the opening balance sums the vendor's whole history per view; add a month-end balance snapshot past ~200k payables.
   */
  async monthLedger(vendorId: string, start: Date, end: Date) {
    const [totals, byProduct] = await Promise.all([
      this.db.$queryRaw<
        {
          before: bigint;
          sales: bigint;
          reversals: bigint;
          dedBefore: bigint;
          deductions: bigint;
          paidBefore: bigint;
          payouts: bigint;
          tdsBefore: bigint;
          tds: bigint;
          returnedBefore: bigint;
          returned: bigint;
        }[]
      >`
        SELECT
          (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payables" WHERE "vendorId" = ${vendorId}::uuid
             AND "status" IN ('ACCRUED', 'ON_HOLD', 'IN_RUN', 'SETTLED', 'CLOSED') AND "accruedAt" < ${start})::bigint AS "before",
          (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payables" WHERE "vendorId" = ${vendorId}::uuid
             AND "status" IN ('ACCRUED', 'ON_HOLD', 'IN_RUN', 'SETTLED', 'CLOSED') AND "kind" <> 'REVERSAL' AND "accruedAt" >= ${start} AND "accruedAt" < ${end})::bigint AS "sales",
          (SELECT COALESCE(-sum("amountPaise"), 0) FROM "vendor_payables" WHERE "vendorId" = ${vendorId}::uuid
             AND "status" IN ('ACCRUED', 'ON_HOLD', 'IN_RUN', 'SETTLED', 'CLOSED') AND "kind" = 'REVERSAL' AND "accruedAt" >= ${start} AND "accruedAt" < ${end})::bigint AS "reversals",
          (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_deductions" WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'APPLIED' AND "appliedAt" < ${start})::bigint AS "dedBefore",
          (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_deductions" WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'APPLIED' AND "appliedAt" >= ${start} AND "appliedAt" < ${end})::bigint AS "deductions",
          (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payments" WHERE "vendorId" = ${vendorId}::uuid AND "paidAt" < ${start})::bigint AS "paidBefore",
          (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payments" WHERE "vendorId" = ${vendorId}::uuid AND "paidAt" >= ${start} AND "paidAt" < ${end})::bigint AS "payouts",
          (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payment_returns" WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'APPROVED' AND "returnedAt" < ${start})::bigint AS "returnedBefore",
          (SELECT COALESCE(sum("amountPaise"), 0) FROM "vendor_payment_returns" WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'APPROVED' AND "returnedAt" >= ${start} AND "returnedAt" < ${end})::bigint AS "returned",
          (SELECT COALESCE(sum(r."tdsPaise"), 0) FROM "vendor_payments" p JOIN "vendor_runs" r ON r."id" = p."runId"
             WHERE p."vendorId" = ${vendorId}::uuid AND p."attempt" = 1 AND p."paidAt" < ${start})::bigint AS "tdsBefore",
          (SELECT COALESCE(sum(r."tdsPaise"), 0) FROM "vendor_payments" p JOIN "vendor_runs" r ON r."id" = p."runId"
             WHERE p."vendorId" = ${vendorId}::uuid AND p."attempt" = 1 AND p."paidAt" >= ${start} AND p."paidAt" < ${end})::bigint AS "tds"`,
      this.db.$queryRaw<{ product: string | null; sales: bigint }[]>`
        SELECT "basisSnapshot"->'facts'->>'productName' AS "product", sum("amountPaise")::bigint AS "sales"
        FROM "vendor_payables" WHERE "vendorId" = ${vendorId}::uuid AND "kind" NOT IN ('REVERSAL', 'KEPT')
          AND "status" IN ('ACCRUED', 'ON_HOLD', 'IN_RUN', 'SETTLED', 'CLOSED') AND "accruedAt" >= ${start} AND "accruedAt" < ${end}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
    ]);
    return { totals: totals[0], byProduct };
  }

  /** #83: approved / applied deductions of one vendor raised in [start, end). */
  vendorDeductions(vendorId: string, start: Date, end: Date) {
    return this.db.vndDeduction.findMany({
      where: {
        vendorId,
        status: { in: ['APPROVED', 'APPLIED'] },
        createdAt: { gte: start, lt: end },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        dedNo: true,
        kind: true,
        sourceNo: true,
        amountPaise: true,
        reason: true,
        status: true,
        createdAt: true,
        appliedAt: true,
      },
      take: 500,
    });
  }

  /** A staff-issued statement, only when it is this vendor's (404 otherwise). */
  vendorStatement(vendorId: string, id: string) {
    return this.db.vndStatement.findFirst({ where: { id, vendorId } });
  }

  // ── D-79 vendor tax invoices ──

  /** P4 scorecard: invoices uploaded in [from, to) by status. */
  async invoiceStatusCounts(
    vendorId: string,
    from: Date,
    to: Date,
  ): Promise<Record<string, number>> {
    const rows = await this.db.vndTaxInvoice.groupBy({
      by: ['status'],
      where: { vendorId, createdAt: { gte: from, lt: to } },
      _count: { _all: true },
    });
    return Object.fromEntries(rows.map((r) => [r.status, r._count._all]));
  }

  invoices(f: { vendorId?: string; status?: string[] }, p: Page) {
    return this.db.vndTaxInvoice.findMany({
      where: {
        ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
        ...statusIn(f.status),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(p),
    });
  }

  invoice(id: string, tx?: Tx) {
    return (tx ?? this.db).vndTaxInvoice.findUnique({ where: { id } });
  }

  vendorInvoice(vendorId: string, id: string) {
    return this.db.vndTaxInvoice.findFirst({ where: { id, vendorId } });
  }

  createInvoice(tx: Tx, data: Prisma.VndTaxInvoiceUncheckedCreateInput) {
    return tx.vndTaxInvoice.create({ data });
  }

  updateInvoice(tx: Tx, id: string, data: Prisma.VndTaxInvoiceUncheckedUpdateInput) {
    return tx.vndTaxInvoice.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }
}
