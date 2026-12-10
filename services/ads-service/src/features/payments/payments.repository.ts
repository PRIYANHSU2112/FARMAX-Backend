import { type Tx, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type { Prisma } from '@farmx/database/client';

const PAYMENT = {
  id: true,
  advertiserId: true,
  kind: true,
  bookingId: true,
  bookingVersion: true,
  quote: true,
  amountPaise: true,
  bonusReservedPaise: true,
  status: true,
  gatewayPaymentId: true,
  providerOrderId: true,
  expiresAt: true,
  capturedAt: true,
  capturedPaise: true,
  failureCode: true,
  userId: true,
  version: true,
  createdAt: true,
} as const;

export type PaymentRow = Prisma.AdPaymentGetPayload<{ select: typeof PAYMENT }>;

const REFUND = {
  id: true,
  advertiserId: true,
  paymentId: true,
  bookingId: true,
  adjustmentId: true,
  invoiceId: true,
  amountPaise: true,
  reason: true,
  status: true,
  gatewayRefundId: true,
  arn: true,
  createdAt: true,
  settledAt: true,
} as const;

export type SourceRefundRow = Prisma.AdSourceRefundGetPayload<{ select: typeof REFUND }>;

/** ad_payments (one per payment-service payment) + ad_source_refunds (refunds to the card / UPI). */
export class PaymentsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  create(tx: Tx, data: Prisma.AdPaymentUncheckedCreateInput): Promise<PaymentRow> {
    return tx.adPayment.create({ data, select: PAYMENT });
  }

  find(id: string, tx: Tx | Cradle['db'] = this.db): Promise<PaymentRow | null> {
    return tx.adPayment.findUnique({ where: { id }, select: PAYMENT });
  }

  async lock(tx: Tx, id: string): Promise<PaymentRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "ad_payments" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.find(id, tx);
  }

  async update(tx: Tx | Cradle['db'], id: string, data: Prisma.AdPaymentUncheckedUpdateInput) {
    await tx.adPayment.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  /** The gateway ids, once payment-service opened the order (outside any transaction). */
  async setGateway(id: string, gatewayPaymentId: string, providerOrderId: string | null) {
    await this.db.adPayment.updateMany({
      where: { id, gatewayPaymentId: null },
      data: { gatewayPaymentId, providerOrderId },
    });
  }

  /** The open (PENDING) payment of a booking, if any (index bookingId, status). */
  pendingOfBooking(tx: Tx | Cradle['db'], bookingId: string): Promise<PaymentRow | null> {
    return tx.adPayment.findFirst({
      where: { bookingId, status: 'PENDING' },
      select: PAYMENT,
      orderBy: { createdAt: 'desc' },
    });
  }

  /** The newest payment of a booking (verify), and its captured one (credits to source). */
  latestOfBooking(bookingId: string, status?: 'CAPTURED'): Promise<PaymentRow | null> {
    return withPrismaErrors(() =>
      this.db.adPayment.findFirst({
        where: { bookingId, ...(status === undefined ? {} : { status }) },
        select: PAYMENT,
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  capturedOfBooking(tx: Tx, bookingId: string): Promise<PaymentRow | null> {
    return tx.adPayment.findFirst({
      where: { bookingId, status: 'CAPTURED' },
      select: PAYMENT,
      orderBy: { createdAt: 'desc' },
    });
  }

  /** PENDING past expiry + grace (partial index ad_payments_open_idx). */
  async dueExpired(before: Date, limit: number): Promise<string[]> {
    const rows = await this.db.adPayment.findMany({
      where: { status: 'PENDING', expiresAt: { lt: before } },
      select: { id: true },
      orderBy: { expiresAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => r.id);
  }

  /** Money still moving for an advertiser: open payments + refunds without their outcome. */
  async countOpen(tx: Tx, advertiserId: string): Promise<{ payments: number; refunds: number }> {
    const [payments, refunds] = await Promise.all([
      tx.adPayment.count({ where: { advertiserId, status: 'PENDING' } }),
      tx.adSourceRefund.count({ where: { advertiserId, status: 'REQUESTED' } }),
    ]);
    return { payments, refunds };
  }

  createRefund(tx: Tx, data: Prisma.AdSourceRefundUncheckedCreateInput): Promise<SourceRefundRow> {
    return tx.adSourceRefund.create({ data, select: REFUND });
  }

  findRefund(id: string, tx: Tx | Cradle['db'] = this.db): Promise<SourceRefundRow | null> {
    return tx.adSourceRefund.findUnique({ where: { id }, select: REFUND });
  }

  async lockRefund(tx: Tx, id: string): Promise<SourceRefundRow | null> {
    await tx.$queryRaw`SELECT 1 FROM "ad_source_refunds" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return this.findRefund(id, tx);
  }

  async updateRefund(tx: Tx, id: string, data: Prisma.AdSourceRefundUncheckedUpdateInput) {
    await tx.adSourceRefund.update({ where: { id }, data });
  }

  /**
   * Refused for good, wallet fallback not done yet: REQUESTED with an outcome time
   * (partial index ad_source_refunds_open_idx on REQUESTED).
   */
  async awaitingFallback(limit: number): Promise<string[]> {
    const rows = await this.db.adSourceRefund.findMany({
      where: { status: 'REQUESTED', settledAt: { not: null } },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => r.id);
  }

  /** Source refunds of a booking (booking detail). */
  refundsOfBooking(bookingId: string): Promise<SourceRefundRow[]> {
    return withPrismaErrors(() =>
      this.db.adSourceRefund.findMany({
        where: { bookingId },
        select: REFUND,
        orderBy: { createdAt: 'asc' },
        take: 50,
      }),
    );
  }

  paymentsOfBooking(bookingId: string): Promise<PaymentRow[]> {
    return withPrismaErrors(() =>
      this.db.adPayment.findMany({
        where: { bookingId },
        select: PAYMENT,
        orderBy: { createdAt: 'asc' },
        take: 50,
      }),
    );
  }
}
