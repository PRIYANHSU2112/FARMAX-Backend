import type { FeedPosition } from '@farmx/common/feeds';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

/** One consultation or lab booking as money: what the farmer paid, what goes back, who does the work. */
export interface ServiceRow {
  id: string;
  updatedAt: Date;
  no: string;
  farmerUserId: string;
  /** null = free with the membership. */
  paymentId: string | null;
  providerId: string | null;
  providerName: string | null;
  /** FarmX staff: no fee is owed to them. */
  inHouse: boolean;
  feePaise: bigint;
  refundPaise: bigint;
  status: string;
  /** The service was given: the consult ended, the lab report is ready. */
  done: boolean;
  /** Over, one way or the other: nothing more happens to its money. */
  closed: boolean;
  doneAt: Date | null;
}

const after = (at: Prisma.Sql, id: Prisma.Sql, p: FeedPosition) =>
  Prisma.sql`${at} >= ${p.at} AND (${at} > ${p.at} OR ${id} > ${p.id}::uuid)`;

/** D-84: what accounting-service reads (consultations and lab bookings in change order). */
export class AccountingRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  consultations(p: FeedPosition, limit: number): Promise<ServiceRow[]> {
    return this.deps.db.$queryRaw`
      SELECT c."id", c."updatedAt", c."consultNo" AS "no", c."farmerUserId",
        CASE WHEN c."memberBenefit" THEN NULL ELSE c."paymentId" END AS "paymentId",
        c."vetId" AS "providerId", v."name" AS "providerName", COALESCE(v."kind" = 'FARMX', false) AS "inHouse",
        (c."fee" * 100)::bigint AS "feePaise", (COALESCE(c."refundAmount", 0) * 100)::bigint AS "refundPaise",
        c."status"::text AS "status", c."status" = 'COMPLETED' AS "done",
        c."status" NOT IN ('HOLD', 'PENDING_PAYMENT', 'BOOKED', 'WAITING', 'ASSIGNED', 'IN_PROGRESS') AS "closed",
        COALESCE(c."endedAt", c."slotEnd", c."updatedAt") AS "doneAt"
      FROM "consultations" c LEFT JOIN "vets" v ON v."id" = c."vetId"
      WHERE (c."paymentId" IS NOT NULL OR c."memberBenefit") AND ${after(Prisma.sql`c."updatedAt"`, Prisma.sql`c."id"`, p)}
      ORDER BY c."updatedAt", c."id" LIMIT ${limit}`;
  }

  labBookings(p: FeedPosition, limit: number): Promise<ServiceRow[]> {
    return this.deps.db.$queryRaw`
      SELECT b."id", b."updatedAt", b."bookingNo" AS "no", b."farmerUserId", b."paymentId",
        b."labId" AS "providerId", b."labName" AS "providerName", false AS "inHouse",
        (b."amount" * 100)::bigint AS "feePaise", (COALESCE(b."refundAmount", 0) * 100)::bigint AS "refundPaise",
        b."status"::text AS "status", b."status" IN ('RESULT_READY', 'COMPLETED') AS "done",
        b."status" IN ('RESULT_READY', 'COMPLETED', 'DECLINED', 'PAYMENT_FAILED', 'CANCELLED') AS "closed",
        COALESCE(b."resultReadyAt", b."updatedAt") AS "doneAt"
      FROM "vet_lab_bookings" b
      WHERE b."paymentId" IS NOT NULL AND ${after(Prisma.sql`b."updatedAt"`, Prisma.sql`b."id"`, p)}
      ORDER BY b."updatedAt", b."id" LIMIT ${limit}`;
  }
}
