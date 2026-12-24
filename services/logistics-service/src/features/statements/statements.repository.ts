import { FEED_ORDER, type FeedPosition, feedWhere } from '@farmx/common/feeds';
import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

export type StatementRow = Prisma.LgxEarningStatementGetPayload<object>;
export type AdjustmentRow = Prisma.LgxStatementAdjustmentGetPayload<object>;
export type PaymentRow = Prisma.LgxStatementPaymentGetPayload<object>;

/** Statuses after settling (frozen), excluding REJECTED. */
export const SETTLED = [
  'AWAITING_APPROVAL',
  'ON_HOLD',
  'APPROVED',
  'PAYOUT_PROCESSING',
  'PAID',
  'PAYOUT_FAILED',
];
/** Approved for payout (FY TDS totals). */
export const APPROVED_SET = ['APPROVED', 'PAYOUT_PROCESSING', 'PAID', 'PAYOUT_FAILED'];
export const NO_RATE_CARD = 'NO_RATE_CARD';

/** Still rebuildable: DRAFT, or held by the system for a missing rate card. */
const rebuildable = {
  OR: [{ status: 'DRAFT' }, { status: 'ON_HOLD', holdReason: { startsWith: NO_RATE_CARD } }],
};

/** `logistics_earning_statements` (one per driver and day) + `logistics_statement_adjustments`. */
export class StatementsRepository {
  constructor(private readonly deps: { db: Database }) {}

  find(id: string, tx?: Tx): Promise<StatementRow | null> {
    return (tx ?? this.deps.db).lgxEarningStatement.findUnique({ where: { id } });
  }

  byDriverDate(driverId: string, date: Date): Promise<StatementRow | null> {
    return this.deps.db.lgxEarningStatement.findUnique({
      where: { driverId_date: { driverId, date } },
    });
  }

  /** The statement whose trips include `tripId` (asset reconciliation). */
  byTrip(tx: Tx, tripId: string): Promise<StatementRow | null> {
    return tx.lgxEarningStatement.findFirst({ where: { tripIds: { has: tripId } } });
  }

  /** Creates the DRAFT once; rebuilds it only while it is still rebuildable. */
  async saveDraft(
    driverId: string,
    date: Date,
    statementNo: string,
    data: Omit<
      Prisma.LgxEarningStatementUncheckedCreateInput,
      'driverId' | 'date' | 'statementNo' | 'status'
    >,
  ): Promise<void> {
    const db = this.deps.db;
    const { count } = await db.lgxEarningStatement.createMany({
      data: [{ ...data, driverId, date, statementNo, status: 'DRAFT' }],
      skipDuplicates: true,
    });
    if (count === 1) return;
    await db.lgxEarningStatement.updateMany({
      where: { driverId, date, ...rebuildable },
      data: { ...data, rebuildCount: { increment: 1 }, version: { increment: 1 } },
    });
  }

