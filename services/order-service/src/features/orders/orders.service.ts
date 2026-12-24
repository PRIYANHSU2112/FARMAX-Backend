import {
  AppError,
  ConflictError,
  ErrorCode,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from '@farmx/common/errors';
import { toGstStateCode } from '@farmx/common/gst';
import type { AuthUser, Paginated } from '@farmx/common/types';
import { type Tx, isUniqueViolation } from '@farmx/database';
import { ORDER_EVENTS } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { emitOrderEvent } from '../../adapters/events.js';
import {
  type AddressSnapshot,
  type PaymentCheckout,
  type Reservation,
  UpstreamRefusal,
} from '../../adapters/internal-clients.js';
import { CHECKOUT_NS, uuidv5, uuidv7 } from '../../adapters/uuid.js';
import { requestHash } from '../../middleware/http.js';
import {
  type Invoice,
  type PricedLine,
  fromBasisPoints,
  fromPaise,
  isColdChain,
  toBasisPoints,
  toPaise,
} from '../pricing/index.js';
import type { VariantFacts } from '../projections/index.js';
import type { IssuedDocument, ShipmentRequest } from '../invoices/index.js';
import type { OrderLedgerView } from '../transactions/index.js';
import { shareOf } from './orders.cancellation.js';
import type { FreightBreakdown } from './orders.freight.js';
import { toInvoiceFacts } from './orders.invoice-facts.js';
import type { Ctx } from './orders.lifecycle.js';
import {
  type CancelInput,
  type CheckoutInput,
  type CheckoutLine,
  type OrderListQuery,
  type OrderRow,
  type OrderWithLines,
  SERVICE,
  type ShipmentStates,
  SYSTEM,
  PAID_STATUSES,
  TERMINAL,
  UNPAID_STATUSES,
} from './orders.types.js';
import {
  type OrderDetailView,
  type OrderSummaryView,
  toDetail,
  toSummary,
} from './orders.views.js';

type Deps = Pick<
  Cradle,
  | 'ordersRepository'
  | 'orderLifecycle'
  | 'runInTransaction'
  | 'cartService'
  | 'orderCancelService'
  | 'offersService'
  | 'promotionsService'
  | 'settingsService'
  | 'inventoryClient'
  | 'vetClient'
  | 'paymentClient'
  | 'walletClient'
  | 'transactionsService'
  | 'invoicesService'
  | 'addressClient'
  | 'deliveryService'
  | 'logger'
  | 'config'
>;

export interface CheckoutResult {
  order: OrderDetailView;
  /** Open the gateway checkout with this (null when nothing is payable). */
  payment: PaymentCheckout | null;
  replayed: boolean;
}

const STUCK_AFTER_MS = 2 * 60_000;
const GIVE_UP_AFTER_MS = 10 * 60_000;
const JOB_BATCH = 50;

/** Shipment states after gate-out: the invoice of such a shipment can never change. */
const LEFT_WAREHOUSE = new Set([
  'DISPATCHED',
  'OUT_FOR_DELIVERY',
  'DELIVERY_FAILED',
  'RETURNED_TO_WAREHOUSE',
  'DELIVERED',
  'FULFILLED',
]);

const refusal = (message: string, reason: string, extra: object = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });

/** D-84: what each vendor pays of a line's offers, before GST (FarmX's own offers are left out). */
const vendorDiscounts = (allocations: unknown): Record<string, string> => {
  const paise = new Map<string, number>();
  for (const a of allocations as { amount: string; vendorId?: string }[])
    if (a.vendorId !== undefined)
      paise.set(a.vendorId, (paise.get(a.vendorId) ?? 0) + toPaise(a.amount));
  return Object.fromEntries([...paise].map(([vendorId, sum]) => [vendorId, fromPaise(sum)]));
};

/**
 * Checkout + order reads (D-34…D-44). Checkout is RESUMABLE: the order row is written first (one
 * transaction: cart lock, price, offers, order + lines + status event + outbox), then reserve and
 * the payment intent run in parallel (both idempotent by order id). Any interruption is resumed by
 * a retry with the same Idempotency-Key or by the stuck-orders job.
 */
export class OrdersService {
  constructor(private readonly deps: Deps) {}

  // ── Checkout ──

  async checkout(
    user: AuthUser,
    key: string,
    input: CheckoutInput,
    ctx: Ctx,
    direct?: { lines: CheckoutLine[] },
  ): Promise<CheckoutResult> {
    const hash = requestHash(direct === undefined ? input : { ...input, lines: direct.lines });
    const earlier = await this.deps.ordersRepository.findByKey(key);
    if (earlier !== null) return this.replay(user, earlier, hash, ctx);
    // D-80: with the fee engine on, a buyer is never charged a delivery fee they did not see.
    if (this.deps.config.DELIVERY_ENGINE_ENABLED && input.expectedTotal === undefined)
      throw new ValidationError(
        [{ path: 'body.expectedTotal', message: 'is required: show the buyer the total first' }],
        'Send the total the buyer saw (expectedTotal)',
      );

    const settings = await this.deps.settingsService.current();
    // A direct order (D-63 repeat cycle) brings its own lines and never touches the cart.
    const cart =
      direct === undefined
        ? await this.deps.cartService.checkoutSnapshot(user.id)
        : { cartId: '', version: input.cartVersion, couponCode: null, lines: direct.lines };
    if (cart === null || cart.lines.length === 0) {
      const raced = await this.deps.ordersRepository.findByKey(key);
      if (raced !== null) return this.replay(user, raced, hash, ctx);
      throw new ValidationError([{ path: 'cart', message: 'is empty' }], 'Your cart is empty');
    }
    if (cart.version !== input.cartVersion) {
      // The same key may have placed its order since the check above (its checkout moved the cart).
      const raced = await this.deps.ordersRepository.findByKey(key);
      if (raced !== null) return this.replay(user, raced, hash, ctx);
      throw refusal(
        'Your cart changed after the price was checked. Review it and try again.',
        'CART_CHANGED',
        {
          quotedVersion: input.cartVersion,
          currentVersion: cart.version,
        },
      );
    }
    if (cart.lines.length > settings.maxOrderLines)
      throw new ValidationError([
        {
          path: 'cart.lines',
          message: `at most ${String(settings.maxOrderLines)} lines per order`,
        },
      ]);

    // D-80: address first: its state is the place of supply (CGST + SGST vs IGST).
    const address = await this.address(user.id, input.addressId);
    // The id an Rx cap or a counted member delivery is booked under BEFORE the order exists: from
    // the Idempotency-Key, so a retry after a crash replays the booking instead of counting twice.
    const checkoutId = uuidv5(`${user.id}:${key}`, CHECKOUT_NS);
    const priced = await this.deps.offersService.priceForCheckout(
      user,
      {
        farmId: input.farmId,
        lines: cart.lines,
        billToGst: input.billToGst,
        ...(cart.couponCode === null ? {} : { couponCode: cart.couponCode }),
      },
      { stateCode: address.stateCode, pinCode: address.pinCode },
      checkoutId,
    );
    const { result, farm, variants, member } = priced;
    this.checkSellable(cart.lines, variants, input.billToGst, farm.gstin);
    // D-72: never charge a total the buyer did not see (tier change, promotion end, membership
    // unavailable → list price). The app shows the new bill and asks again.
    if (
      input.expectedTotal !== undefined &&
      toPaise(input.expectedTotal) !== result.invoice.finalPayable
    )
      throw refusal('The total changed. Review the new bill and try again.', 'TOTAL_CHANGED', {
        expectedTotal: fromPaise(toPaise(input.expectedTotal)),
        total: fromPaise(result.invoice.finalPayable),
        membership: member.status,
      });
    if (result.invoice.delivery?.status === 'QUOTE_REQUIRED')
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        'This order needs a delivery quote; please contact us',
        422,
        { details: { reason: 'DELIVERY_QUOTE_REQUIRED' } },
      );
    if (result.couponStatus !== null && !result.couponStatus.applied)
      throw new ValidationError(
        [{ path: 'cart.couponCode', message: result.couponStatus.message ?? 'not applicable' }],
        'The coupon in your cart cannot be applied; remove it or change the cart',
      );

