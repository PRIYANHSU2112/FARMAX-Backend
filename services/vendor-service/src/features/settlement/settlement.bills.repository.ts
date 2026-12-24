import { FEED_ORDER, type FeedPosition, feedWhere } from '@farmx/common/feeds';
import { type Tx, cursorArgs } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Page, TaxInvoiceRow } from './settlement.repository.js';

export type BillRow = Prisma.VndBillGetPayload<object>;

/** Units put on a bill: signed (a return takes away), value before GST. */
export interface BillUnits {
  units: number;
  valuePaise: bigint;
  gstPaise: bigint;
}
export interface BillLine extends BillUnits {
  billId: string;
  variantId: string | null;
  sku: string | null;
  productName: string | null;
  hsnCode: string | null;
  gstBps: number;
}
/** What FarmX owes one vendor by this service's own records. */
export interface BalanceRow {
  vendorId: string;
  /** Goods that left and are not delivered yet. */
  notDuePaise: bigint;
  duePaise: bigint;
  /** Part of it: the GST that waits for the vendor's matching invoice. */
  gstHeldPaise: bigint;
}
export interface PositionRow {
  vendorId: string;
  delivered: bigint;
  returns: bigint;
  fees: bigint;
  tds: bigint;
  gstHeld: bigint;
  gstReleased: bigint;
  gstWaiting: bigint;
  openRuns: number;
  hasAccount: boolean;
  bankChange: boolean;
}