  async lock(tx: Tx, id: string): Promise<StatementRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "logistics_earning_statements" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.lgxEarningStatement.findUnique({ where: { id } });
  }

  /** Locks in id order (no deadlock between two approvers). */
  async lockMany(tx: Tx, ids: readonly string[]): Promise<StatementRow[]> {
    const sorted = [...ids].sort();
    for (const id of sorted)
      await tx.$queryRaw`SELECT 1 FROM "logistics_earning_statements" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.lgxEarningStatement.findMany({
      where: { id: { in: sorted } },
      orderBy: { id: 'asc' },
    });
  }

  async update(
    tx: Tx,
    id: string,
    data: Prisma.LgxEarningStatementUncheckedUpdateInput,
  ): Promise<void> {
    await tx.lgxEarningStatement.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  /** Guarded status move outside a transaction (false = it moved first). */
  async move(
    id: string,
    from: string,
    data: Prisma.LgxEarningStatementUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const { count } = await this.deps.db.lgxEarningStatement.updateMany({
      where: { id, status: from },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  }

  list(where: Prisma.LgxEarningStatementWhereInput, cursor: string | undefined, take: number) {
    return this.deps.db.lgxEarningStatement.findMany({
      where,
      orderBy: [{ date: 'desc' }, { id: 'desc' }],
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
  }

  /** Settle job: DRAFTs whose window passed + system holds (a rate card may exist now), oldest first. */
  settleDue(take: number): Promise<StatementRow[]> {
    return this.deps.db.lgxEarningStatement.findMany({
      where: {
        OR: [
          { status: 'DRAFT', settleAfter: { lte: new Date() } },
          { status: 'ON_HOLD', holdReason: { startsWith: NO_RATE_CARD } },
        ],
      },
      orderBy: { date: 'asc' },
      take,
    });
  }

  async olderUnsettled(driverId: string, date: Date): Promise<boolean> {
    return (
      (await this.deps.db.lgxEarningStatement.count({
        where: { driverId, date: { lt: date }, ...rebuildable },
      })) > 0
    );
  }

  /** Carry-in: the previous settled statement's negative balance. */
  async carryIn(tx: Tx, driverId: string, date: Date): Promise<number> {
    const prev = await tx.lgxEarningStatement.findFirst({
      where: { driverId, date: { lt: date }, status: { in: SETTLED } },
      orderBy: { date: 'desc' },
      select: { carryForwardPaise: true },
    });
    return prev?.carryForwardPaise ?? 0;
  }

  /** Approved TDS base and TDS of the driver in a financial year (other statements). */
  async fySums(tx: Tx, driverId: string, from: Date, to: Date, exceptId: string) {
    const r = await tx.lgxEarningStatement.aggregate({
      where: {
        driverId,
        date: { gte: from, lt: to },
        status: { in: APPROVED_SET },
        NOT: { id: exceptId },
      },
      _sum: { tdsBasePaise: true, tdsPaise: true },
    });
    return { basePaise: r._sum.tdsBasePaise ?? 0, tdsPaise: r._sum.tdsPaise ?? 0 };
  }

  payoutDue(take: number): Promise<StatementRow[]> {
    return this.deps.db.lgxEarningStatement.findMany({
      where: {
        OR: [
          { status: 'APPROVED' },
          {
            status: 'PAYOUT_PROCESSING',
            payoutId: null,
            updatedAt: { lt: new Date(Date.now() - 5 * 60_000) },
          },
        ],
      },
      orderBy: { approvedAt: 'asc' },
      take,
    });
  }

  /** Driver wallet: statements since `from` (newest first). */
  since(driverId: string, from: Date): Promise<StatementRow[]> {
    return this.deps.db.lgxEarningStatement.findMany({
      where: { driverId, date: { gte: from } },
      orderBy: { date: 'desc' },
    });
  }

  /** TDS report: approved statements of a month. */
  approvedBetween(from: Date, to: Date): Promise<StatementRow[]> {
    return this.deps.db.lgxEarningStatement.findMany({
      where: { date: { gte: from, lt: to }, status: { in: APPROVED_SET } },
      orderBy: [{ date: 'asc' }, { statementNo: 'asc' }],
      take: 50_000,
    });
  }

  // ── payments ──

  paymentsOf(statementId: string, tx?: Tx): Promise<PaymentRow[]> {
    return (tx ?? this.deps.db).lgxStatementPayment.findMany({
      where: { statementId },
      orderBy: { attempt: 'asc' },
    });
  }

  /** The caller holds the statement's row lock. */
  async addPayment(
    tx: Tx,
    st: StatementRow,
    data: Pick<Prisma.LgxStatementPaymentUncheckedCreateInput, 'utr' | 'method' | 'paidAt'> &
      Partial<Prisma.LgxStatementPaymentUncheckedCreateInput>,
  ): Promise<void> {
    await tx.lgxStatementPayment.create({
      data: {
        ...data,
        statementId: st.id,
        driverId: st.driverId,
        warehouseId: st.warehouseId,
        attempt: 1 + (await tx.lgxStatementPayment.count({ where: { statementId: st.id } })),
        amountPaise: st.payablePaise,
      },
    });
  }

  payment(id: string, tx?: Tx): Promise<PaymentRow | null> {
    return (tx ?? this.deps.db).lgxStatementPayment.findUnique({ where: { id } });
  }

  updatePayment(
    tx: Tx,
    id: string,
    data: Prisma.LgxStatementPaymentUncheckedUpdateInput,
  ): Promise<PaymentRow> {
    return tx.lgxStatementPayment.update({ where: { id }, data });
  }

  /** Payments reported as returned, newest report first. */
  returns(status: string | undefined, cursor: string | undefined, take: number) {
    return this.deps.db.lgxStatementPayment.findMany({
      where: { returnStatus: status ?? { not: null } },
      orderBy: [{ returnAt: 'desc' }, { id: 'desc' }],
      take,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
    });
  }

  byIds(ids: readonly string[]): Promise<StatementRow[]> {
    return this.deps.db.lgxEarningStatement.findMany({ where: { id: { in: [...ids] } } });
  }

  /** D-84: approved statements in change order with their payments. */
  async accountingFeed(p: FeedPosition, take: number) {
    const rows = await this.deps.db.lgxEarningStatement.findMany({
      where: { status: { in: APPROVED_SET }, ...feedWhere(p) },
      orderBy: FEED_ORDER,
      take,
    });
    const payments = await this.deps.db.lgxStatementPayment.findMany({
      where: { statementId: { in: rows.map((r) => r.id) } },
      orderBy: { attempt: 'asc' },
    });
    return rows.map((r) => ({ ...r, payments: payments.filter((x) => x.statementId === r.id) }));
  }

  /**
   * D-84: what each driver is owed (minus = owes us) by the approved statements: the unpaid ones and
   * the minus carried on. The books must show the same.
   */
  balances(): Promise<{ driverId: string; duePaise: bigint }[]> {
    return this.deps.db.$queryRaw`
      SELECT "driverId", sum("carryForwardPaise" - "carryInPaise" + CASE WHEN "status" = 'PAID' THEN 0 ELSE "payablePaise" END)::bigint AS "duePaise"
      FROM "logistics_earning_statements" WHERE "status" = ANY(${APPROVED_SET})
      GROUP BY 1 HAVING sum("carryForwardPaise" - "carryInPaise" + CASE WHEN "status" = 'PAID' THEN 0 ELSE "payablePaise" END) <> 0
      ORDER BY 1`;
  }

  // ── adjustments ──

  createAdjustment(
    tx: Tx,
    data: Prisma.LgxStatementAdjustmentUncheckedCreateInput,
  ): Promise<AdjustmentRow> {
    return tx.lgxStatementAdjustment.create({ data });
  }

  /** Late corrections waiting for the driver's next statement → this one. */
  async claimPending(tx: Tx, driverId: string, statementId: string): Promise<void> {
    await tx.lgxStatementAdjustment.updateMany({
      where: { driverId, statementId: null },
      data: { statementId },
    });
  }

  adjustmentsOf(statementIds: readonly string[], tx?: Tx): Promise<AdjustmentRow[]> {
    return (tx ?? this.deps.db).lgxStatementAdjustment.findMany({
      where: { statementId: { in: [...statementIds] } },
      orderBy: { createdAt: 'asc' },
    });
  }

  pendingOf(driverId: string): Promise<AdjustmentRow[]> {
    return this.deps.db.lgxStatementAdjustment.findMany({ where: { driverId, statementId: null } });
  }

  /**
   * D-76 #44: driver pay per node over statement days [fromDay, toDay] (IST): gross + adjustments
   * + deductions (negative), every statement except REJECTED; paise.
   */
  payByNode(fromDay: string, toDay: string) {
    return this.deps.db.$queryRaw<
      { warehouseId: string | null; paise: number; statements: number }[]
    >`
      SELECT s."warehouseId"::text AS "warehouseId",
        sum(s."grossPaise" + s."adjustmentsPaise" + s."deductionsPaise")::float8 AS paise,
        count(*)::int AS statements
      FROM "logistics_earning_statements" s
      WHERE s."date" >= ${fromDay}::date AND s."date" <= ${toDay}::date AND s."status" <> 'REJECTED'
      GROUP BY s."warehouseId"`;
  }
}