    const inv = result.invoice;
    if (input.paymentMethod === 'WALLET') await this.checkWallet(user.id, inv.finalPayable);
    const rxLines = (cart.lines as CheckoutLine[]).flatMap((l) =>
      l.rxId != null && l.rxItemId != null
        ? [{ variantId: l.variantId, qty: l.qty, rxId: l.rxId, rxItemId: l.rxItemId }]
        : [],
    );
    // D-80 P6: this order uses one of the member's counted free deliveries.
    const countedDelivery = inv.membership?.deliveriesLeft != null;
    const orderId = rxLines.length > 0 || countedDelivery ? checkoutId : uuidv7();
    const rxOf = new Map(rxLines.map((l) => [l.variantId, l]));
    // D-63: prescription lines are reserved against their Rx cap (#31).
    if (rxLines.length > 0)
      await this.reserveRx(orderId, input.farmId, user.id, rxLines, settings.paymentWindowMinutes);
    const lineIds = result.lines.map(() => uuidv7());
    const factsById = new Map(variants.map((v) => [v.variantId, v]));
    const now = new Date();
    const paymentDueAt = new Date(now.getTime() + settings.paymentWindowMinutes * 60_000);
    const gstBilled = input.billToGst && farm.gstin !== null;
    const freight = this.freightBreakdown(inv, result.lines, factsById, farm.category);

