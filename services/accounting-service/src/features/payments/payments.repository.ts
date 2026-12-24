import { type Tx, cursorArgs } from '@farmx/database';
import { type AccPayment, Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { DocumentType } from '../documents/index.js';

export type PaymentRow = AccPayment;

type Files = 'proof' | 'returnProof';
/** What one step of a payment changes. */
export type PaymentPatch = Partial<
  Omit<PaymentRow, 'id' | 'paymentNo' | 'partyId' | 'bills' | 'amountPaise' | 'version' | Files>
> &
  Partial<Record<Files, object | null>>;

export interface PaymentQuery {
  status?: string;
  partyId?: string;
  /** Payment number or UTR. */
  q?: string;
  cursor?: string;
  limit: number;
}

/** Only place that touches `acc_payments` (one report reads it: `AccountsRepository.providers`). */
export class PaymentsRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  list(q: PaymentQuery) {
    return this.deps.db.accPayment.findMany({
      where: {
        status: q.status,
        partyId: q.partyId,
        ...(q.q === undefined
          ? {}
          : {
              OR: [{ paymentNo: { startsWith: q.q.toUpperCase() } }, { utr: q.q.toUpperCase() }],
            }),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }

  get(id: string) {
    return this.deps.db.accPayment.findUnique({ where: { id } });
  }

  async lock(tx: Tx, id: string) {
    await tx.$queryRaw`SELECT 1 FROM "acc_payments" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return tx.accPayment.findUnique({ where: { id } });
  }

  create(
    tx: Tx,
    data: Pick<PaymentRow, 'paymentNo' | 'partyId' | 'amountPaise' | 'note' | 'makerId'> & {
      bills: object[];
    },
  ) {
    return tx.accPayment.create({
      data,
    });
  }

  update(tx: Tx, id: string, { proof, returnProof, ...data }: PaymentPatch) {
    const json = (v: object | null | undefined) =>
      v === null ? Prisma.DbNull : (v as Prisma.InputJsonValue | undefined);
    return tx.accPayment.update({
      where: { id },
      data: {
        ...data,
        proof: json(proof),
        returnProof: json(returnProof),
        version: { increment: 1 },
      },
    });
  }

  /** In payments nobody made at the bank yet, per kind of bill and party. */
  async onTheWay(): Promise<{ type: DocumentType; partyId: string; paise: number }[]> {
    const rows = await this.deps.db.$queryRaw<
      { type: DocumentType; partyId: string; paise: string }[]
    >`
      SELECT b->>'type' AS "type", p."partyId", SUM((b->>'amountPaise')::bigint)::text AS "paise"
      FROM "acc_payments" p CROSS JOIN LATERAL jsonb_array_elements(p."bills") b
      WHERE p."status" IN ('PENDING_APPROVAL', 'APPROVED') GROUP BY 1, 2`;
    return rows.map((r) => ({ ...r, paise: Number(r.paise) }));
  }

  /** Everything that ever left the bank (a rebuild posts it again). */
  paid(tx: Tx) {
    return tx.accPayment.findMany({
      where: { status: { in: ['PAID', 'RETURN_REPORTED', 'RETURNED'] } },
      orderBy: { paidOn: 'asc' },
    });
  }
}
