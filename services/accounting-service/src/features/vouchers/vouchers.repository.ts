import { type Tx, cursorArgs } from '@farmx/database';
import { type AccVoucher, Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { toDateColumn } from '../../shared/clock.js';

export type VoucherRow = AccVoucher;

export interface CreateVoucherData {
  id: string;
  kind: string;
  voucherNo: string;
  entryDate: Date;
  narration: string;
  lines: unknown;
  totalPaise: bigint;
  partyId: string | null;
  reference: string | null;
  doc: object | null;
  files: object[];
  reversesId: string | null;
  makerId: string;
}

/** A provider's fee that is booked and on no bill yet. */
export interface UnbilledService {
  id: string;
  serviceId: string;
  no: string;
  day: Date;
  text: string;
  amountPaise: bigint;
}

/** Waiting for approval or approved, and not taken back since. */
const LIVE = Prisma.sql`v."status" IN ('PENDING_APPROVAL', 'APPROVED') AND v."reversesId" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "acc_vouchers" r WHERE r."reversesId" = v."id" AND r."status" = 'APPROVED')`;
const docDay = Prisma.sql`(v."doc"->>'docDate')::date`;
/** Services a live provider bill names. */
const BILLED = Prisma.sql`SELECT v."partyId", jsonb_array_elements_text(v."doc"->'meta'->'services') AS "id"
  FROM "acc_vouchers" v WHERE v."kind" = 'PROVIDER_BILL' AND ${LIVE}`;

export interface VoucherQuery {
  kind?: string;
  status?: string;
  partyId?: string;
  /** Start of the voucher number, or the number on the supplier's bill. */
  q?: string;
  cursor?: string;
  limit: number;
}

/** Only place that touches `acc_vouchers`. The fees a bill can name stand in the register (SERVICE_FEE). */
export class VouchersRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  list(q: VoucherQuery) {
    return this.deps.db.accVoucher.findMany({
      where: {
        kind: q.kind,
        status: q.status,
        partyId: q.partyId,
        ...(q.q === undefined
          ? {}
          : {
              OR: [
                { voucherNo: { startsWith: q.q.toUpperCase() } },
                { reference: { equals: q.q, mode: 'insensitive' as const } },
              ],
            }),
      },
      orderBy: { id: 'desc' },
      omit: { lines: true, doc: true, files: true },
      ...cursorArgs(q),
    });
  }

  get(id: string) {
    return this.deps.db.accVoucher.findUnique({ where: { id } });
  }

  /** The reversal of a voucher that is pending or approved. */
  reversalOf(id: string) {
    return this.deps.db.accVoucher.findFirst({
      where: { reversesId: id, status: { in: ['PENDING_APPROVAL', 'APPROVED'] } },
      select: { id: true, voucherNo: true, status: true },
    });
  }

  async lock(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "acc_vouchers" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.accVoucher.findUnique({ where: { id } });
  }

  create(tx: Tx, data: CreateVoucherData) {
    return tx.accVoucher.create({
      data: {
        ...data,
        lines: data.lines as Prisma.InputJsonValue,
        doc: data.doc === null ? Prisma.DbNull : (data.doc as Prisma.InputJsonValue),
      },
    });
  }

  update(tx: Tx, id: string, data: Prisma.AccVoucherUpdateInput) {
    return tx.accVoucher.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  approved(tx: Tx) {
    return tx.accVoucher.findMany({
      where: { status: 'APPROVED' },
      orderBy: [{ entryDate: 'asc' }, { id: 'asc' }],
    });
  }

  // ── bills ──

  /** The bill of this party with the same number and a date in the same year, if there is one. */
  async sameNumber(
    tx: Tx,
    b: { kinds: string[]; partyId: string; reference: string; from: string; to: string },
  ): Promise<string | null> {
    const [row] = await tx.$queryRaw<{ voucherNo: string }[]>`
      SELECT v."voucherNo" FROM "acc_vouchers" v
      WHERE v."partyId" = ${b.partyId}::uuid AND v."kind" = ANY(${b.kinds})
        AND upper(v."reference") = upper(${b.reference}) AND ${LIVE}
        AND ${docDay} BETWEEN ${toDateColumn(b.from)} AND ${toDateColumn(b.to)} LIMIT 1`;
    return row?.voucherNo ?? null;
  }

  /** Fees and TDS of a provider's bills with a date in this span. */
  async providerBills(
    tx: Tx,
    partyId: string,
    from: string,
    to: string,
  ): Promise<{ valuePaise: number; tdsPaise: number }> {
    const [row] = await tx.$queryRaw<{ value: string; tds: string }[]>`
      SELECT COALESCE(SUM((v."doc"->>'taxablePaise')::bigint), 0)::text AS "value",
             COALESCE(SUM((v."doc"->'meta'->>'tdsPaise')::bigint), 0)::text AS "tds"
      FROM "acc_vouchers" v
      WHERE v."partyId" = ${partyId}::uuid AND v."kind" = 'PROVIDER_BILL' AND ${LIVE}
        AND ${docDay} BETWEEN ${toDateColumn(from)} AND ${toDateColumn(to)}`;
    return { valuePaise: Number(row?.value ?? 0), tdsPaise: Number(row?.tds ?? 0) };
  }

  /** Finished services of a provider that no bill names yet, oldest first. */
  unbilled(
    tx: Tx | undefined,
    partyId: string,
    q: { upTo?: string; after?: string; limit: number },
  ): Promise<UnbilledService[]> {
    return (tx ?? this.deps.db).$queryRaw<UnbilledService[]>`
      WITH billed AS (${BILLED} AND v."partyId" = ${partyId}::uuid)
      SELECT d."id", d."refId" AS "serviceId", d."docNo" AS "no", d."docDate" AS "day",
             d."lines"->0->>'description' AS "text", d."totalPaise" AS "amountPaise"
      FROM "acc_documents" d
      WHERE d."type" = 'SERVICE_FEE' AND d."partyId" = ${partyId}::uuid
        AND d."docDate" <= ${toDateColumn(q.upTo ?? '2099-12-31')}
        ${q.after === undefined ? Prisma.empty : Prisma.sql`AND d."id" > ${q.after}::uuid`}
        AND NOT EXISTS (SELECT 1 FROM billed b WHERE b."id" = d."refId")
      ORDER BY d."id" LIMIT ${q.limit}`;
  }

  /** Fees on no approved bill, per provider. */
  async unbilledTotals(): Promise<Map<string, number>> {
    const rows = await this.deps.db.$queryRaw<{ partyId: string; paise: string }[]>`
      WITH billed AS (${BILLED} AND v."status" = 'APPROVED')
      SELECT d."partyId", SUM(d."totalPaise")::text AS "paise" FROM "acc_documents" d
      WHERE d."type" = 'SERVICE_FEE' AND NOT EXISTS (SELECT 1 FROM billed b WHERE b."id" = d."refId")
      GROUP BY 1`;
    return new Map(rows.map((r) => [r.partyId, Number(r.paise)]));
  }

  /** Credit notes against one of our invoices, waiting or approved. */
  creditsOf(tx: Tx | undefined, invoiceId: string): Promise<{ doc: unknown }[]> {
    return (tx ?? this.deps.db).$queryRaw<{ doc: unknown }[]>`
      SELECT v."doc" FROM "acc_vouchers" v
      WHERE v."kind" = 'CREDIT_NOTE' AND v."doc"->>'originalRef' = ${invoiceId} AND ${LIVE}`;
  }

  /** The set of opening balances that is pending or approved (there is at most one). */
  activeOpening(tx?: Tx) {
    return (tx ?? this.deps.db).accVoucher.findFirst({
      where: { kind: 'OPENING', status: { in: ['PENDING_APPROVAL', 'APPROVED'] } },
      select: { id: true, voucherNo: true, status: true },
    });
  }

  pending(f: { from?: Date; to?: Date } = {}, tx?: Tx): Promise<number> {
    return (tx ?? this.deps.db).accVoucher.count({
      where: { status: 'PENDING_APPROVAL', entryDate: { gte: f.from, lt: f.to } },
    });
  }
}
