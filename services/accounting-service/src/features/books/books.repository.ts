import { type Tx, cursorArgs } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export interface ReopenQuery {
  status?: string;
  period?: string;
  cursor?: string;
  limit: number;
}

/** Only place that touches acc_settings (writes), acc_periods and acc_reopen_requests. */
export class BooksRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  settings(tx?: Tx) {
    return (tx ?? this.db).accSettings.findUniqueOrThrow({ where: { id: 1 } });
  }

  /** Takes the gate alone: waits for postings in progress and holds back new ones until COMMIT. */
  async lockSettings(tx: Tx) {
    await tx.$queryRaw`SELECT 1 FROM "acc_settings" WHERE "id" = 1 FOR UPDATE`;
    return tx.accSettings.findUniqueOrThrow({ where: { id: 1 } });
  }

  updateSettings(tx: Tx, data: Prisma.AccSettingsUpdateInput) {
    return tx.accSettings.update({
      where: { id: 1 },
      data: { ...data, version: { increment: 1 } },
    });
  }

  // ── months ──

  /** Every month with entries: totals, entries and what still waits for approval. */
  periods() {
    return this.db.$queryRaw<
      {
        period: string;
        status: string;
        lockedBy: string | null;
        lockedAt: Date | null;
        version: number;
        debitPaise: string;
        journals: number;
        pendingVouchers: number;
      }[]
    >`
      SELECT p."period", p."status", p."lockedBy", p."lockedAt", p."version",
        (SELECT COALESCE(SUM(b."debitPaise"), 0)::text FROM "acc_balances" b WHERE b."period" = p."period") AS "debitPaise",
        (SELECT COUNT(*)::int FROM "acc_journals" j WHERE j."entryDate" >= (p."period" || '-01')::date AND j."entryDate" < (p."period" || '-01')::date + INTERVAL '1 month') AS "journals",
        (SELECT COUNT(*)::int FROM "acc_vouchers" v WHERE v."status" = 'PENDING_APPROVAL' AND v."entryDate" >= (p."period" || '-01')::date AND v."entryDate" < (p."period" || '-01')::date + INTERVAL '1 month') AS "pendingVouchers"
      FROM "acc_periods" p ORDER BY p."period" DESC`;
  }

  period(tx: Tx, period: string) {
    return tx.accPeriod.findUnique({ where: { period } });
  }

  /** The oldest month still open before this one. */
  openBefore(tx: Tx, period: string) {
    return tx.accPeriod.findFirst({
      where: { period: { lt: period }, status: 'OPEN' },
      orderBy: { period: 'asc' },
      select: { period: true },
    });
  }

  updatePeriod(tx: Tx, period: string, data: Prisma.AccPeriodUpdateInput) {
    return tx.accPeriod.update({ where: { period }, data: { ...data, version: { increment: 1 } } });
  }

  /** Debits − credits of the month, and how many balances differ from the lines behind them (both must be 0). */
  async proof(tx: Tx, period: string): Promise<{ difference: number; wrongBalances: number }> {
    const [r] = await tx.$queryRaw<{ difference: string; wrongBalances: number }[]>`
      WITH lines AS (
        SELECT l."accountId", COALESCE(l."gstin", '') AS gstin, SUM(l."debitPaise") AS d, SUM(l."creditPaise") AS c
        FROM "acc_journal_lines" l JOIN "acc_journals" j ON j."id" = l."journalId"
        WHERE j."entryDate" >= (${period} || '-01')::date AND j."entryDate" < (${period} || '-01')::date + INTERVAL '1 month' GROUP BY 1, 2
      ), kept AS (SELECT * FROM "acc_balances" WHERE "period" = ${period})
      SELECT (SELECT COALESCE(SUM(d - c), 0)::text FROM lines) AS "difference",
             (SELECT COUNT(*)::int FROM lines FULL JOIN kept ON kept."accountId" = lines."accountId" AND kept."gstin" = lines.gstin
              WHERE kept."debitPaise" IS DISTINCT FROM lines.d OR kept."creditPaise" IS DISTINCT FROM lines.c) AS "wrongBalances"`;
    return { difference: Number(r?.difference ?? 0), wrongBalances: r?.wrongBalances ?? 0 };
  }

  /** The same proof over the whole books. */
  async wholeProof(): Promise<{ difference: number; wrongBalances: number }> {
    const [r] = await this.db.$queryRaw<{ difference: string; wrongBalances: number }[]>`
      WITH lines AS (
        SELECT l."accountId", to_char(l."entryDate", 'YYYY-MM') AS period, COALESCE(l."gstin", '') AS gstin,
          SUM(l."debitPaise") AS d, SUM(l."creditPaise") AS c
        FROM "acc_journal_lines" l GROUP BY 1, 2, 3
      )
      SELECT (SELECT COALESCE(SUM(d - c), 0)::text FROM lines) AS "difference",
             (SELECT COUNT(*)::int FROM lines FULL JOIN "acc_balances" kept
                ON kept."accountId" = lines."accountId" AND kept."period" = lines.period AND kept."gstin" = lines.gstin
              WHERE kept."debitPaise" IS DISTINCT FROM lines.d OR kept."creditPaise" IS DISTINCT FROM lines.c) AS "wrongBalances"`;
    return { difference: Number(r?.difference ?? 0), wrongBalances: r?.wrongBalances ?? 0 };
  }

  // ── reopen requests ──

  reopenRequests(q: ReopenQuery) {
    return this.db.accReopenRequest.findMany({
      where: { status: q.status, period: q.period },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }

  reopenRequest(id: string) {
    return this.db.accReopenRequest.findUnique({ where: { id } });
  }

  async lockReopen(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "acc_reopen_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.accReopenRequest.findUnique({ where: { id } });
  }

  createReopen(tx: Tx, data: Prisma.AccReopenRequestCreateInput) {
    return tx.accReopenRequest.create({ data });
  }

  updateReopen(tx: Tx, id: string, data: Prisma.AccReopenRequestUpdateInput) {
    return tx.accReopenRequest.update({
      where: { id },
      data: { ...data, version: { increment: 1 } },
    });
  }

  /** A rebuild opens every month, so nothing is left to reopen. */
  closePendingReopens(tx: Tx, note: string) {
    return tx.accReopenRequest.updateMany({
      where: { status: 'PENDING' },
      data: {
        status: 'REJECTED',
        decisionNote: note,
        decidedAt: new Date(),
        version: { increment: 1 },
      },
    });
  }

  pendingReopens(): Promise<number> {
    return this.db.accReopenRequest.count({ where: { status: 'PENDING' } });
  }

  journalCount(tx: Tx): Promise<number> {
    return tx.accJournal.count();
  }
}