/** D-84: daily vendor bills, the GST they release, what each vendor gets now, and the accounting feeds. */
export class SettlementBillsRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  // ── bills ──

  /** Adds units to a bill whose day is still open; null when there is none. */
  async add(tx: Tx, where: Prisma.VndBillWhereInput, u: BillUnits): Promise<string | null> {
    const rows = await tx.vndBill.updateManyAndReturn({
      where: { ...where, status: 'OPEN' },
      data: {
        units: { increment: u.units },
        valuePaise: { increment: u.valuePaise },
        gstPaise: { increment: u.gstPaise },
        version: { increment: 1 },
      },
      select: { id: true },
    });
    return rows[0]?.id ?? null;
  }

  /** The first units of a day open its bill (two at the same moment share one); null = that bill is closed. */
  async open(
    tx: Tx,
    billNo: string,
    b: { vendorId: string; buyerGstin: string; billDate: string; kind: string } & BillUnits,
  ): Promise<string | null> {
    const [r] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "vendor_bills" AS b ("id", "billNo", "vendorId", "buyerGstin", "billDate", "kind", "units", "valuePaise", "gstPaise", "updatedAt")
      VALUES (${uuidv7()}::uuid, ${billNo}, ${b.vendorId}::uuid, ${b.buyerGstin}, ${b.billDate}::date, ${b.kind}, ${b.units}, ${b.valuePaise}, ${b.gstPaise}, now())
      ON CONFLICT ("vendorId", "buyerGstin", "billDate", "kind") DO UPDATE
        SET "units" = b."units" + EXCLUDED."units", "valuePaise" = b."valuePaise" + EXCLUDED."valuePaise",
            "gstPaise" = b."gstPaise" + EXCLUDED."gstPaise", "version" = b."version" + 1, "updatedAt" = now()
        WHERE b."status" = 'OPEN'
      RETURNING b."id"`;
    return r?.id ?? null;
  }

  list(
    f: { vendorId?: string; status?: string; kind?: string; from?: Date; to?: Date },
    p: Page,
  ): Promise<BillRow[]> {
    return this.db.vndBill.findMany({
      where: {
        ...(f.vendorId === undefined ? {} : { vendorId: f.vendorId }),
        ...(f.status === undefined ? {} : { status: f.status }),
        ...(f.kind === undefined ? {} : { kind: f.kind }),
        ...(f.from === undefined && f.to === undefined
          ? {}
          : { billDate: { gte: f.from, lte: f.to } }),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(p),
    });
  }

  bill(id: string, tx?: Tx) {
    return (tx ?? this.db).vndBill.findUnique({ where: { id } });
  }

  billNos(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return this.db.vndBill.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, billNo: true },
    });
  }

  /** What is on these bills, per product and GST rate. */
  lines(billIds: readonly string[]) {
    return this.db.$queryRaw<BillLine[]>`
      SELECT "billId", "variantId", "basisSnapshot"->'facts'->>'sku' AS "sku", "basisSnapshot"->'facts'->>'productName' AS "productName",
        "basisSnapshot"->'facts'->>'hsnCode' AS "hsnCode", COALESCE(("basisSnapshot"->>'gstBps')::int, 0) AS "gstBps",
        sum(CASE WHEN "kind" = 'REVERSAL' THEN -"qty" ELSE "qty" END)::int AS "units",
        sum("grossPaise" - "commissionPaise")::bigint AS "valuePaise", sum("gstPaise")::bigint AS "gstPaise"
      FROM "vendor_payables" WHERE "billId" = ANY(${[...billIds]}::uuid[])
      GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1, 3, 6`;
  }

  /** The tax invoices sent for a bill, newest first (sent back and replaced ones too). */
  invoicesOf(bill: Pick<BillRow, 'id' | 'vendorId'>): Promise<TaxInvoiceRow[]> {
    return this.db.vndTaxInvoice.findMany({
      where: { vendorId: bill.vendorId, billIds: { has: bill.id } },
      orderBy: { id: 'desc' },
      take: 20,
    });
  }

  /** Bills of a vendor, locked (id order), as an invoice is checked against them. */
  async lockBills(tx: Tx, vendorId: string, ids: readonly string[]): Promise<BillRow[]> {
    await tx.$queryRaw`SELECT 1 FROM "vendor_bills" WHERE "id" = ANY(${[...ids]}::uuid[]) ORDER BY "id" FOR UPDATE`;
    return tx.vndBill.findMany({
      where: { id: { in: [...ids] }, vendorId },
      orderBy: { billDate: 'asc' },
    });
  }

  async setBills(
    tx: Tx,
    where: Prisma.VndBillWhereInput,
    data: Pick<BillRow, 'status' | 'invoiceId' | 'settledAt'>,
  ): Promise<void> {
    await tx.vndBill.updateMany({ where, data: { ...data, version: { increment: 1 } } });
  }

  /** Vendors with a bill of an earlier day that is still open. */
  async vendorsToClose(today: Date): Promise<string[]> {
    const rows = await this.db.vndBill.findMany({
      where: { status: 'OPEN', billDate: { lt: today } },
      distinct: ['vendorId'],
      select: { vendorId: true },
    });
    return rows.map((r) => r.vendorId);
  }

  /** The day is over: the bills wait for the vendor's invoice; one that nets to nothing needs none. */
  closeDays(tx: Tx, vendorId: string, today: string): Promise<BillRow[]> {
    return tx.$queryRaw<BillRow[]>`
      UPDATE "vendor_bills" SET "version" = "version" + 1, "updatedAt" = now(),
        "settledAt" = CASE WHEN "units" = 0 AND "valuePaise" = 0 AND "gstPaise" = 0 THEN now() END,
        "status" = CASE WHEN "units" = 0 AND "valuePaise" = 0 AND "gstPaise" = 0 THEN 'MATCHED' ELSE 'WAITING' END
      WHERE "vendorId" = ${vendorId}::uuid AND "status" = 'OPEN' AND "billDate" < ${today}::date
      RETURNING *`;
  }

  /** Invoices of a vendor that did not match and are still open: the same number, or for one of these bills. */
  openInvoices(tx: Tx, vendorId: string, number: string, billIds: readonly string[]) {
    return tx.vndTaxInvoice.findMany({
      where: {
        vendorId,
        status: 'MISMATCH',
        OR: [{ number }, { billIds: { hasSome: [...billIds] } }],
      },
    });
  }

  /**
   * The GST of these bills may be paid now: their sales, and every return of those sales (the vendor
   * keeps the GST of nothing that came back). The rows are locked first, so a sale being split or
   * returned at this moment is seen with all its parts by the updates after it.
   */
  async releaseGst(tx: Tx, billIds: readonly string[]): Promise<void> {
    const sales = Prisma.sql`"billId" = ANY(${[...billIds]}::uuid[]) AND "kind" <> 'REVERSAL'`;
    const release = Prisma.sql`UPDATE "vendor_payables" SET "gstReleasedAt" = now(), "version" = "version" + 1, "updatedAt" = now()
      WHERE "gstReleasedAt" IS NULL AND "status" <> 'CLOSED'`;
    await tx.$queryRaw`SELECT 1 FROM "vendor_payables" WHERE ${sales} ORDER BY "id" FOR UPDATE`;
    await tx.$executeRaw`${release} AND ${sales}`;
    await tx.$executeRaw`${release} AND "kind" = 'REVERSAL'
      AND "reversesTitleId" IN (SELECT "titleEventId" FROM "vendor_payables" WHERE ${sales})`;
  }

  // ── what each vendor gets now ──

  /** Unpaid money per vendor (due goods, open runs), in vendor order. */
  positions(after: string | undefined, limit: number, vendorId?: string) {
    const from = vendorId ?? after ?? '00000000-0000-0000-0000-000000000000';
    const page =
      vendorId === undefined
        ? Prisma.sql`"vendorId" > ${from}::uuid`
        : Prisma.sql`"vendorId" = ${from}::uuid`;
    return this.db.$queryRaw<PositionRow[]>`
      WITH p AS (
        SELECT "vendorId",
          COALESCE(sum("amountPaise") FILTER (WHERE "kind" <> 'REVERSAL'), 0) AS "delivered",
          COALESCE(-sum("amountPaise") FILTER (WHERE "kind" = 'REVERSAL'), 0) AS "returns",
          COALESCE(sum("gstPaise") FILTER (WHERE "billId" IS NOT NULL AND ("gstReleasedAt" IS NULL OR ("status" = 'IN_RUN' AND "gstRunId" IS NULL))), 0) AS "gstHeld"
        FROM "vendor_payables"
        WHERE (("status" = 'ACCRUED' AND "dueAt" IS NOT NULL) OR "status" = 'IN_RUN') AND ${page} GROUP BY 1
      ), g AS (
        SELECT "vendorId",
          COALESCE(sum("gstPaise") FILTER (WHERE "gstReleasedAt" IS NOT NULL), 0) AS "released",
          COALESCE(sum("gstPaise") FILTER (WHERE "gstReleasedAt" IS NULL), 0) AS "waiting"
        FROM "vendor_payables"
        WHERE "billId" IS NOT NULL AND "gstRunId" IS NULL AND "gstPaise" <> 0 AND "status" <> 'CLOSED' AND "status" = 'SETTLED' AND ${page}
        GROUP BY 1
      ), d AS (
        SELECT "vendorId", sum("amountPaise") AS "fees" FROM "vendor_deductions" WHERE "status" = 'APPROVED' AND ${page} GROUP BY 1
      ), r AS (
        SELECT "vendorId", sum("deductionsPaise") AS "fees", sum("tdsPaise") AS "tds", sum("gstReleasedPaise") AS "released", count(*)::int AS "runs"
        FROM "vendor_runs" WHERE "status" IN ('DRAFT', 'PENDING_APPROVAL', 'PENDING_DUAL', 'APPROVED', 'ON_HOLD') AND ${page} GROUP BY 1
      ), v AS (
        SELECT "vendorId" FROM p UNION SELECT "vendorId" FROM g UNION SELECT "vendorId" FROM d UNION SELECT "vendorId" FROM r
        ORDER BY 1 LIMIT ${limit + 1}
      )
      SELECT v."vendorId", COALESCE(p."delivered", 0)::bigint AS "delivered", COALESCE(p."returns", 0)::bigint AS "returns",
        (COALESCE(d."fees", 0) + COALESCE(r."fees", 0))::bigint AS "fees", COALESCE(r."tds", 0)::bigint AS "tds",
        COALESCE(p."gstHeld", 0)::bigint AS "gstHeld", (COALESCE(g."released", 0) + COALESCE(r."released", 0))::bigint AS "gstReleased",
        COALESCE(g."waiting", 0)::bigint AS "gstWaiting", COALESCE(r."runs", 0) AS "openRuns",
        EXISTS (SELECT 1 FROM "vendor_payees" a WHERE a."vendorId" = v."vendorId") AS "hasAccount",
        EXISTS (SELECT 1 FROM "vendor_payee_changes" c WHERE c."vendorId" = v."vendorId" AND c."status" = 'PENDING') AS "bankChange"
      FROM v LEFT JOIN p USING ("vendorId") LEFT JOIN g USING ("vendorId") LEFT JOIN d USING ("vendorId") LEFT JOIN r USING ("vendorId")
      ORDER BY 1`;
  }

  /**
   * What the books must show for every vendor: unpaid goods, GST of paid goods still held or in an
   * open run, less approved charges. A run whose payment came back is open again, but the TDS taken
   * at its first payment stays taken.
   */
  balances(): Promise<BalanceRow[]> {
    return this.db.$queryRaw<BalanceRow[]>`
      WITH parts AS (
        SELECT "vendorId",
          CASE WHEN "kind" = 'TRANSFER' AND "dueAt" IS NULL THEN "amountPaise" - COALESCE("tdsPaise", 0) ELSE 0 END AS "undue",
          CASE WHEN "kind" = 'TRANSFER' AND "dueAt" IS NULL THEN 0 ELSE "amountPaise" - COALESCE("tdsPaise", 0) END AS "due",
          CASE WHEN "billId" IS NOT NULL AND "gstReleasedAt" IS NULL AND NOT ("kind" = 'TRANSFER' AND "dueAt" IS NULL) THEN "gstPaise" ELSE 0 END AS "held"
        FROM "vendor_payables" WHERE "status" IN ('ACCRUED', 'ON_HOLD', 'IN_RUN')
        UNION ALL
        SELECT "vendorId", 0, "gstPaise", CASE WHEN "gstReleasedAt" IS NULL THEN "gstPaise" ELSE 0 END
        FROM "vendor_payables"
        WHERE "billId" IS NOT NULL AND "gstRunId" IS NULL AND "gstPaise" <> 0 AND "status" <> 'CLOSED' AND "status" = 'SETTLED'
        UNION ALL
        SELECT r."vendorId", 0, r."gstReleasedPaise" - r."deductionsPaise" - CASE
          WHEN EXISTS (SELECT 1 FROM "vendor_payments" y WHERE y."runId" = r."id") THEN r."tdsPaise"
            - COALESCE((SELECT sum(x."tdsPaise") FROM "vendor_payables" x WHERE x."runId" = r."id"), 0)
          ELSE 0 END, 0
        FROM "vendor_runs" r WHERE r."status" IN ('DRAFT', 'PENDING_APPROVAL', 'PENDING_DUAL', 'APPROVED', 'ON_HOLD')
        UNION ALL
        SELECT "vendorId", 0, -"amountPaise", 0 FROM "vendor_deductions" WHERE "status" = 'APPROVED'
      )
      SELECT "vendorId", sum("undue")::bigint AS "notDuePaise", sum("due")::bigint AS "duePaise", sum("held")::bigint AS "gstHeldPaise"
      FROM parts GROUP BY 1 HAVING sum("undue") <> 0 OR sum("due") <> 0 OR sum("held") <> 0 ORDER BY 1`;
  }

  // ── accounting-service feeds (change order) ──

  async billFeed(after: FeedPosition, limit: number) {
    const rows = await this.db.vndBill.findMany({
      where: feedWhere(after),
      orderBy: FEED_ORDER,
      take: limit,
    });
    const [invoices, lines] = await Promise.all([
      this.db.vndTaxInvoice.findMany({
        where: { id: { in: rows.flatMap((r) => r.invoiceId ?? []) } },
        select: { id: true, number: true, invoiceDate: true, status: true, amountPaise: true },
      }),
      this.lines(rows.map((r) => r.id)),
    ]);
    const by = new Map(invoices.map((i) => [i.id, i]));
    return rows.map((r) => ({
      ...r,
      invoice: by.get(r.invoiceId ?? '') ?? null,
      lines: lines.filter((l) => l.billId === r.id),
    }));
  }

  /** The bill a purchase entry of the books belongs to: by allocation, payable or title event. */
  async billOf(f: { sourceId?: string; id?: string; titleEventId?: string }) {
    const p = await this.db.vndPayable.findFirst({
      where: { ...f, billId: { not: null } },
      select: { billId: true },
    });
    return { billId: p?.billId ?? null };
  }

  /** Purchases older than a day and still not paid, per vendor (180-day rule for input GST). */
  unpaidSince(before: Date) {
    return this.db.$queryRaw<
      { vendorId: string; since: Date; amountPaise: bigint; payables: number }[]
    >`
      SELECT "vendorId", min("occurredAt") AS "since", sum("amountPaise")::bigint AS "amountPaise", count(*)::int AS "payables"
      FROM "vendor_payables"
      WHERE "occurredAt" < ${before} AND "kind" <> 'REVERSAL' AND "status" IN ('ACCRUED', 'ON_HOLD', 'IN_RUN')
      GROUP BY 1 ORDER BY 2 LIMIT 200`;
  }

  /** Runs with their payments, the ones the bank returned, and the TDS not already taken at dispatch. */
  async runFeed(after: FeedPosition, limit: number) {
    const rows = await this.db.vndRun.findMany({
      where: feedWhere(after),
      orderBy: FEED_ORDER,
      take: limit,
    });
    const runId = { in: rows.map((r) => r.id) };
    const [payments, returns, atDispatch] = await Promise.all([
      this.db.vndPayment.findMany({ where: { runId }, orderBy: { attempt: 'asc' } }),
      this.db.vndPaymentReturn.findMany({ where: { runId, status: 'APPROVED' } }),
      this.db.vndPayable.groupBy({
        by: ['runId'],
        where: { runId, tdsPaise: { not: null } },
        _sum: { tdsPaise: true },
      }),
    ]);
    const taken = new Map(atDispatch.map((t) => [t.runId, t._sum.tdsPaise ?? 0n]));
    return rows.map((r) => ({
      ...r,
      tdsAtPaymentPaise: r.tdsPaise - (taken.get(r.id) ?? 0n),
      payments: payments
        .filter((p) => p.runId === r.id)
        .map((p) => ({
          id: p.id,
          attempt: p.attempt,
          utr: p.utr,
          paidAt: p.paidAt,
          amountPaise: p.amountPaise,
          last4: p.last4,
        })),
      returns: returns
        .filter((x) => x.runId === r.id)
        .map((x) => ({
          id: x.id,
          returnNo: x.returnNo,
          paymentId: x.paymentId,
          returnedAt: x.returnedAt,
          reference: x.reference,
          amountPaise: x.amountPaise,
        })),
    }));
  }

  /** Approved money taken off vendors (applied by a run or not yet). */
  deductionFeed(after: FeedPosition, limit: number) {
    return this.db.vndDeduction.findMany({
      where: { AND: [feedWhere(after), { status: { in: ['APPROVED', 'APPLIED'] } }] },
      orderBy: FEED_ORDER,
      take: limit,
    });
  }
}
