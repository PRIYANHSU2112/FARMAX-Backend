import { type Tx, cursorArgs } from '@farmx/database';
import type { AccVoucher, Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type VoucherRow = AccVoucher;

export interface CreateVoucherData {
  kind: string;
  voucherNo: string;
  entryDate: Date;
  narration: string;
  lines: unknown;
  totalPaise: bigint;
  reversesId: string | null;
  makerId: string;
}

export interface VoucherQuery {
  kind?: string;
  status?: string;
  q?: string;
  cursor?: string;
  limit: number;
}

/** Only place that touches `acc_vouchers`. */
export class VouchersRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  list(q: VoucherQuery) {
    return this.deps.db.accVoucher.findMany({
      where: {
        kind: q.kind,
        status: q.status,
        voucherNo: q.q === undefined ? undefined : { startsWith: q.q.toUpperCase() },
      },
      orderBy: { id: 'desc' },
      omit: { lines: true },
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
    return tx.accVoucher.create({ data: { ...data, lines: data.lines as Prisma.InputJsonValue } });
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

  /** The set of opening balances that is pending or approved (there is at most one). */
  activeOpening(tx: Tx) {
    return tx.accVoucher.findFirst({
      where: { kind: 'OPENING', status: { in: ['PENDING_APPROVAL', 'APPROVED'] } },
      select: { id: true, voucherNo: true, status: true },
    });
  }

  pending(f: { from?: Date; to?: Date } = {}, tx?: Tx): Promise<number> {
    return (tx ?? this.deps.db).accVoucher.count({
      where: { status: 'PENDING_APPROVAL', entryDate: { gte: f.from, lt: f.to } },
    });
  }

  settings(tx: Tx) {
    return tx.accSettings.findUniqueOrThrow({ where: { id: 1 } });
  }
}