    try {
      if (countedDelivery) await this.useMemberDelivery(user.id, orderId);
      await this.deps.runInTransaction(async (tx) => {
        if (direct === undefined) {
          // Same lock order as every cart write: cart → items → promotions.
          const { cartId } = await this.deps.cartService.lockForCheckoutInTx(
            tx,
            user.id,
            input.cartVersion,
          );
          // A second checkout of the same cart version now fails (no double order from one cart).
          await this.deps.cartService.touchInTx(tx, cartId);
        }
        const orderNo = await this.deps.ordersRepository.nextOrderNo(tx, now);
        await this.deps.ordersRepository.create(
          tx,
          {
            id: orderId,
            orderNo,
            userId: user.id,
            farmId: farm.farmId,
            itemSubtotal: fromPaise(inv.itemSubtotal),
            discountTotal: fromPaise(
              inv.lineOfferDiscount + inv.couponDiscount + inv.autoBonusDiscount,
            ),
            taxableAmount: fromPaise(inv.taxableAmount),
            cgst: fromPaise(inv.cgst),
            sgst: fromPaise(inv.sgst),
            igst: fromPaise(inv.igst),
            freight: fromPaise(inv.freight),
            freightDiscount: fromPaise(inv.freightDiscount),
            ...(freight === null
              ? {}
              : { freightBreakdown: freight as object, freightRateVersion: freight.rateVersion }),
            grandTotal: fromPaise(inv.finalPayable),
            // The full waterfall incl. invoice.membership (tier, savings) + priority (D-72).
            priceTrace: JSON.parse(
              JSON.stringify({ ...result, memberPriority: member.priority }),
            ) as object,
            billing: {
              farmId: farm.farmId,
              farmCode: farm.farmCode,
              name: farm.name,
              gstin: gstBilled ? farm.gstin : null,
              itcEligible: gstBilled,
              // Addresses carry the 2-letter state ("AP"); tax documents need the GST code ("37").
              placeOfSupply: toGstStateCode(address.stateCode) ?? address.stateCode,
              interState: inv.interState,
            },
            deliveryAddress: { ...address },
            customerPoRef:
              input.customerPoRef === undefined ||
              input.customerPoRef === null ||
              input.customerPoRef === ''
                ? null
                : input.customerPoRef,
            couponCode: cart.couponCode,
            cartVersion: cart.version,
            paymentMethod: input.paymentMethod,
            idempotencyKey: key,
            requestHash: hash,
            placedAt: now,
            paymentDueAt,
          },
          result.lines.map((l, i) => ({
            id: lineIds[i] ?? uuidv7(),
            lineNo: i + 1,
            variantId: l.variantId,
            productId: factsById.get(l.variantId)?.productId ?? l.variantId,
            sku: l.sku,
            name: l.name,
            hsnCode: l.hsnCode,
            gstRate: fromBasisPoints(l.gstRate),
            temperatureClass: factsById.get(l.variantId)?.temperatureClass ?? 'AMB',
            qty: l.qty,
            unitPrice: fromPaise(l.unitPrice),
            lineGross: fromPaise(l.lineGross),
            lineDiscount: fromPaise(l.lineOfferDiscount + l.couponDiscount + l.autoBonusDiscount),
            taxableValue: fromPaise(l.taxableValue),
            cgst: fromPaise(l.cgst),
            sgst: fromPaise(l.sgst),
            igst: fromPaise(l.igst),
            lineTotal: fromPaise(l.lineTotal),
            allocations: l.allocations.map((a) => ({
              promotionId: a.promotionId,
              amount: fromPaise(a.amount),
              ...(a.vendorId === null ? {} : { vendorId: a.vendorId }),
            })),
            memberDiscount: fromPaise(l.memberDiscount),
            rxId: rxOf.get(l.variantId)?.rxId ?? null,
            rxItemId: rxOf.get(l.variantId)?.rxItemId ?? null,
            categoryPath: factsById.get(l.variantId)?.categoryPath ?? [],
            rxRequired: factsById.get(l.variantId)?.isPrescriptionRequired ?? false,
          })),
        );
        await this.deps.promotionsService.redeemInTx(tx, {
          orderId,
          farmId: farm.farmId,
          userId: user.id,
          redemptions: result.applied.map((a) => ({
            promotionId: a.promotionId,
            discountAmount: fromPaise(a.discount),
            items: result.lines.flatMap((l, i) =>
              l.allocations
                .filter((x) => x.promotionId === a.promotionId && x.amount > 0)
                .map((x) => ({
                  orderItemId: lineIds[i] ?? '',
                  quantity: l.qty,
                  discountAmount: fromPaise(x.amount),
                })),
            ),
          })),
        });
        await this.deps.ordersRepository.addEvents(
          tx,
          orderId,
          { type: 'CUSTOMER', id: user.id },
          [{ field: 'STATUS', from: null, to: 'PENDING_ADMIN_CONFIRMATION' }],
          { code: 'PLACED' },
        );
        await emitOrderEvent(
          tx,
          ORDER_EVENTS.placed,
          {
            orderId,
            orderNo,
            userId: user.id,
            farmId: farm.farmId,
            grandTotal: fromPaise(inv.finalPayable),
            paymentDueAt: paymentDueAt.toISOString(),
            // Warehouse operations list (D-56): who and where, no phone or street address.
            shipTo: {
              name: address.contactName,
              district: address.district,
              pinCode: address.pinCode,
            },
            // D-72: membership priority fulfilment → warehouse PRIORITY shipment.
            ...(member.priority ? { priority: 'PRIORITY' as const } : {}),
          },
          ctx.correlationId,
        );
      });
    } catch (error) {
      // Same key raced in from a double tap: the other request owns the order now. It also moved
      // the cart version, so this one may fail on the cart lock before reaching the unique key.
      const raced = await this.deps.ordersRepository.findByKey(key);
      if (raced === null) {
        if (rxLines.length > 0)
          await this.deps.vetClient.release(orderId, 'CHECKOUT_FAILED').catch((err: unknown) => {
            this.deps.logger.warn(
              { err, orderId },
              'rx reservation release failed; the sweep frees it',
            );
          });
        if (countedDelivery)
          await this.deps.walletClient.releaseDelivery(orderId).catch((err: unknown) => {
            this.deps.logger.warn(
              { err, orderId },
              'member delivery release failed; the wallet orphan job frees it',
            );
          });
        throw error;
      }
      return this.replay(user, raced, hash, ctx);
    }
    const order = await this.mustFind(orderId);
    return { ...(await this.advance(order, ctx)), replayed: false };
  }

  /**
   * D-63 internal: an order with explicit lines (an auto-repeat cycle), priced and placed exactly
   * like a checkout but without the cart. Idempotent per key (the cycle id).
   */
  async placeDirect(
    input: {
      userId: string;
      farmId: string;
      addressId: string;
      key: string;
      lines: CheckoutLine[];
      billToGst?: boolean;
      /** D-80: the total from the quote (required while the fee engine is on). */
      expectedTotal?: string;
    },
    ctx: Ctx,
  ): Promise<CheckoutResult> {
    const user = {
      id: input.userId,
      userType: 'CUSTOMER',
      roles: [],
      scope: 'full',
      sessionId: 'direct',
      jti: 'direct',
      expiresAt: 0,
    } as unknown as AuthUser;
    return this.checkout(
      user,
      `direct:${input.key}`,
      {
        farmId: input.farmId,
        addressId: input.addressId,
        cartVersion: 0,
        billToGst: input.billToGst ?? false,
        paymentMethod: 'ONLINE',
        ...(input.expectedTotal === undefined ? {} : { expectedTotal: input.expectedTotal }),
      },
      ctx,
      { lines: input.lines },
    );
  }

  /** D-79 P9: what `placeDirect` would charge for these lines (the farmer's own price; nothing is held). */
  quoteDirect(input: {
    userId: string;
    farmId: string;
    lines: { variantId: string; qty: number }[];
    /** D-80: price delivery to this address (as placeDirect will); else the farm PIN. */
    addressId?: string;
  }) {
    const user = {
      id: input.userId,
      userType: 'CUSTOMER',
      roles: [],
      scope: 'full',
      sessionId: 'direct',
      jti: 'direct',
      expiresAt: 0,
    } as unknown as AuthUser;
    return this.deps.offersService.preview(user, {
      farmId: input.farmId,
      lines: input.lines,
      billToGst: false,
      ...(input.addressId === undefined ? {} : { addressId: input.addressId }),
    });
  }

  /**
   * D-80 P6: count the member's free delivery before the order exists. Two orders racing for the last
   * one: the second is refused, and the app shows the bill without it.
   */
  private async useMemberDelivery(userId: string, orderId: string): Promise<void> {
    const use = await this.deps.walletClient.consumeDelivery(userId, orderId);
    if (!use.granted)
      throw refusal(
        'Your free member deliveries are used up. Review the new bill and try again.',
        'TOTAL_CHANGED',
        { memberDelivery: 'USED_UP' },
      );
  }

  /** D-80: the fee as quoted + what a partial-cancel refund needs + FarmX's cost (internal). */
  private freightBreakdown(
    inv: Invoice,
    lines: readonly PricedLine[],
    facts: ReadonlyMap<string, VariantFacts>,
    farmCategory: string,
  ): FreightBreakdown | null {
    const d = inv.delivery;
    if (d === undefined) return null;
    return {
      ...d,
      sac: this.deps.config.FREIGHT_SAC_CODE,
      gstRateBp: toBasisPoints(this.deps.config.FREIGHT_GST_RATE),
      interState: inv.interState,
      bulkBuyer: farmCategory === 'FEED_MILL',
      lines: lines.map((l, i) => {
        const v = facts.get(l.variantId);
        return {
          lineNo: i + 1,
          variantId: l.variantId,
          qty: l.qty,
          grams: v?.weightGrams ?? null,
          lengthMm: v?.lengthMm ?? null,
          widthMm: v?.widthMm ?? null,
          heightMm: v?.heightMm ?? null,
          cold: isColdChain(v?.temperatureClass ?? 'AMB'),
          rootCategoryId: v?.categoryPath[0] ?? v?.categoryId ?? null,
        };
      }),
      shipments: [],
    };
  }

  private async reserveRx(
    orderId: string,
    farmId: string,
    userId: string,
    lines: readonly { variantId: string; qty: number; rxId: string; rxItemId: string }[],
    paymentWindowMinutes: number,
  ): Promise<void> {
    try {
      await this.deps.vetClient.reserve({
        checkoutRef: orderId,
        farmId,
        userId,
        ttlSeconds: paymentWindowMinutes * 60,
        lines: lines.map((l) => ({
          rxId: l.rxId,
          rxItemId: l.rxItemId,
          variantId: l.variantId,
          packs: l.qty,
        })),
      });
    } catch (err) {
      if (err instanceof UpstreamRefusal)
        throw refusal(
          err.message,
          (err.details as { reason?: string } | undefined)?.reason ?? 'RX_REFUSED',
          {
            details: err.details,
          },
        );
      throw err;
    }
  }

  /** Same Idempotency-Key: same buyer + same body → continue where it stopped. */
  private async replay(user: AuthUser, order: OrderWithLines, hash: string, ctx: Ctx) {
    if (order.userId !== user.id || order.requestHash !== hash)
      throw new ValidationError(
        [{ path: 'headers.idempotency-key', message: 'already used for a different request' }],
        'Idempotency-Key reused with a different request',
      );
    return { ...(await this.advance(order, ctx)), replayed: true };
  }

  /**
   * Moves a placed order forward: reserve stock (if still unknown) and get the payment intent
   * (if payable), in parallel. Both calls are idempotent by order id.
   */
  async advance(order: OrderWithLines, ctx: Ctx): Promise<Omit<CheckoutResult, 'replayed'>> {
    const open = order.status === 'PENDING_ADMIN_CONFIRMATION';
    const needsStock = open && order.stockStatus === 'PENDING';
    const payable =
      open &&
      UNPAID_STATUSES.includes(order.paymentStatus) &&
      order.paymentDueAt.getTime() > Date.now() &&
      ['PENDING', 'RESERVED', 'COMMITTED'].includes(order.stockStatus);
    if (!needsStock && !payable) return { order: await this.detail(order), payment: null };

    const settings = await this.deps.settingsService.current();
    const [stock, payment] = await Promise.allSettled([
      needsStock
        ? this.reserve(order, settings.paymentWindowMinutes, settings.paymentGraceSeconds)
        : null,
      payable ? this.createPayment(order) : null,
    ]);

    if (stock.status === 'rejected') {
      const err: unknown = stock.reason;
      if (err instanceof UpstreamRefusal && err.status < 500) {
        // R1: no stock (or not serviceable) → FAILED; the parallel payment intent is voided by
        // payment-service on order.failed. The buyer gets NO payment details.
        await this.deps.runInTransaction(async (tx) => {
          const locked = await this.deps.ordersRepository.lock(tx, order.id);
          if (locked?.status === 'PENDING_ADMIN_CONFIRMATION' && locked.stockStatus === 'PENDING')
            await this.deps.orderLifecycle.failInTx(tx, locked, 'STOCK_UNAVAILABLE', SYSTEM, ctx, {
              stockTo: 'FAILED',
              note: err.reason ?? err.message,
            });
        });
        const e = err.toAppError();
        throw new ConflictError(e.message, {
          details: { ...(err.details as object), orderId: order.id, orderNo: order.orderNo },
        });
      }
      throw err; // 503: outcome unknown — retry with the same key (or the stuck-orders job)
    }
    if (stock.value !== null) await this.recordReserved(order, stock.value, ctx);

    if (payment.status === 'rejected') {
      const err: unknown = payment.reason;
      if (err instanceof UpstreamRefusal && err.reason === 'ALREADY_PAID')
        return { order: await this.detail(await this.mustFind(order.id)), payment: null };
      throw err instanceof UpstreamRefusal ? err.toAppError() : err;
    }
    const intent = payment.value;
    if (intent !== null && order.activePaymentId !== intent.paymentId)
      await this.deps.runInTransaction(async (tx) => {
        const locked = await this.deps.ordersRepository.lock(tx, order.id);
        if (locked !== null && locked.activePaymentId === null)
          await this.deps.ordersRepository.update(tx, order.id, {
            activePaymentId: intent.paymentId,
          });
      });
    return { order: await this.detail(await this.mustFind(order.id)), payment: intent };
  }

  /** "Pay now" on an unpaid order (same payment, same gateway order). */
  async pay(user: AuthUser, orderId: string, ctx: Ctx): Promise<CheckoutResult> {
    const order = await this.owned(user, orderId);
    if (
      order.status !== 'PENDING_ADMIN_CONFIRMATION' ||
      !UNPAID_STATUSES.includes(order.paymentStatus)
    )
      throw refusal(
        `This order cannot be paid (${order.status}, payment ${order.paymentStatus})`,
        'NOT_PAYABLE',
      );
    if (order.paymentDueAt.getTime() <= Date.now())
      throw refusal('The payment window for this order has ended', 'PAYMENT_WINDOW_CLOSED');
    const r = await this.advance(order, ctx);
    if (r.payment === null) throw refusal('This order cannot be paid right now', 'NOT_PAYABLE');
    return { ...r, replayed: false };
  }

  // ── Buyer cancellation ──

  async cancellationQuote(user: AuthUser, orderId: string, lines: CancelInput['lines']) {
    const order = await this.owned(user, orderId);
    return this.deps.orderCancelService.quote(order, { lines }, { type: 'CUSTOMER', id: user.id });
  }

  /** Idempotent by key: a retried tap returns the same result, never a second cancellation. */
  async cancel(
    user: AuthUser,
    orderId: string,
    key: string,
    input: CancelInput,
    ctx: Ctx,
  ): Promise<OrderDetailView> {
    await this.owned(user, orderId);
    const hash = requestHash({ orderId, ...input });
    const earlier = await this.deps.ordersRepository.cancellationByKey(key);
    if (earlier !== null) {
      if (
        earlier.requestedBy !== user.id ||
        earlier.requestHash !== hash ||
        earlier.orderId !== orderId
      )
        throw new ValidationError(
          [{ path: 'headers.idempotency-key', message: 'already used for a different request' }],
          'Idempotency-Key reused with a different request',
        );
      return this.detail(await this.mustFind(orderId));
    }
    try {
      await this.deps.orderCancelService.cancel(
        orderId,
        input,
        { type: 'CUSTOMER', id: user.id },
        { ctx, key, hash },
      );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error; // a double tap with the same key won the race
    }
    return this.detail(await this.mustFind(orderId));
  }

  /**
   * D-63 internal: cancel a still-unpaid order (a stopped auto-repeat plan). PAID is decided under
   * the order lock, so a payment in flight either wins (PAID, left alone) or finds it cancelled (the
   * late-payment refund path). Safe to repeat.
   */
  async cancelUnpaid(
    orderId: string,
    input: { userId: string; reasonCode: string },
    ctx: Ctx,
  ): Promise<{ result: 'CANCELLED' | 'CLOSED' | 'PAID' | 'ABSENT' }> {
    const state = (o: OrderWithLines | null) => {
      if (o?.userId !== input.userId) return 'ABSENT' as const;
      if (TERMINAL.includes(o.status)) return 'CLOSED' as const;
      return PAID_STATUSES.includes(o.paymentStatus) ? ('PAID' as const) : null;
    };
    const before = state(await this.deps.ordersRepository.find(orderId));
    if (before !== null) return { result: before };
    try {
      await this.deps.orderCancelService.cancel(
        orderId,
        { reasonCode: input.reasonCode, note: 'Cancelled before payment' },
        { type: 'SERVICE', id: null },
        { ctx, onlyUnpaid: true },
      );
      return { result: 'CANCELLED' };
    } catch (error) {
      const after = state(await this.deps.ordersRepository.find(orderId));
      if (after === null) throw error;
      return { result: after };
    }
  }

  /**
   * D-63 internal: refund one prescription line whose prescription ended or ran out before the order
   * was confirmed. Idempotent per `sourceRef` (checkoutRef + Rx line); 409 NOT_CANCELLABLE once it
   * left the warehouse (the vet admin queue handles it).
   */
  async cancelRxLine(
    orderId: string,
    input: { lines: { variantId: string; qty: number }[]; sourceRef: string; reasonCode: string },
    ctx: Ctx,
  ): Promise<{ replayed: boolean }> {
    const key = `rxl:${requestHash({ sourceRef: input.sourceRef }).slice(0, 56)}`;
    if ((await this.deps.ordersRepository.cancellationByKey(key)) !== null)
      return { replayed: true };
    try {
      await this.deps.orderCancelService.cancel(
        orderId,
        {
          lines: input.lines,
          reasonCode: input.reasonCode,
          note: 'Prescription no longer allows this medicine',
        },
        { type: 'SERVICE', id: null },
        { ctx, key, refundIsSystem: true },
      );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error; // a parallel retry won
      return { replayed: true };
    }
    return { replayed: false };
  }

  // ── Reads ──

  async list(user: AuthUser, query: OrderListQuery): Promise<Paginated<OrderSummaryView>> {
    const page = await this.deps.ordersRepository.listForUser(user.id, query);
    return { ...page, items: page.items.map(toSummary) };
  }

  /**
   * F1 HOOK (D-61): issue the tax invoice of a shipment BEFORE it leaves (warehouse gate-out
   * calls this first, then dispatches in its own transaction and re-checks the lines hash).
   * Locks the order row (concurrent shipments / credits of one order serialise), reads its
   * checkout snapshot and delegates to the invoices feature. Idempotent per shipment + lines.
   */
  async issueShipmentInvoiceInTx(
    tx: Tx,
    orderId: string,
    shipment: ShipmentRequest,
    issuedBy: string | null,
  ): Promise<IssuedDocument> {
    const { ordersRepository, transactionsService, invoicesService } = this.deps;
    if ((await ordersRepository.lock(tx, orderId)) === null) throw new NotFoundError('Order');
    const order = await ordersRepository.find(orderId, tx);
    if (order === null) throw new NotFoundError('Order');
    const states = (order.shipmentStates ?? {}) as ShipmentStates;
    const dispatched = LEFT_WAREHOUSE.has(states[shipment.shipmentId]?.status ?? '');
    const method = await transactionsService.paymentMethod(tx, orderId);
    return invoicesService.issueForShipment(tx, toInvoiceFacts(order, method), shipment, issuedBy, {
      dispatched,
    });
  }

  /** Internal route: one short transaction (order row + sequence row held for milliseconds). */
  issueShipmentInvoice(
    orderId: string,
    shipment: ShipmentRequest,
    issuedBy: string | null,
  ): Promise<IssuedDocument> {
    return this.deps.runInTransaction((tx) =>
      this.issueShipmentInvoiceInTx(tx, orderId, shipment, issuedBy),
    );
  }

  /**
   * D-84 month end: voids the invoice of a shipment that has not left, by a full credit note dated
   * now. `month` (IST) is the month the caller works for: a call that arrives after midnight is
   * refused, so nothing lands in the next GST month unnoticed. Idempotent (nothing active = null).
   */
  voidShipmentInvoice(
    orderId: string,
    shipmentId: string,
    input: { month: string; reason: string; by: string | null },
  ): Promise<{ voidedDocNo: string; creditNoteNo: string } | null> {
    return this.deps.runInTransaction(async (tx) => {
      const { ordersRepository, invoicesService } = this.deps;
      if ((await ordersRepository.lock(tx, orderId)) === null) throw new NotFoundError('Order');
      const order = await ordersRepository.find(orderId, tx);
      const states = (order?.shipmentStates ?? {}) as ShipmentStates;
      if (LEFT_WAREHOUSE.has(states[shipmentId]?.status ?? ''))
        throw new ConflictError('The shipment has left; its invoice cannot change', {
          details: { reason: 'ALREADY_DISPATCHED' },
        });
      return invoicesService.voidUndispatched(tx, orderId, shipmentId, input);
    });
  }

  /**
   * Safety net for missed `shipment.status_changed.v1` events (invoice-reconcile job): voids the
   * invoices of shipments recorded as CANCELLED on recently changed orders. Idempotent.
   */
  async reconcileShipmentInvoices(): Promise<{ voided: number }> {
    // Index-driven: recent active invoices (small) → their orders' shipment states (by id).
    const open = await this.deps.invoicesService.recentActiveShipments(
      new Date(Date.now() - 7 * 86_400_000),
      1000,
    );
    if (open.length === 0) return { voided: 0 };
    const states = await this.deps.ordersRepository.shipmentStatesOf([
      ...new Set(open.map((o) => o.orderId)),
    ]);
    const pairs = new Map<string, string[]>();
    for (const o of open) {
      const s = (states.get(o.orderId) ?? {}) as ShipmentStates;
      if (s[o.shipmentId]?.status !== 'CANCELLED') continue;
      pairs.set(o.orderId, [...(pairs.get(o.orderId) ?? []), o.shipmentId]);
    }
    let voided = 0;
    for (const [orderId, shipmentIds] of pairs) {
      try {
        voided += (
          await this.deps.runInTransaction(async (tx) => {
            if ((await this.deps.ordersRepository.lock(tx, orderId)) === null) return [];
            return this.deps.invoicesService.voidCancelledShipments(tx, orderId, shipmentIds);
          })
        ).length;
      } catch (err) {
        this.deps.logger.error({ err, orderId }, 'invoice reconcile failed for order');
      }
    }
    return { voided };
  }

  /** The buyer's money ledger for one own order (another buyer's id → 404). */
  async transactions(user: AuthUser, orderId: string): Promise<OrderLedgerView> {
    await this.owned(user, orderId);
    return this.deps.transactionsService.forOrder(orderId);
  }

  async get(user: AuthUser, orderId: string): Promise<OrderDetailView> {
    return this.detail(await this.owned(user, orderId));
  }

  /** Internal callers (support, inventory) also get the owner ids for their own access checks. */
  async getInternal(
    orderId: string,
  ): Promise<OrderDetailView & { userId: string; farmId: string }> {
    const order = await this.mustFind(orderId);
    return { ...(await this.detail(order)), userId: order.userId, farmId: order.farmId };
  }

  statuses(ids: readonly string[]) {
    return this.deps.ordersRepository.statuses(ids);
  }

  /** Orders per status (internal; D-57 backfill count check). */
  counts(): Promise<Record<string, number>> {
    return this.deps.ordersRepository.countsByStatus();
  }

  /**
   * What the warehouse needs to fulfil an order (internal, F1 / D-57): customer and farm, the
   * delivery address snapshot with coordinates, active lines, totals, payment instrument and the
   * buyer's PO reference. Staff screens only; never logged.
   */
  async fulfilmentFacts(orderId: string) {
    const o = await this.mustFind(orderId);
    const ledger = await this.deps.transactionsService.forOrder(orderId);
    const capture = ledger.transactions.find((t) => t.kind === 'CAPTURE');
    const a = (o.deliveryAddress ?? {}) as Partial<{
      contactName: string;
      contactPhone: string;
      line1: string;
      line2: string | null;
      landmark: string | null;
      village: string | null;
      mandal: string | null;
      district: string;
      stateCode: string;
      pinCode: string;
      latitude: number | null;
      longitude: number | null;
      formatted: string;
    }>;
    const b = (o.billing ?? {}) as Partial<{
      farmCode: string;
      name: string;
      gstin: string | null;
    }>;
    const m = (v: { toFixed(d: number): string }) => v.toFixed(2);
    const ref = capture?.providerRef ?? null;
    return {
      orderId: o.id,
      orderNo: o.orderNo,
      userId: o.userId,
      farmId: o.farmId,
      channel: o.channel,
      status: o.status,
      fulfilmentStage: o.fulfilmentStage,
      paymentStatus: o.paymentStatus,
      paymentMethod: o.paymentMethod,
      refundStatus: o.refundStatus,
      customerPoRef: o.customerPoRef,
      deliveryPromise: o.deliveryPromise,
      placedAt: o.placedAt,
      paidAt: o.paidAt,
      confirmedAt: o.confirmedAt,
      totals: {
        itemSubtotal: m(o.itemSubtotal),
        discountTotal: m(o.discountTotal),
        taxableAmount: m(o.taxableAmount),
        cgst: m(o.cgst),
        sgst: m(o.sgst),
        igst: m(o.igst),
        freight: m(o.freight),
        freightDiscount: m(o.freightDiscount),
        grandTotal: m(o.grandTotal),
        paidAmount: m(o.paidAmount),
        refundedAmount: m(o.refundedAmount),
      },
      customer: {
        name: a.contactName ?? null,
        phone: a.contactPhone ?? null,
        farmName: b.name ?? null,
        farmCode: b.farmCode ?? null,
        gstin: b.gstin ?? null,
      },
      shipTo: {
        name: a.contactName ?? null,
        phone: a.contactPhone ?? null,
        line1: a.line1 ?? null,
        line2: a.line2 ?? null,
        landmark: a.landmark ?? null,
        village: a.village ?? null,
        mandal: a.mandal ?? null,
        district: a.district ?? null,
        stateCode: a.stateCode ?? null,
        pinCode: a.pinCode ?? null,
        latitude: a.latitude ?? null,
        longitude: a.longitude ?? null,
        formatted: a.formatted ?? null,
      },
      lines: o.lines.map((l) => ({
        lineNo: l.lineNo,
        variantId: l.variantId,
        productId: l.productId,
        sku: l.sku,
        name: l.name,
        temperatureClass: l.temperatureClass,
        qty: l.qty,
        cancelledQty: l.cancelledQty,
        unitPrice: m(l.unitPrice),
        lineTotal: m(l.lineTotal),
        memberDiscount: m(l.memberDiscount),
        vendorDiscounts: vendorDiscounts(l.allocations),
      })),
      payment: {
        method: o.paymentMethod,
        /** Gateway method of the capture: upi · card · netbanking · wallet … */
        instrument: capture?.method ?? (o.paymentMethod === 'WALLET' ? 'wallet' : null),
        providerRefMasked: ref === null ? null : `${'•'.repeat(4)}${ref.slice(-4)}`,
        capturedAt: capture?.occurredAt ?? null,
      },
      version: o.version,
    };
  }

  /**
   * W3.10 prepaid settlement (F1): refund of units dispatched but not delivered. Per line the
   * exact paise share of what was paid (same maths as cancellations), capped at what is still
   * refundable; one refund decision per shipment (`shortage:<shipmentId>`, idempotent).
   */
  async shortageRefund(
    orderId: string,
    input: { shipmentId: string; lines: { lineNo: number; qty: number }[] },
    ctx: Ctx,
  ) {
    return this.deps.runInTransaction(async (tx) => {
      const locked = await this.deps.ordersRepository.lock(tx, orderId);
      if (locked === null) throw new NotFoundError('Order');
      const order = await this.deps.ordersRepository.find(orderId, tx);
      if (order === null) throw new NotFoundError('Order');
      if (order.activePaymentId === null)
        throw new ConflictError('The order has no captured payment', {
          details: { reason: 'NOT_PAID' },
        });
      let paise = 0;
      for (const l of input.lines) {
        const line = order.lines.find((x) => x.lineNo === l.lineNo);
        if (line === undefined || l.qty > line.qty - line.cancelledQty)
          throw new ConflictError(`Line ${String(l.lineNo)} cannot refund ${String(l.qty)} units`, {
            details: { reason: 'INVALID_LINES' },
          });
        paise += shareOf(toPaise(line.lineTotal.toFixed(2)), line.qty, l.qty);
      }
      const sourceRef = `shortage:${input.shipmentId}`;
      // D-61: the GST credit note decides the amount (refund = credit note, to the paisa), so the
      // money ledger and the GST books always agree. No invoice (dev flag) → line shares.
      const credit = await this.deps.invoicesService.creditForShipment(tx, {
        orderId,
        shipmentId: input.shipmentId,
        lines: input.lines.map((l) => ({ orderLineNo: l.lineNo, qty: l.qty })),
        sourceRef,
        reason: 'Units not delivered (short delivery)',
        issuedBy: null,
      });
      if (credit.kind === 'ISSUED') paise = Number(credit.document.grandTotalPaise);
      else if (credit.kind === 'TIME_BARRED')
        this.deps.logger.error(
          { orderId, invoiceDocNo: credit.invoiceDocNo, deadline: credit.deadline },
          'ALERT credit note time-barred (CGST s.34): refund proceeds without a credit note',
        );
      const refundable = await this.deps.orderLifecycle.refundablePaise(tx, locked);
      const amountPaise = Math.min(paise, refundable);
      await this.deps.orderLifecycle.requestRefundInTx(tx, locked, {
        source: 'SHORTAGE',
        sourceRef,
        paymentId: order.activePaymentId,
        amountPaise,
        reason: 'Units not delivered (short delivery)',
        ctx,
        isSystem: true,
      });
      return {
        orderId,
        sourceRef,
        amountPaise,
        amount: fromPaise(amountPaise),
        creditNoteNo: credit.kind === 'ISSUED' ? credit.document.docNo : null,
      };
    });
  }

  /**
   * Compliance rejection from the warehouse (D-57 §2a.7): before admin confirmation the order is
   * REJECTED; after it, cancelled as a whole — both with the full refund (system decision).
   */
  async complianceReject(orderId: string, reason: string, ctx: Ctx) {
    const o = await this.mustFind(orderId);
    if (o.status === 'PENDING_ADMIN_CONFIRMATION') {
      await this.deps.runInTransaction(async (tx) => {
        const locked = await this.deps.ordersRepository.lock(tx, orderId);
        if (locked?.status !== 'PENDING_ADMIN_CONFIRMATION') return;
        await this.deps.orderLifecycle.closeInTx(tx, locked, {
          to: 'REJECTED',
          actor: SERVICE,
          reasonCode: 'COMPLIANCE_REJECTED',
          reason,
          refundPaise: await this.deps.orderLifecycle.refundablePaise(tx, locked),
          refundSource: 'REJECT',
          refundSourceRef: `compliance:${orderId}`,
          refundIsSystem: true,
          ctx,
        });
      });
    } else if (o.status === 'CONFIRMED' || o.status === 'IN_FULFILMENT') {
      await this.deps.orderCancelService.cancel(
        orderId,
        { reasonCode: 'COMPLIANCE_REJECTED', note: reason },
        SERVICE,
        { ctx },
      );
    } else if (o.status !== 'REJECTED' && o.status !== 'CANCELLED')
      throw new ConflictError(`Order is ${o.status}; it can no longer be rejected`, {
        details: { reason: 'NOT_REJECTABLE', status: o.status },
      });
    const after = await this.mustFind(orderId);
    return { orderId, status: after.status };
  }

  // ── Jobs ──

  /** Unpaid past window + grace: live gateway check first (R6), then FAILED (D-43). */
  async failUnpaidDue(): Promise<{ failed: number }> {
    const { paymentGraceSeconds } = await this.deps.settingsService.current();
    const due = await this.deps.ordersRepository.unpaidDue(
      new Date(Date.now() - paymentGraceSeconds * 1000),
      JOB_BATCH,
    );
    let failed = 0;
    for (const o of due) {
      if (o.activePaymentId !== null) {
        const live = await this.deps.paymentClient
          .liveStatus(o.activePaymentId)
          .catch((err: unknown) => {
            this.deps.logger.warn(
              { err, orderId: o.id },
              'payment live check failed; retry next run',
            );
            return null;
          });
        if (live === null || ['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED'].includes(live.status))
          continue; // unknown, or paid: the payment.captured event will arrive
      }
      const done = await this.deps.runInTransaction(async (tx) => {
        const locked = await this.deps.ordersRepository.lock(tx, o.id);
        if (
          locked?.status !== 'PENDING_ADMIN_CONFIRMATION' ||
          !UNPAID_STATUSES.includes(locked.paymentStatus)
        )
          return false;
        await this.deps.orderLifecycle.failInTx(tx, locked, 'PAYMENT_NOT_COMPLETED', SYSTEM, {
          correlationId: `payment-timeout:${o.id}`,
        });
        return true;
      });
      if (done) failed += 1;
    }
    return { failed };
  }

  /** Placements interrupted mid-way (R2): resume; give up after 10 minutes. */
  async resumeStuck(): Promise<{ resumed: number; failed: number }> {
    const stuck = await this.deps.ordersRepository.stuck(
      new Date(Date.now() - STUCK_AFTER_MS),
      JOB_BATCH,
    );
    let resumed = 0;
    let failed = 0;
    for (const order of stuck) {
      const ctx = { correlationId: `stuck-orders:${order.id}` };
      try {
        await this.advance(order, ctx);
        resumed += 1;
      } catch (err) {
        if (err instanceof ConflictError) continue; // refused → the order was failed by advance
        if (
          Date.now() - order.placedAt.getTime() < GIVE_UP_AFTER_MS ||
          order.stockStatus !== 'PENDING'
        ) {
          this.deps.logger.warn({ err, orderId: order.id }, 'resume failed; next run retries');
          continue;
        }
        await this.deps.runInTransaction(async (tx) => {
          const locked = await this.deps.ordersRepository.lock(tx, order.id);
          if (locked?.status === 'PENDING_ADMIN_CONFIRMATION' && locked.stockStatus === 'PENDING')
            await this.deps.orderLifecycle.failInTx(tx, locked, 'PLACEMENT_ERROR', SYSTEM, ctx);
        });
        failed += 1;
      }
    }
    return { resumed, failed };
  }

  // ── Helpers ──

  private async reserve(
    order: OrderWithLines,
    windowMinutes: number,
    graceSeconds: number,
  ): Promise<Reservation> {
    const address = order.deliveryAddress as {
      pinCode: string;
      district?: string;
      stateCode?: string;
      latitude?: number | null;
      longitude?: number | null;
    };
    const ttl = Math.min(3_600, windowMinutes * 60 + graceSeconds);
    try {
      return await this.deps.inventoryClient.reserve({
        orderId: order.id,
        pinCode: address.pinCode,
        lines: order.lines.map((l) => ({ variantId: l.variantId, qty: l.qty })),
        ttlSeconds: ttl,
        // D-57b routing facts (warehouse routing rules on value, district, distance).
        routing: {
          orderValue: Number(order.grandTotal.toFixed(2)),
          ...(address.district === undefined ? {} : { district: address.district }),
          ...(address.stateCode === undefined ? {} : { stateCode: address.stateCode }),
          ...(address.latitude == null ? {} : { lat: address.latitude }),
          ...(address.longitude == null ? {} : { lng: address.longitude }),
        },
        // D-80: any warehouse with its own GSTIN may ship; one without only from this state.
        sellerStateCode: this.deps.config.SELLER_STATE_CODE,
      });
    } catch (err) {
      // A live reservation for this order already exists (earlier attempt succeeded): adopt it.
      if (err instanceof UpstreamRefusal && err.reason === 'ORDER_ALREADY_RESERVED') {
        const live = (await this.deps.inventoryClient.byOrder(order.id)).find((r) =>
          ['ACTIVE', 'COMMITTED'].includes(r.status),
        );
        if (live !== undefined) return live;
      }
      throw err;
    }
  }

  /** PENDING → RESERVED exactly once; ordered units leave the cart in the same transaction. */
  private async recordReserved(order: OrderWithLines, r: Reservation, ctx: Ctx): Promise<void> {
    await this.deps.runInTransaction(async (tx) => {
      const locked = await this.deps.ordersRepository.lock(tx, order.id);
      // Closed meanwhile (e.g. timed out): the close event already asked inventory to release.
      if (locked?.stockStatus !== 'PENDING' || locked.status !== 'PENDING_ADMIN_CONFIRMATION')
        return;
      await this.deps.orderLifecycle.apply(
        tx,
        locked,
        { stockStatus: r.status === 'COMMITTED' ? 'COMMITTED' : 'RESERVED' },
        { type: 'SERVICE', id: null },
        { code: r.split === true ? 'SPLIT_ALLOCATION' : null },
        {
          reservationId: r.id,
          // D-80 P5: FarmX's cost of every shipment (extra ones show what a split costs).
          ...(locked.freightBreakdown === null || r.plannedShipments === undefined
            ? {}
            : {
                freightBreakdown: {
                  ...(locked.freightBreakdown as object),
                  shipments: r.plannedShipments,
                },
              }),
        },
      );
      const cart = order.idempotencyKey.startsWith('direct:')
        ? null
        : await this.deps.cartService.checkoutSnapshot(order.userId);
      if (cart !== null)
        await this.deps.cartService.removeOrderedInTx(
          tx,
          cart.cartId,
          order.lines.map((l) => ({ variantId: l.variantId, qty: l.qty })),
        );
    });
    this.deps.logger.debug(
      { orderId: order.id, correlationId: ctx.correlationId },
      'stock reserved',
    );
  }

  private createPayment(order: OrderRow): Promise<PaymentCheckout> {
    return this.deps.paymentClient.createForOrder({
      orderId: order.id,
      orderNo: order.orderNo,
      userId: order.userId,
      amountPaise: toPaise(order.grandTotal.toFixed(2)),
      expiresAt: order.paymentDueAt,
      method: order.paymentMethod,
    });
  }

  /**
   * Wallet checkout pre-check (before any order or stock hold): frozen or short → 409, nothing
   * created. The debit in payment-service is still the authority (a race just fails the payment).
   */
  private async checkWallet(userId: string, payablePaise: number): Promise<void> {
    const w = await this.deps.walletClient.balance(userId);
    if (w.status === 'FROZEN')
      throw refusal('Your wallet is frozen; choose another way to pay', 'WALLET_FROZEN');
    if (w.balancePaise < payablePaise)
      throw refusal(
        'Your wallet balance is too low for this order',
        'INSUFFICIENT_WALLET_BALANCE',
        {
          balancePaise: w.balancePaise,
          requiredPaise: payablePaise,
          shortPaise: payablePaise - w.balancePaise,
        },
      );
  }

  private async address(userId: string, addressId: string): Promise<AddressSnapshot> {
    try {
      const a = await this.deps.addressClient.snapshot(userId, addressId);
      if (a.deleted)
        throw new ValidationError([{ path: 'body.addressId', message: 'has been deleted' }]);
      return a;
    } catch (err) {
      if (err instanceof UpstreamRefusal && err.status === 404)
        throw new ValidationError([{ path: 'body.addressId', message: 'unknown address' }]);
      if (err instanceof ServiceUnavailableError || err instanceof ValidationError) throw err;
      throw err;
    }
  }

  private checkSellable(
    lines: readonly { variantId: string; qty: number }[],
    variants: readonly {
      variantId: string;
      isPrescriptionRequired: boolean;
      minOrderQty: number;
      maxOrderQty: number | null;
    }[],
    billToGst: boolean,
    gstin: string | null,
  ): void {
    const byId = new Map(variants.map((v) => [v.variantId, v]));
    const issues = lines.flatMap((l, i) => {
      const v = byId.get(l.variantId);
      const path = `cart.lines[${String(i)}]`;
      if (v === undefined) return [{ path, message: 'is not available' }];
      if (v.isPrescriptionRequired)
        return [{ path, message: 'needs a valid prescription (RX_REQUIRED); not orderable yet' }];
      if (l.qty < v.minOrderQty)
        return [{ path, message: `minimum ${String(v.minOrderQty)} per order` }];
      if (v.maxOrderQty !== null && l.qty > v.maxOrderQty)
        return [{ path, message: `maximum ${String(v.maxOrderQty)} per order` }];
      return [];
    });
    if (billToGst && gstin === null)
      issues.push({ path: 'body.billToGst', message: 'the farm has no verified GSTIN' });
    if (issues.length > 0) throw new ValidationError(issues, 'Some items cannot be ordered');
  }

  private async owned(user: AuthUser, orderId: string): Promise<OrderWithLines> {
    const order = await this.deps.ordersRepository.find(orderId);
    // Another buyer's order answers exactly like a missing one (no existence leak).
    if (order?.userId !== user.id) throw new NotFoundError('Order');
    return order;
  }

  private async mustFind(orderId: string): Promise<OrderWithLines> {
    const order = await this.deps.ordersRepository.find(orderId);
    if (order === null) throw new NotFoundError('Order');
    return order;
  }

  private async detail(order: OrderWithLines): Promise<OrderDetailView> {
    const [events, refunds] = await Promise.all([
      this.deps.ordersRepository.events(order.id),
      this.deps.ordersRepository.refundRequests(order.id),
    ]);
    return toDetail(order, events, refunds);
  }
}
