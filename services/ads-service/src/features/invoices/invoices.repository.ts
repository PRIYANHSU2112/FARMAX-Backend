import type { Paginated } from '@farmx/common/types';
import { type Tx, cursorArgs, toPage, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type { Prisma } from '@farmx/database/client';

const INVOICE = {
  id: true,
  number: true,
  kind: true,
  fy: true,
  advertiserId: true,
  bookingId: true,
  invoiceId: true,
  paymentId: true,
  adjustmentId: true,
  issuedAt: true,
  buyer: true,
  placeOfSupply: true,
  sellerStateCode: true,
  sac: true,
  lines: true,
  subtotalPaise: true,
  discountPaise: true,
  taxablePaise: true,
  cgstPaise: true,
  sgstPaise: true,
  igstPaise: true,
  totalPaise: true,
  advanceTaxPaise: true,
  creditedPaise: true,
  reason: true,
  createdBy: true,
} as const;

export type InvoiceRow = Prisma.AdInvoiceGetPayload<{ select: typeof INVOICE }>;

/** ad_invoices (immutable but `creditedPaise`, DB trigger) + gapless ad_invoice_sequences. */
export class InvoicesRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  /**
   * Next number of a series in a financial year. The sequence row stays locked until commit, so
   * a rolled-back issue gives its number back: no gaps.
   */
  async nextNumber(tx: Tx, series: string, fy: string): Promise<number> {
    const rows = await tx.$queryRaw<{ n: number }[]>`
      INSERT INTO "ad_invoice_sequences" ("series", "fy", "next") VALUES (${series}, ${fy}, 2)
      ON CONFLICT ("series", "fy") DO UPDATE SET "next" = "ad_invoice_sequences"."next" + 1
      RETURNING "next" - 1 AS "n"`;
    const n = rows[0]?.n;
    if (n === undefined) throw new Error('invoice sequence returned nothing');
    return n;
  }

  create(tx: Tx, data: Prisma.AdInvoiceUncheckedCreateInput): Promise<InvoiceRow> {
    return tx.adInvoice.create({ data, select: INVOICE });
  }

  /** Locks the invoice a credit note lowers (two credit notes never over-credit it). */
  async lock(tx: Tx, id: string): Promise<InvoiceRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "ad_invoices" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.adInvoice.findUnique({ where: { id }, select: INVOICE });
  }

  async addCredited(tx: Tx, id: string, amountPaise: bigint): Promise<void> {
    await tx.adInvoice.update({
      where: { id },
      data: { creditedPaise: { increment: amountPaise } },
    });
  }

  /** What the credit notes of an invoice already took back, part by part. */
  async creditedParts(tx: Tx, invoiceId: string) {
    const sum = await tx.adInvoice.aggregate({
      where: { invoiceId, kind: 'CREDIT_NOTE' },
      _sum: {
        taxablePaise: true,
        cgstPaise: true,
        sgstPaise: true,
        igstPaise: true,
        advanceTaxPaise: true,
      },
    });
    return {
      taxablePaise: sum._sum.taxablePaise ?? 0n,
      cgstPaise: sum._sum.cgstPaise ?? 0n,
      sgstPaise: sum._sum.sgstPaise ?? 0n,
      igstPaise: sum._sum.igstPaise ?? 0n,
      advanceTaxPaise: sum._sum.advanceTaxPaise ?? 0n,
    };
  }

  find(id: string): Promise<InvoiceRow | null> {
    return withPrismaErrors(() => this.db.adInvoice.findUnique({ where: { id }, select: INVOICE }));
  }

  /** Issue-time range (GST register), newest first; `advertiserId` narrows to one buyer. */
  async list(query: {
    from: Date;
    to: Date;
    kind?: InvoiceRow['kind'];
    advertiserId?: string;
    bookingId?: string;
    cursor?: string;
    limit: number;
  }): Promise<Paginated<InvoiceRow>> {
    const rows = await withPrismaErrors(() =>
      this.db.adInvoice.findMany({
        where: {
          issuedAt: { gte: query.from, lt: query.to },
          ...(query.kind === undefined ? {} : { kind: query.kind }),
          ...(query.advertiserId === undefined ? {} : { advertiserId: query.advertiserId }),
          ...(query.bookingId === undefined ? {} : { bookingId: query.bookingId }),
        },
        select: INVOICE,
        orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
        ...cursorArgs(query),
      }),
    );
    return toPage(rows, query.limit);
  }

  /** Documents of one booking (vendor + admin booking detail), oldest first. */
  ofBooking(bookingId: string): Promise<InvoiceRow[]> {
    return withPrismaErrors(() =>
      this.db.adInvoice.findMany({
        where: { bookingId },
        select: INVOICE,
        orderBy: { issuedAt: 'asc' },
        take: 100,
      }),
    );
  }

  /** GST register rows in issue order, after a keyset (issuedAt, id); index issuedAt, kind. */
  register(from: Date, to: Date, after: { issuedAt: Date; id: string } | null, take: number) {
    return withPrismaErrors(() =>
      this.db.adInvoice.findMany({
        where: {
          issuedAt: { gte: from, lt: to },
          ...(after === null
            ? {}
            : {
                OR: [
                  { issuedAt: { gt: after.issuedAt } },
                  { issuedAt: after.issuedAt, id: { gt: after.id } },
                ],
              }),
        },
        select: INVOICE,
        orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
        take,
      }),
    );
  }

  /**
   * Credit notes issued in [from, to), net of GST: all of them, and those of money requests
   * (`ADJ-…` reason: credits on delivered days, so they lower recognised revenue).
   */
  async creditTotals(from: Date, to: Date): Promise<{ allPaise: bigint; requestsPaise: bigint }> {
    const rows = await withPrismaErrors(
      () => this.db.$queryRaw<{ allPaise: bigint; requestsPaise: bigint }[]>`
      SELECT coalesce(sum("taxablePaise"), 0)::bigint AS "allPaise",
             coalesce(sum("taxablePaise") FILTER (WHERE "reason" LIKE 'ADJ-%'), 0)::bigint AS "requestsPaise"
      FROM "ad_invoices"
      WHERE "issuedAt" >= ${from} AND "issuedAt" < ${to} AND "kind" = 'CREDIT_NOTE'`,
    );
    return rows[0] ?? { allPaise: 0n, requestsPaise: 0n };
  }

  numbers(ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return withPrismaErrors(() =>
      this.db.adInvoice.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, number: true },
      }),
    );
  }
}
