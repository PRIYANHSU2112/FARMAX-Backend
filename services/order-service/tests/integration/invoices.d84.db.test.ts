import { randomUUID } from 'node:crypto';

import { feedCursor } from '@farmx/common/feeds';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { linesHash } from '../../src/features/invoices/index.js';
import { confirmedOrder, startInvoiceApp, taxed } from './invoices.fixtures.js';
import { DB_URL, app, call, data, reason } from './orders.harness.js';

/** D-84: the void-only call of the month-end job and the reads of accounting-service. */

interface FeedDoc {
  id: string;
  docNo: string;
  docType: string;
  status: string;
  shipmentId: string;
  buyerName: string | null;
  grandTotalPaise: number;
  updatedAt: string;
  lines: { kind: string; taxablePaise: number }[];
}
const istMonth = (at = new Date()) =>
  new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 7);

const gateOut = (orderId: string, shipmentId: string, qty: number) => {
  const lines = [{ lineNo: 1, qty }];
  return call('POST', `/internal/orders/${orderId}/shipments/${shipmentId}/invoice`, {
    internal: true,
    payload: { lines, linesHash: linesHash(lines), by: null },
  });
};
const voidNow = (orderId: string, shipmentId: string, month = istMonth()) =>
  call('POST', `/internal/orders/${orderId}/shipments/${shipmentId}/invoice/void`, {
    internal: true,
    payload: { month, reason: 'Month end: goods have not left', by: null },
  });
const feed = async (after?: string) =>
  data<{ items: FeedDoc[]; nextCursor: string | null }>(
    await call(
      'GET',
      `/internal/invoices/accounting?limit=500${after === undefined ? '' : `&after=${after}`}`,
      { internal: true },
    ),
  );

describe.skipIf(DB_URL === undefined)('D-84 invoices: void only, accounting reads', () => {
  beforeAll(async () => {
    await startInvoiceApp();
  });
  afterAll(async () => {
    await app.close();
  });

  it('voids once for its own month, never for another; the next issue makes a new invoice', async () => {
    const order = await confirmedOrder([{ variantId: taxed, qty: 2 }]);
    const shipment = randomUUID();
    const first = data<{ docNo: string }>(await gateOut(order.id, shipment, 2));

    const wrong = await voidNow(order.id, shipment, '2026-01');
    expect([wrong.statusCode, reason(wrong)?.reason]).toEqual([409, 'WRONG_MONTH']);

    const all = await Promise.all(Array.from({ length: 5 }, () => voidNow(order.id, shipment)));
    for (const r of all) expect(r.statusCode, r.body).toBe(200);
    const done = all.map((r) => data<{ voidedDocNo: string; creditNoteNo: string } | null>(r));
    expect(done.filter((d) => d !== null)).toHaveLength(1);
    expect(done.find((d) => d !== null)?.voidedDocNo).toBe(first.docNo);

    const again = data<{ docNo: string }>(await gateOut(order.id, shipment, 2));
    expect(again.docNo).not.toBe(first.docNo);
  });

  it('accounting reads every document with its lines in change order, and one by its number', async () => {
    const start = feedCursor({
      at: new Date(Date.now() - 1_000),
      id: '00000000-0000-0000-0000-000000000000',
    });
    const order = await confirmedOrder([{ variantId: taxed, qty: 3 }]);
    const shipment = randomUUID();
    const issued = data<{ docNo: string }>(await gateOut(order.id, shipment, 3));
    const mine = (await feed(start)).items.filter((d) => d.shipmentId === shipment);
    expect(mine).toHaveLength(1);
    const [doc] = mine;
    expect(doc).toMatchObject({
      docNo: issued.docNo,
      docType: 'TAX_INVOICE',
      buyerName: 'Sri Lakshmi Poultry',
    });
    expect(doc?.lines.some((l) => l.kind === 'GOODS' && l.taxablePaise === 30_000)).toBe(true);

    await voidNow(order.id, shipment);
    const cursor = feedCursor({ at: new Date(doc?.updatedAt ?? ''), id: doc?.id ?? '' });
    const later = (await feed(cursor)).items.filter((d) => d.shipmentId === shipment);
    expect(later.map((d) => [d.docType, d.status]).sort()).toEqual([
      ['CREDIT_NOTE', 'ISSUED'],
      ['TAX_INVOICE', 'CREDITED'],
    ]);

    const one = await call('GET', `/internal/invoices/accounting/one?no=${issued.docNo}`, {
      internal: true,
    });
    expect(data<FeedDoc>(one).id).toBe(doc?.id);
    const none = await call('GET', '/internal/invoices/accounting/one?no=FX/0000/1', {
      internal: true,
    });
    expect(none.statusCode).toBe(404);
    expect((await call('GET', '/internal/invoices/accounting?limit=1')).statusCode).toBe(401);
  });
});
