import type { FeedPosition } from '@farmx/common/feeds';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

interface FeedRow {
  id: string;
  updatedAt: Date;
}

/** Who the money belongs to: the vendor behind the advertiser, when it is linked to one. */
const WHO = Prisma.sql`a."id" AS "advertiserId", a."vendorId", a."legalName" AS "name", a."gstin"`;

/** The rows of a feed after a position, on the time column that never changes once it is set. */
const page = (at: Prisma.Sql, id: Prisma.Sql, after: FeedPosition, limit: number) => Prisma.sql`
  ${at} >= ${after.at} AND (${at} > ${after.at} OR ${id} > ${after.id}::uuid) ORDER BY ${at}, ${id} LIMIT ${limit}`;

/**
 * D-84: what accounting-service reads. Read-only pictures over the ads tables, in the order things
 * happened; every row may be read again.
 */
export class AccountingRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  /** Tax documents: invoices, credit notes and the vouchers of wallet money. */
  invoices(after: FeedPosition, limit: number): Promise<FeedRow[]> {
    return this.deps.db.$queryRaw`
      SELECT i."id", i."issuedAt" AS "updatedAt", i."number", i."kind"::text AS "kind", i."buyer", i."placeOfSupply",
        i."sac", i."lines", i."taxablePaise", i."cgstPaise", i."sgstPaise", i."igstPaise", i."totalPaise",
        i."advanceTaxPaise", i."reason", i."bookingId", b."bookingNo", i."invoiceId", o."number" AS "originalNo",
        -- After the end of the booking its money is income already, not an advance.
        COALESCE(i."issuedAt" > COALESCE(b."completedAt", b."cancelledAt"), false) AS "afterEnd", ${WHO}
      FROM "ad_invoices" i
      JOIN "ad_advertisers" a ON a."id" = i."advertiserId"
      LEFT JOIN "ad_bookings" b ON b."id" = i."bookingId"
      LEFT JOIN "ad_invoices" o ON o."id" = i."invoiceId"
      WHERE ${page(Prisma.sql`i."issuedAt"`, Prisma.sql`i."id"`, after, limit)}`;
  }

  /** Card and UPI money that came in, also when it had to go back. */
  payments(after: FeedPosition, limit: number): Promise<FeedRow[]> {
    return this.deps.db.$queryRaw`
      SELECT p."id", p."capturedAt" AS "updatedAt", p."gatewayPaymentId", p."kind"::text AS "kind",
        p."capturedPaise" AS "amountPaise", b."bookingNo", ${WHO}
      FROM "ad_payments" p
      JOIN "ad_advertisers" a ON a."id" = p."advertiserId"
      LEFT JOIN "ad_bookings" b ON b."id" = p."bookingId"
      WHERE p."gatewayPaymentId" IS NOT NULL
        AND ${page(Prisma.sql`p."capturedAt"`, Prisma.sql`p."id"`, after, limit)}`;
  }

  /** Money that went back to the card or UPI account it came from. */
  refunds(after: FeedPosition, limit: number): Promise<FeedRow[]> {
    return this.deps.db.$queryRaw`
      SELECT r."id", r."settledAt" AS "updatedAt", r."gatewayRefundId", r."amountPaise", r."reason",
        b."bookingNo", ${WHO}
      FROM "ad_source_refunds" r
      JOIN "ad_advertisers" a ON a."id" = r."advertiserId"
      LEFT JOIN "ad_bookings" b ON b."id" = r."bookingId"
      WHERE r."status" = 'PROCESSED' AND r."gatewayRefundId" IS NOT NULL
        AND ${page(Prisma.sql`r."settledAt"`, Prisma.sql`r."id"`, after, limit)}`;
  }

  /** Wallet money paid back by bank transfer (a handful a month: found by status, no own index). */
  payouts(after: FeedPosition, limit: number): Promise<FeedRow[]> {
    return this.deps.db.$queryRaw`
      SELECT j."id", j."paidAt" AS "updatedAt", j."adjustmentNo", j."amountPaise", j."taxPaise", j."utr", ${WHO}
      FROM "ad_adjustments" j
      JOIN "ad_advertisers" a ON a."id" = j."advertiserId"
      WHERE j."kind" = 'WALLET_REFUND' AND j."status" = 'PAID'
        AND ${page(Prisma.sql`j."paidAt"`, Prisma.sql`j."id"`, after, limit)}`;
  }

  /**
   * Paid bookings with the days that ran and, once they have ended, what is left of the money (kept on
   * a late cancellation, paise lost by dividing it over the days): that is income too.
   */
  bookings(after: FeedPosition, limit: number): Promise<FeedRow[]> {
    return this.deps.db.$queryRaw`
      SELECT s."id", s."updatedAt", s."bookingNo", s."endedAt", d."days",
        CASE WHEN s."endedAt" IS NULL THEN 0 ELSE COALESCE(n."net", 0) - d."paise" END::bigint AS "restPaise",
        s."advertiserId", s."vendorId", s."name", s."gstin"
      FROM (
        SELECT b."id", b."updatedAt", b."bookingNo", COALESCE(b."completedAt", b."cancelledAt") AS "endedAt", ${WHO}
        FROM "ad_bookings" b JOIN "ad_advertisers" a ON a."id" = b."advertiserId"
        WHERE b."paidAt" IS NOT NULL
          AND ${page(Prisma.sql`b."updatedAt"`, Prisma.sql`b."id"`, after, limit)}
      ) s
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(x."recognisedPaise"), 0) AS "paise",
          COALESCE(json_agg(json_build_object('day', x."day", 'paise', x."recognisedPaise") ORDER BY x."day"), '[]') AS "days"
        FROM "ad_booking_days" x WHERE x."bookingId" = s."id" AND x."recognisedPaise" > 0
      ) d
      LEFT JOIN LATERAL (
        SELECT SUM(CASE i."kind" WHEN 'INVOICE' THEN i."taxablePaise" ELSE -i."taxablePaise" END) AS "net"
        FROM "ad_invoices" i WHERE i."bookingId" = s."id" AND i."issuedAt" <= s."endedAt"
      ) n ON true
      ORDER BY s."updatedAt", s."id"`;
  }

  /** What each advertiser has with us now, to compare with the books (by advertiser id). */
  wallets(after: string, limit: number) {
    return this.deps.db.$queryRaw<{ advertiserId: string }[]>`
      SELECT ${WHO}, w."cashPaise", w."taxPaidPaise", w."bonusPaise",
        COALESCE((SELECT SUM(r."amountPaise") FROM "ad_source_refunds" r
          WHERE r."advertiserId" = a."id" AND r."status" = 'REQUESTED'), 0)::bigint AS "refundsPaise",
        COALESCE((SELECT SUM(j."amountPaise" - j."taxPaise") FROM "ad_adjustments" j
          WHERE j."advertiserId" = a."id" AND j."kind" = 'WALLET_REFUND' AND j."status" = 'APPROVED'), 0)::bigint AS "payoutsPaise"
      FROM "ad_wallets" w JOIN "ad_advertisers" a ON a."id" = w."advertiserId"
      WHERE w."advertiserId" > ${after}::uuid ORDER BY w."advertiserId" LIMIT ${limit}`;
  }
}
