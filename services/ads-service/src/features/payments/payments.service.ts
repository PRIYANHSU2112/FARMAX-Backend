import { ConflictError, NotFoundError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type {
  EventEnvelope,
  PaymentAdsCapturedV1,
  PaymentAdsFailedV1,
  PaymentAdsRefundedV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { type EventHandlerMap, emitAdsEvent } from '../../adapters/events.js';
import { UpstreamRefusal } from '../../adapters/internal-http.js';
import { rupees } from '../../adapters/money.js';
import type { PaymentCheckout, VerifyInput } from '../../adapters/payment-client.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { VendorActor } from '../../middleware/guards.js';
import { buyerOf } from '../invoices/index.js';
import { taxInside } from '../wallet/index.js';
import type { PaymentRow, Prisma } from './payments.repository.js';

/** Checkout window of a Razorpay payment; the seat hold is kept 2 minutes longer. */
export const PAYMENT_WINDOW_MS = 15 * 60_000;
export const PAYMENT_GRACE_MS = 2 * 60_000;
const SWEEP_BATCH = 100;

type Deps = Pick<
  Cradle,
  | 'paymentsRepository'
  | 'paymentClient'
  | 'walletService'
  | 'invoicesService'
  | 'bookingsService'
  | 'advertisersService'
  | 'placementsService'
  | 'runInTransaction'
  | 'jobsRuntime'
  | 'logger'
>;

export interface CheckoutView extends PaymentCheckout {
  /** The ads-service payment (verify with it). */
  adPaymentId: string;
}

export interface TopupView {
  id: string;
  amount: string;
  status: string;
  /** Bonus the top-up earns when captured (rate card: ≥ ₹1,00,000 → 5 %). */
  bonus: string;
  /** GST inside the amount, charged now with a receipt voucher (rate card `gstOnTopUp`), else 0. */
  gst: string;
  expiresAt: string;
  checkout: CheckoutView | null;
}

/**
 * Money in and out through payment-service (purpose ADS): Razorpay booking payments, wallet
 * top-ups, captures (also after the checkout window), failures, and refunds to the original
 * source with the wallet fallback. Every outcome is idempotent on the ad_payments status.
 */
export class PaymentsService {
  constructor(private readonly deps: Deps) {}

  // ── Booking payments (bookings feature calls these inside its transaction) ──

  pendingOfBooking(tx: Tx, bookingId: string): Promise<PaymentRow | null> {
    return this.deps.paymentsRepository.pendingOfBooking(tx, bookingId);
  }

  openBookingPayment(
    tx: Tx,
    input: {
      advertiserId: string;
      bookingId: string;
      bookingVersion: number;
      quote: Prisma.InputJsonObject;
      amountPaise: bigint;
      bonusReservedPaise: bigint;
      userId: string;
      expiresAt: Date;
    },
  ): Promise<PaymentRow> {
    return this.deps.paymentsRepository.create(tx, { ...input, kind: 'BOOKING' });
  }

  /**
   * After commit: opens (or reopens, idempotent per ad payment) the gateway order and schedules
   * the expiry check. A failure leaves the payment PENDING: the same call again resumes it.
   */
  async checkout(payment: PaymentRow): Promise<CheckoutView> {
    const res = await this.deps.paymentClient.create({
      referenceType: payment.kind === 'BOOKING' ? 'AD_BOOKING' : 'AD_TOPUP',
      referenceId: payment.id,
      userId: payment.userId,
      amountPaise: Number(payment.amountPaise),
      expiresAt: payment.expiresAt,
    });
    if (payment.gatewayPaymentId === null)
      await this.deps.paymentsRepository.setGateway(payment.id, res.paymentId, res.providerOrderId);
    await this.deps.jobsRuntime.schedule(
      { name: 'payment-expire', data: { paymentId: payment.id } },
      new Date(payment.expiresAt.getTime() + PAYMENT_GRACE_MS),
      payment.id,
    );
    return { ...res, adPaymentId: payment.id };
  }

  /**
   * The vendor's Razorpay answer: payment-service checks the signature and captures; a capture is
   * applied at once (the event later is a no-op). Returns the payment status.
   */
  async verify(advertiserId: string, adPaymentId: string, input: VerifyInput): Promise<string> {
    const payment = await this.deps.paymentsRepository.find(adPaymentId);
    if (payment?.advertiserId !== advertiserId) throw new NotFoundError('Payment');
    if (payment.gatewayPaymentId === null)
      throw new ConflictError('This payment was not opened yet; pay again', {
        details: { reason: 'PAYMENT_NOT_OPENED' },
      });
    const state = await this.deps.paymentClient
      .verify(payment.gatewayPaymentId, payment.userId, input)
      .catch((err: unknown) => {
        throw err instanceof UpstreamRefusal ? err.toAppError() : err;
      });
    if (state.status === 'CAPTURED')
      await this.deps.runInTransaction((tx) =>
        this.onCaptured(tx, adPaymentId, state.capturedPaise, payment.gatewayPaymentId, 'verify'),
      );
    return state.status;
  }

  /** Dev / test only (mock provider): what Razorpay's handler would post back. */
  async mockPay(vendor: VendorActor, adPaymentId: string, outcome: 'succeed' | 'fail') {
    const payment = await this.deps.paymentsRepository.find(adPaymentId);
    if (payment?.advertiserId !== vendor.advertiserId || payment.gatewayPaymentId === null)
      throw new NotFoundError('Payment');
    return this.deps.paymentClient
      .mockPay(payment.gatewayPaymentId, payment.userId, outcome)
      .catch((err: unknown) => {
        throw err instanceof UpstreamRefusal ? err.toAppError() : err;
      });
  }

  // ── Top-ups ──

  async startTopup(vendor: VendorActor, amountPaise: bigint): Promise<TopupView> {
    const payment = await this.deps.runInTransaction(async (tx) => {
      await this.deps.advertisersService.lockActive(tx, vendor.advertiserId);
      const wallet = await this.deps.walletService.lock(tx, vendor.advertiserId);
      if (wallet.closedAt !== null)
        throw new ConflictError('The ad wallet is closed', {
          details: { reason: 'WALLET_CLOSED' },
        });
      return this.deps.paymentsRepository.create(tx, {
        advertiserId: vendor.advertiserId,
        kind: 'TOPUP',
        amountPaise,
        userId: vendor.userId,
        expiresAt: new Date(Date.now() + PAYMENT_WINDOW_MS),
      });
    });
    return this.topupView(payment, await this.checkout(payment));
  }

  async verifyTopup(vendor: VendorActor, id: string, input: VerifyInput): Promise<TopupView> {
    const payment = await this.deps.paymentsRepository.find(id);
    if (payment?.kind !== 'TOPUP') throw new NotFoundError('Top-up');
    await this.verify(vendor.advertiserId, id, input);
    const after = await this.deps.paymentsRepository.find(id);
    return this.topupView(after ?? payment, null);
  }

  private async topupView(p: PaymentRow, checkout: CheckoutView | null): Promise<TopupView> {
    const card = await this.deps.placementsService.cardInForce();
    return {
      id: p.id,
      amount: rupees(p.amountPaise),
      status: p.status,
      bonus: rupees(await this.topupBonus(p.amountPaise)),
      gst: rupees(card?.config.gstOnTopUp === true ? taxInside(p.amountPaise) : 0n),
      expiresAt: p.expiresAt.toISOString(),
      checkout,
    };
  }

  /** Rate card: a top-up of at least `minRupees` earns `percent` % bonus (whole rupees). */
  private async topupBonus(amountPaise: bigint): Promise<bigint> {
    const card = await this.deps.placementsService.cardInForce();
    const rule = card?.config.topUpBonus;
    if (rule === undefined || amountPaise < BigInt(rule.minRupees) * 100n) return 0n;
    return ((amountPaise * BigInt(Math.round(rule.percent * 100))) / 1_000_000n) * 100n;
  }

  // ── Outcomes (events, verify, expiry checks) ──

  eventHandlers(): EventHandlerMap {
    return {
      'payment.ads_captured.v1': (event, tx) => {
        const d = (event as EventEnvelope<string, PaymentAdsCapturedV1>).data;
        return this.onCaptured(tx, d.referenceId, d.amountPaise, d.paymentId, event.id);
      },
      'payment.ads_failed.v1': (event, tx) => {
        const d = (event as EventEnvelope<string, PaymentAdsFailedV1>).data;
        return d.final
          ? this.onFailed(tx, d.referenceId, d.errorCode ?? 'FAILED')
          : Promise.resolve();
      },
      'payment.ads_refunded.v1': (event, tx) =>
        this.onRefunded(tx, (event as EventEnvelope<string, PaymentAdsRefundedV1>).data),
    };
  }

  /**
   * A capture (once per ad payment, whenever it arrives). Top-up → wallet cash (+ bonus), unless
   * the wallet closed meanwhile. Booking → applied if the booking can still take it, else 100 %
   * back to the source. A captured amount that differs from the expected one is refunded too.
   */
  async onCaptured(
    tx: Tx,
    adPaymentId: string,
    capturedPaise: number,
    gatewayPaymentId: string | null,
    correlationId: string,
  ): Promise<void> {
    const repo = this.deps.paymentsRepository;
    const payment = await repo.lock(tx, adPaymentId);
    if (payment === null || payment.status === 'CAPTURED' || payment.status === 'RETURNED') return;
    const captured = BigInt(capturedPaise);
    const stamp = {
      capturedAt: new Date(),
      capturedPaise: captured,
      ...(payment.gatewayPaymentId === null && gatewayPaymentId !== null
        ? { gatewayPaymentId }
        : {}),
    };
    const withGateway = {
      ...payment,
      gatewayPaymentId: payment.gatewayPaymentId ?? gatewayPaymentId,
    };
    let outcome: string;
    if (captured !== payment.amountPaise) outcome = 'AMOUNT_MISMATCH';
    else if (payment.kind === 'TOPUP') outcome = await this.applyTopup(tx, payment);
    else outcome = await this.deps.bookingsService.applyPaymentCapture(tx, payment, correlationId);
    if (outcome === 'APPLIED') {
      await repo.update(tx, payment.id, { ...stamp, status: 'CAPTURED' });
      return;
    }
    await repo.update(tx, payment.id, { ...stamp, status: 'RETURNED', failureCode: outcome });
    if (payment.status === 'PENDING') await this.releaseBonus(tx, payment);
    await this.refundToSource(tx, {
      payment: withGateway,
      amountPaise: captured,
      reason: outcome,
      requestedBy: null,
      correlationId,
    });
  }

  private async applyTopup(tx: Tx, payment: PaymentRow): Promise<string> {
    const wallet = await this.deps.walletService.lock(tx, payment.advertiserId);
    if (wallet.closedAt !== null) return 'WALLET_CLOSED';
    const bonus = await this.topupBonus(payment.amountPaise);
    const card = await this.deps.placementsService.cardInForce();
    const taxPaise = card?.config.gstOnTopUp === true ? taxInside(payment.amountPaise) : 0n;
    const voucher =
      taxPaise === 0n
        ? null
        : await this.deps.invoicesService.issueVoucher(tx, {
            of: { paymentId: payment.id },
            advertiserId: payment.advertiserId,
            buyer: buyerOf(await this.deps.advertisersService.get(payment.advertiserId)),
            amountPaise: payment.amountPaise,
            taxPaise,
            createdBy: null,
          });
    await this.deps.walletService.post(tx, payment.advertiserId, [
      {
        bucket: 'CASH',
        kind: 'TOP_UP',
        amountPaise: payment.amountPaise,
        taxPaise,
        entryKey: `topup:${payment.id}`,
        paymentId: payment.id,
        invoiceId: voucher?.id ?? null,
        createdBy: payment.userId,
      },
      {
        bucket: 'BONUS',
        kind: 'BONUS',
        amountPaise: bonus,
        entryKey: `topup-bonus:${payment.id}`,
        paymentId: payment.id,
        reason: 'TOP_UP_BONUS',
        createdBy: null,
      },
    ]);
    return 'APPLIED';
  }

  /** Bonus reserved at pay start goes back when the payment fails, expires or is refunded. */
  private async releaseBonus(tx: Tx, payment: PaymentRow): Promise<void> {
    if (payment.bonusReservedPaise === 0n) return;
    await this.deps.walletService.post(tx, payment.advertiserId, [
      {
        bucket: 'BONUS',
        kind: 'RELEASE',
        amountPaise: payment.bonusReservedPaise,
        entryKey: `unreserve:${payment.id}`,
        paymentId: payment.id,
        bookingId: payment.bookingId,
        reason: 'PAYMENT_NOT_COMPLETED',
        createdBy: null,
      },
    ]);
  }

  /** Failed for good / expired: bonus back; an expired hold is released at once. */
  async onFailed(tx: Tx, adPaymentId: string, failureCode: string): Promise<void> {
    const payment = await this.deps.paymentsRepository.lock(tx, adPaymentId);
    if (payment?.status !== 'PENDING') return;
    await this.deps.paymentsRepository.update(tx, payment.id, {
      status: 'FAILED',
      failureCode: failureCode.slice(0, 60),
    });
    await this.releaseBonus(tx, payment);
    if (payment.bookingId !== null)
      await this.deps.bookingsService.releaseIfExpired(tx, payment.bookingId);
  }

  /**
   * 100 % (or the share asked) back to the card / UPI the payment came from. `sourceRef` is
   * unique, so payment-service refunds once; the outcome returns as payment.ads_refunded.v1.
   */
  async refundToSource(
    tx: Tx,
    input: {
      payment: Pick<PaymentRow, 'id' | 'advertiserId' | 'kind' | 'bookingId' | 'gatewayPaymentId'>;
      amountPaise: bigint;
      reason: string;
      requestedBy: string | null;
      correlationId: string;
      adjustmentId?: string;
      invoiceId?: string;
    },
  ): Promise<void> {
    const { payment } = input;
    if (payment.gatewayPaymentId === null) throw new Error('refund of a payment never opened');
    const refund = await this.deps.paymentsRepository.createRefund(tx, {
      id: uuidv7(),
      advertiserId: payment.advertiserId,
      paymentId: payment.id,
      bookingId: payment.bookingId,
      adjustmentId: input.adjustmentId ?? null,
      invoiceId: input.invoiceId ?? null,
      amountPaise: input.amountPaise,
      reason: input.reason.slice(0, 40),
    });
    await emitAdsEvent(
      tx,
      'ads.refund_requested.v1',
      {
        sourceRef: `ads:${refund.id}`,
        paymentId: payment.gatewayPaymentId,
        referenceType: payment.kind === 'BOOKING' ? 'AD_BOOKING' : 'AD_TOPUP',
        referenceId: payment.id,
        amountPaise: Number(input.amountPaise),
        reason: `Ad refund: ${input.reason}`.slice(0, 300),
        requestedBy: input.requestedBy,
      },
      input.correlationId,
    );
  }

  /** PROCESSED → done; FAILED → the wallet fallback runs (job now, the sweeper as the net). */
  async onRefunded(tx: Tx, data: PaymentAdsRefundedV1): Promise<void> {
    if (!data.sourceRef.startsWith('ads:')) return;
    const refund = await this.deps.paymentsRepository.lockRefund(tx, data.sourceRef.slice(4));
    if (refund?.status !== 'REQUESTED') return;
    await this.deps.paymentsRepository.updateRefund(tx, refund.id, {
      gatewayRefundId: data.refundId,
      arn: data.arn,
      settledAt: new Date(),
      ...(data.status === 'PROCESSED' ? { status: 'PROCESSED' } : {}),
    });
    if (data.status === 'FAILED')
      await this.deps.jobsRuntime.schedule(
        { name: 'refund-fallback', data: { refundId: refund.id } },
        new Date(),
        refund.id,
      );
  }

  /**
   * A refund the gateway refused: first CLOSED in payment-service (no admin retry can pay it
   * again), then the same amount to wallet cash (SOURCE_REFUND_FAILED). If payment-service says
   * it is not FAILED_FINAL any more (an admin retried), nothing happens: that retry's outcome
   * comes back as another event.
   */
  async refundFallback(refundId: string): Promise<void> {
    const refund = await this.deps.paymentsRepository.findRefund(refundId);
    if (
      refund?.status !== 'REQUESTED' ||
      refund.settledAt === null ||
      refund.gatewayRefundId === null
    )
      return;
    try {
      await this.deps.paymentClient.closeRefund(
        refund.gatewayRefundId,
        'Paid into the ad wallet (SOURCE_REFUND_FAILED)',
      );
    } catch (err) {
      if (err instanceof UpstreamRefusal && err.reason === 'NOT_FAILED') {
        this.deps.logger.info(
          { refundId },
          'refund retried in payment-service; no wallet fallback',
        );
        return;
      }
      throw err;
    }
    await this.deps.runInTransaction(async (tx) => {
      const locked = await this.deps.paymentsRepository.lockRefund(tx, refundId);
      if (locked?.status !== 'REQUESTED') return;
      await this.deps.walletService.post(tx, locked.advertiserId, [
        {
          bucket: 'CASH',
          kind: 'REFUND',
          amountPaise: locked.amountPaise,
          entryKey: `fallback:${locked.id}`,
          paymentId: locked.paymentId,
          bookingId: locked.bookingId,
          adjustmentId: locked.adjustmentId,
          invoiceId: locked.invoiceId,
          reason: 'SOURCE_REFUND_FAILED',
          createdBy: null,
        },
      ]);
      await this.deps.paymentsRepository.updateRefund(tx, locked.id, { status: 'WALLET_CREDITED' });
    });
  }

  /**
   * After a payment's window + grace: ask the gateway (lost webhook guard). Captured → applied
   * (or refunded); failed / expired → FAILED; still open → payment-service expires it and its
   * final failure event arrives (the sweeper checks again).
   */
  async expirePayment(adPaymentId: string): Promise<void> {
    const payment = await this.deps.paymentsRepository.find(adPaymentId);
    if (payment?.status !== 'PENDING') return;
    if (payment.gatewayPaymentId === null) {
      if (payment.expiresAt.getTime() + PAYMENT_GRACE_MS < Date.now())
        await this.deps.runInTransaction((tx) => this.onFailed(tx, payment.id, 'NEVER_OPENED'));
      return;
    }
    const state = await this.deps.paymentClient.liveStatus(payment.gatewayPaymentId);
    if (state.status === 'CAPTURED')
      await this.deps.runInTransaction((tx) =>
        this.onCaptured(
          tx,
          payment.id,
          state.capturedPaise,
          payment.gatewayPaymentId,
          `expire:${payment.id}`,
        ),
      );
    else if (
      state.status === 'FAILED' ||
      state.status === 'EXPIRED' ||
      state.status === 'CANCELLED'
    )
      await this.deps.runInTransaction((tx) =>
        this.onFailed(tx, payment.id, state.failureCode ?? state.status),
      );
  }

  /** Safety net (every 15 min): lost expiry checks and lost refund fallbacks. */
  async sweep(): Promise<void> {
    const repo = this.deps.paymentsRepository;
    for (const id of await repo.dueExpired(new Date(Date.now() - PAYMENT_GRACE_MS), SWEEP_BATCH))
      await this.expirePayment(id).catch((err: unknown) => {
        this.deps.logger.warn({ err, paymentId: id }, 'ad payment expiry check failed');
      });
    for (const id of await repo.awaitingFallback(SWEEP_BATCH))
      await this.refundFallback(id).catch((err: unknown) => {
        this.deps.logger.warn({ err, refundId: id }, 'ad refund fallback failed');
      });
  }

  /** Closing an advertiser needs no money moving. */
  countOpen(tx: Tx, advertiserId: string) {
    return this.deps.paymentsRepository.countOpen(tx, advertiserId);
  }

  capturedOfBooking(tx: Tx, bookingId: string) {
    return this.deps.paymentsRepository.capturedOfBooking(tx, bookingId);
  }

  latestOfBooking(bookingId: string) {
    return this.deps.paymentsRepository.latestOfBooking(bookingId);
  }

  paymentsOfBooking(bookingId: string) {
    return this.deps.paymentsRepository.paymentsOfBooking(bookingId);
  }

  refundsOfBooking(bookingId: string) {
    return this.deps.paymentsRepository.refundsOfBooking(bookingId);
  }
}
