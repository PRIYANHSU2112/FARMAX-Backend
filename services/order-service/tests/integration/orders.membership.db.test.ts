import { randomUUID } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  DB_URL,
  type OrderView,
  app,
  buyerWithCart,
  call,
  data,
  inventory,
  orderRow,
  outbox,
  reason,
  startOrdersApp,
  variant,
  wallet,
} from './orders.harness.js';

/** D-72: member price, free freight, priority and the checkout total guard (fake wallet). */

const gold = (priority = false) => ({
  launched: true,
  tierCode: priority ? 'PLATINUM' : 'GOLD',
  rank: priority ? 2 : 1,
  programVersion: 1,
  benefits: [
    { type: 'PRICE_DISCOUNT_PCT', label: 'Member price', percentBp: 200, minOrderPaise: null },
    ...(priority
      ? [{ type: 'PRIORITY_FULFILMENT', label: 'Priority', percentBp: null, minOrderPaise: null }]
      : []),
  ],
});

type Buyer = Awaited<ReturnType<typeof buyerWithCart>>;

const preview = (b: Buyer) =>
  call('POST', '/orders/preview', {
    user: b.user,
    payload: { farmId: b.farmId, lines: [{ variantId: variant, qty: 2 }], billToGst: false },
  });

const checkout = (b: Buyer, expectedTotal?: string) =>
  call('POST', '/orders/checkout', {
    user: b.user,
    idem: `chk-${randomUUID()}`,
    payload: {
      farmId: b.farmId,
      addressId: b.addressId,
      cartVersion: b.cartVersion,
      billToGst: false,
      paymentMethod: 'ONLINE',
      ...(expectedTotal === undefined ? {} : { expectedTotal }),
    },
  });

const ordersOf = (userId: string) =>
  app.diContainer.resolve('db').order.count({ where: { userId } });

describe.skipIf(DB_URL === undefined)('membership pricing at checkout (D-72)', () => {
  beforeAll(async () => {
    await startOrdersApp();
    inventory.mode = 'ok';
  });
  afterEach(() => {
    wallet.down = false;
  });
  afterAll(async () => {
    await app.close();
  });

  it('member: bill shows the member price; checkout with that total keeps it in priceTrace', async () => {
    const b = await buyerWithCart();
    wallet.members.set(b.user, gold());
    const bill = data<{
      membership: { status: string; priceDiscount: string };
      lines: { priceSource: string; memberDiscount: string }[];
      invoice: { finalPayable: string };
    }>(await preview(b));
    expect(bill.membership).toMatchObject({ status: 'ACTIVE', priceDiscount: '4.00' });
    expect(bill.lines[0]).toMatchObject({ priceSource: 'MEMBER', memberDiscount: '4.00' });

    const res = await checkout(b, bill.invoice.finalPayable);
    expect(res.statusCode, res.body).toBe(201);
    const { order } = data<{ order: OrderView }>(res);
    expect(order.grandTotal).toBe(bill.invoice.finalPayable);
    const trace = (await orderRow(order.id)).priceTrace as {
      invoice: { membership: { tierCode: string; priceDiscount: number } };
      memberPriority: boolean;
    };
    expect(trace.invoice.membership).toMatchObject({ tierCode: 'GOLD', priceDiscount: 400 });
    expect(trace.memberPriority).toBe(false);
    const [placed] = await outbox('order.placed.v1', order.id);
    expect(placed?.data).not.toHaveProperty('priority');
  });

  it('priority tier: order.placed.v1 carries priority PRIORITY', async () => {
    const b = await buyerWithCart();
    wallet.members.set(b.user, gold(true));
    const res = await checkout(b);
    expect(res.statusCode, res.body).toBe(201);
    const { order } = data<{ order: OrderView }>(res);
    const [placed] = await outbox('order.placed.v1', order.id);
    expect(placed?.data).toMatchObject({ priority: 'PRIORITY' });
  });

  it('stale expectedTotal: 409 TOTAL_CHANGED, nothing created', async () => {
    const b = await buyerWithCart();
    wallet.members.set(b.user, gold());
    wallet.down = true; // the buyer saw a list-price bill
    const listTotal = data<{ invoice: { finalPayable: string } }>(await preview(b)).invoice
      .finalPayable;
    wallet.down = false;
    const res = await checkout(b, listTotal);
    expect(res.statusCode).toBe(409);
    expect(reason(res)).toMatchObject({ reason: 'TOTAL_CHANGED', expectedTotal: listTotal });
    expect(await ordersOf(b.user)).toBe(0);
  });

  it('wallet-service down: list price, status UNAVAILABLE, checkout still works', async () => {
    const b = await buyerWithCart();
    wallet.members.set(b.user, gold());
    wallet.down = true;
    const bill = data<{ membership: { status: string }; invoice: { finalPayable: string } }>(
      await preview(b),
    );
    expect(bill.membership.status).toBe('UNAVAILABLE');
    const res = await checkout(b, bill.invoice.finalPayable);
    expect(res.statusCode, res.body).toBe(201);
    const { order } = data<{ order: OrderView }>(res);
    const trace = (await orderRow(order.id)).priceTrace as { invoice: { membership: unknown } };
    expect(trace.invoice.membership).toBeNull();
  });
});
