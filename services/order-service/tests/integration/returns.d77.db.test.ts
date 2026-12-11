import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { cold, confirmedOrder, issue, startInvoiceApp, taxed } from './invoices.fixtures.js';
import { DB_URL, app, call, data, deliver, outbox, reason, staff } from './orders.harness.js';

/**
 * D-77 W17: customer returns + RTO (warehouse snapshots), approval SoD + biologicals, settlement
 * into a credit-note request, approval issuing the credit note + refund exactly once under races.
 */

interface Ret {
  id: string;
  returnNo: string;
  status: string;
  version: number;
  lines: { orderLineNo: number; qty: number; receivedQty: number; acceptedQty: number }[];
  creditNoteRequests?: Cnr[];
}
interface Cnr {
  id: string;
  requestNo: string;
  status: string;
  version: number;
  creditOutcome: string | null;
  creditNoteNo: string | null;
  creditNoteAmount: string | null;
  refundAmount: string | null;
}

const db = () => app.diContainer.resolve('db');
const maker = staff('returns.manage', 'returns.view', 'invoices.approve', 'invoices.manage');
const approver = staff('returns.approve', 'returns.view');
const bioApprover = staff('returns.approve', 'returns.biological_approve', 'returns.view');
const finance = staff('invoices.approve', 'invoices.view', 'invoices.manage');

const delivered = (
  order: { id: string; orderNo: string },
  shipmentId: string,
  lines: { lineNo: number; variantId: string; qty: number }[],
) =>
  deliver('shipment.status_changed.v1', {
    shipmentId,
    shipmentNo: 'SHP-IT-RET',
    orderId: order.id,
    orderNo: order.orderNo,
    warehouseId: randomUUID(),
    from: 'OUT_FOR_DELIVERY',
    to: 'DELIVERED',
    at: new Date().toISOString(),
    orderShipments: [
      { shipmentId, warehouseId: randomUUID(), status: 'DELIVERED', version: 9, deliveredLines: lines },
    ],
  });

const snapshot = (
  o: { orderId: string; shipmentId: string; returnId: string; orderReturnId: string | null },
  status: string,
  version: number,
  lines: { orderLineNo: number; variantId: string; qty: number; receivedQty: number; acceptedQty: number }[],
  type: 'CUSTOMER_RETURN' | 'RTO' = 'CUSTOMER_RETURN',
) =>
  deliver('warehouse.return_updated.v1', {
    returnId: o.returnId,
    returnNo: 'RX-2612-0001',
    orderReturnId: o.orderReturnId,
    type,
    status,
    version,
    orderId: o.orderId,
    shipmentId: o.shipmentId,
    warehouseId: randomUUID(),
    lines,
    updatedAt: new Date().toISOString(),
  });

const getReturn = async (id: string) =>
  data<Ret>(await call('GET', `/admin/orders/returns/${id}`, { user: maker }));

describe.skipIf(DB_URL === undefined)('D-77 returns + credit-note requests', () => {
  beforeAll(async () => {
    await startInvoiceApp();
  });
  afterAll(async () => {
    await app.close();
  });

  it('customer return: qty cap, idempotent create ×10, SoD, snapshots newest-only, credit + refund once ×10', async () => {
    const order = await confirmedOrder([{ variantId: taxed, qty: 4 }]);
    const shipmentId = randomUUID();
    await issue(order.id, [{ lineNo: 1, qty: 4 }], shipmentId);
    await delivered(order, shipmentId, [{ lineNo: 1, variantId: taxed, qty: 4 }]);

    const body = (qty: number) => ({
      orderId: order.id,
      shipmentId,
      lines: [{ orderLineNo: 1, qty }],
      reasonCode: 'DAMAGED_IN_TRANSIT',
    });
    const over = await call('POST', '/admin/orders/returns', { user: maker, idem: `ret-${randomUUID()}`, payload: body(5) });
    expect(over.statusCode).toBe(409);
    expect(reason(over)).toMatchObject({ reason: 'QTY_EXCEEDS_DELIVERED', returnable: 4 });

    const key = `ret-${randomUUID()}`;
    const created = await Promise.all(
      Array.from({ length: 10 }, () => call('POST', '/admin/orders/returns', { user: maker, idem: key, payload: body(3) })),
    );
    for (const r of created) expect(r.statusCode, r.body).toBe(201);
    expect(new Set(created.map((r) => data<Ret>(r).id)).size).toBe(1);
    const ret = data<Ret>(created[0]!);
    expect(await db().orderReturn.count({ where: { orderId: order.id } })).toBe(1);
    const second = await call('POST', '/admin/orders/returns', { user: maker, idem: `ret-${randomUUID()}`, payload: body(2) });
    expect(reason(second)).toMatchObject({ reason: 'QTY_EXCEEDS_DELIVERED', returnable: 1 });

    // The requester itself may never approve.
    const both = staff('returns.manage', 'returns.approve', 'returns.view');
    const ret2 = data<Ret>(
      await call('POST', '/admin/orders/returns', { user: both, idem: `ret-${randomUUID()}`, payload: body(1) }),
    );
    const sod = await call('POST', `/admin/orders/returns/${ret2.id}/approve`, {
      user: both,
      payload: { expectedVersion: 0 },
    });
    expect(sod.statusCode).toBe(403);
    expect(reason(sod)?.reason).toBe('SOD_VIOLATION');
    const ok = await call('POST', `/admin/orders/returns/${ret.id}/approve`, {
      user: approver,
      payload: { expectedVersion: 0 },
    });
    expect(data<Ret>(ok).status).toBe('APPROVED');
    expect((await outbox('order.return_approved.v1', ret.id)).length).toBe(1);

    const ids = { orderId: order.id, shipmentId, returnId: randomUUID(), orderReturnId: ret.id };
    const line = (receivedQty: number, acceptedQty: number) => [
      { orderLineNo: 1, variantId: taxed, qty: 3, receivedQty, acceptedQty },
    ];
    await snapshot(ids, 'EXPECTED', 0, line(0, 0));
    await snapshot(ids, 'RECEIVED', 2, line(3, 0));
    await snapshot(ids, 'PICKED_UP', 1, line(0, 0)); // older: ignored
    expect((await getReturn(ret.id)).status).toBe('RECEIVED');
    const early = await call('POST', `/admin/orders/returns/${ret.id}/settle`, {
      user: maker,
      payload: { expectedVersion: (await getReturn(ret.id)).version, mode: 'REFUND', lines: [{ orderLineNo: 1, qty: 2 }], reason: 'Damaged on arrival, refund' },
    });
    expect(reason(early)?.reason).toBe('INVALID_STATE');
    await snapshot(ids, 'INSPECTED', 3, line(3, 2));
    const inspected = await getReturn(ret.id);
    expect(inspected).toMatchObject({ status: 'INSPECTED', lines: [{ receivedQty: 3, acceptedQty: 2 }] });

    const tooMany = await call('POST', `/admin/orders/returns/${ret.id}/settle`, {
      user: maker,
      payload: { expectedVersion: inspected.version, mode: 'REFUND', lines: [{ orderLineNo: 1, qty: 3 }], reason: 'Damaged on arrival, refund' },
    });
    expect(reason(tooMany)).toMatchObject({ reason: 'QTY_NOT_ELIGIBLE', eligible: 2 });
    const settled = await call('POST', `/admin/orders/returns/${ret.id}/settle`, {
      user: maker,
      payload: { expectedVersion: inspected.version, mode: 'REFUND', lines: [{ orderLineNo: 1, qty: 2 }], reason: 'Damaged on arrival, refund' },
    });
    expect(settled.statusCode, settled.body).toBe(200);
    const pending = data<Ret>(settled);
    expect(pending.status).toBe('SETTLEMENT_PENDING');
    const cnr = pending.creditNoteRequests?.[0];
    expect(cnr?.status).toBe('PENDING_APPROVAL');
    if (cnr === undefined) throw new Error('no request');

    const selfApprove = await call('POST', `/admin/invoices/credit-note-requests/${cnr.id}/approve`, {
      user: maker,
      idem: `cnr-${randomUUID()}`,
      payload: { expectedVersion: cnr.version },
    });
    expect(selfApprove.statusCode).toBe(403);
    const approvals = await Promise.all(
      Array.from({ length: 10 }, () =>
        call('POST', `/admin/invoices/credit-note-requests/${cnr.id}/approve`, {
          user: finance,
          idem: `cnr-${cnr.id}`,
          payload: { expectedVersion: cnr.version },
        }),
      ),
    );
    for (const r of approvals) expect(r.statusCode, r.body).toBe(200);
    const done = data<Cnr>(approvals[0]!);
    expect(done).toMatchObject({ status: 'APPROVED', creditOutcome: 'ISSUED' });
    expect(done.refundAmount).toBe(done.creditNoteAmount);
    const notes = await db().taxDocument.findMany({ where: { idempotencyKey: `cn:cnr:${cnr.id}` } });
    expect(notes).toHaveLength(1);
    const refunds = await db().orderRefundRequest.findMany({ where: { sourceRef: `cnr:${cnr.id}` } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]?.source).toBe('RETURN');
    expect(Math.round(Number(refunds[0]?.amount) * 100)).toBe(Number(notes[0]?.grandTotalPaise));
    expect((await outbox('order.refund_requested.v1', `cnr:${cnr.id}`)).length).toBe(1);

    const final = await getReturn(ret.id);
    expect(final.status).toBe('SETTLED');
    const closed = await call('POST', `/admin/orders/returns/${ret.id}/close`, {
      user: maker,
      payload: { expectedVersion: final.version },
    });
    expect(data<Ret>(closed).status).toBe('CLOSED');
  });

  it('RTO from the warehouse: created once, reject → back to RECEIVED, CREDIT_ONLY without invoice → 409, close', async () => {
    const order = await confirmedOrder([{ variantId: taxed, qty: 2 }]);
    const shipmentId = randomUUID();
    const ids = { orderId: order.id, shipmentId, returnId: randomUUID(), orderReturnId: null };
    const lines = [{ orderLineNo: 1, variantId: taxed, qty: 2, receivedQty: 2, acceptedQty: 2 }];
    await snapshot(ids, 'RECEIVED', 0, lines, 'RTO');
    await snapshot(ids, 'RECEIVED', 0, lines, 'RTO');
    const rows = await db().orderReturn.findMany({ where: { orderId: order.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'RTO', status: 'RECEIVED', expectId: ids.returnId });
    const id = rows[0]!.id;

    const s1 = data<Ret>(
      await call('POST', `/admin/orders/returns/${id}/settle`, {
        user: maker,
        payload: { expectedVersion: 0, mode: 'CREDIT_ONLY', lines: [{ orderLineNo: 1, qty: 2 }], reason: 'Failed delivery came back' },
      }),
    );
    const cnr = s1.creditNoteRequests?.[0];
    if (cnr === undefined) throw new Error('no request');
    const noInvoice = await call('POST', `/admin/invoices/credit-note-requests/${cnr.id}/approve`, {
      user: finance,
      idem: `cnr-${randomUUID()}`,
      payload: { expectedVersion: cnr.version },
    });
    expect(reason(noInvoice)?.reason).toBe('NO_INVOICE');
    const rejected = await call('POST', `/admin/invoices/credit-note-requests/${cnr.id}/reject`, {
      user: finance,
      payload: { expectedVersion: cnr.version, reason: 'No invoice: refund instead' },
    });
    expect(data<Cnr>(rejected).status).toBe('REJECTED');
    const back = await getReturn(id);
    expect(back.status).toBe('RECEIVED');

    const noReason = await call('POST', `/admin/orders/returns/${id}/close`, {
      user: maker,
      payload: { expectedVersion: back.version },
    });
    expect(noReason.statusCode).toBe(422);
    const closed = await call('POST', `/admin/orders/returns/${id}/close`, {
      user: maker,
      payload: { expectedVersion: back.version, reason: 'Refunded through the order cancellation' },
    });
    expect(data<Ret>(closed).status).toBe('CLOSED');
  });

  it('biological return needs biological rights + integrity note; warehouse cancel follows', async () => {
    const order = await confirmedOrder([{ variantId: cold, qty: 2 }]);
    const shipmentId = randomUUID();
    await delivered(order, shipmentId, [{ lineNo: 1, variantId: cold, qty: 2 }]);
    const ret = data<Ret & { biological: boolean }>(
      await call('POST', '/admin/orders/returns', {
        user: maker,
        idem: `ret-${randomUUID()}`,
        payload: { orderId: order.id, shipmentId, lines: [{ orderLineNo: 1, qty: 2 }], reasonCode: 'COLD_CHAIN_BREAK' },
      }),
    );
    expect(ret.biological).toBe(true);
    const plain = await call('POST', `/admin/orders/returns/${ret.id}/approve`, {
      user: approver,
      payload: { expectedVersion: 0, integrityNote: 'Logger shows 2–8 °C throughout' },
    });
    expect(plain.statusCode).toBe(403);
    expect(reason(plain)?.reason).toBe('BIOLOGICAL_APPROVAL_REQUIRED');
    const noNote = await call('POST', `/admin/orders/returns/${ret.id}/approve`, {
      user: bioApprover,
      payload: { expectedVersion: 0 },
    });
    expect(noNote.statusCode).toBe(422);
    const ok = await call('POST', `/admin/orders/returns/${ret.id}/approve`, {
      user: bioApprover,
      payload: { expectedVersion: 0, integrityNote: 'Logger shows 2–8 °C throughout' },
    });
    expect(data<Ret>(ok).status).toBe('APPROVED');
    const stale = await call('POST', `/admin/orders/returns/${ret.id}/cancel`, {
      user: maker,
      payload: { expectedVersion: 0, reason: 'Customer kept the goods' },
    });
    expect(reason(stale)?.reason).toBe('VERSION_CONFLICT');
    const ids = { orderId: order.id, shipmentId, returnId: randomUUID(), orderReturnId: ret.id };
    await snapshot(ids, 'CANCELLED', 1, [{ orderLineNo: 1, variantId: cold, qty: 2, receivedQty: 0, acceptedQty: 0 }]);
    expect((await getReturn(ret.id)).status).toBe('CANCELLED');
  });

  it('staff credit note: draft replay, submit, approve; a second over-credit is refused by the invoice cap', async () => {
    const order = await confirmedOrder([{ variantId: taxed, qty: 2 }]);
    const shipmentId = randomUUID();
    await issue(order.id, [{ lineNo: 1, qty: 2 }], shipmentId);
    await delivered(order, shipmentId, [{ lineNo: 1, variantId: taxed, qty: 2 }]);
    const payload = {
      orderId: order.id,
      shipmentId,
      lines: [{ orderLineNo: 1, qty: 2 }],
      mode: 'REFUND',
      reasonCode: 'PRICE_CORRECTION',
      reason: 'Billed at the old list price',
    };
    const key = `cnr-${randomUUID()}`;
    const [a, b] = await Promise.all([
      call('POST', '/admin/invoices/credit-note-requests', { user: maker, idem: key, payload }),
      call('POST', '/admin/invoices/credit-note-requests', { user: maker, idem: key, payload }),
    ]);
    expect(data<Cnr>(a!).id).toBe(data<Cnr>(b!).id);
    const draft = data<Cnr>(a!);
    expect(draft.status).toBe('DRAFT');
    const sub = data<Cnr>(
      await call('POST', `/admin/invoices/credit-note-requests/${draft.id}/submit`, {
        user: maker,
        payload: { expectedVersion: draft.version },
      }),
    );
    const approved = await call('POST', `/admin/invoices/credit-note-requests/${sub.id}/approve`, {
      user: finance,
      idem: `cnr-${randomUUID()}`,
      payload: { expectedVersion: sub.version },
    });
    expect(data<Cnr>(approved)).toMatchObject({ status: 'APPROVED', creditOutcome: 'ISSUED' });

    const again = data<Cnr>(
      await call('POST', '/admin/invoices/credit-note-requests', { user: maker, idem: `cnr-${randomUUID()}`, payload }),
    );
    const s2 = data<Cnr>(
      await call('POST', `/admin/invoices/credit-note-requests/${again.id}/submit`, {
        user: maker,
        payload: { expectedVersion: again.version },
      }),
    );
    const over = await call('POST', `/admin/invoices/credit-note-requests/${s2.id}/approve`, {
      user: finance,
      idem: `cnr-${randomUUID()}`,
      payload: { expectedVersion: s2.version },
    });
    expect(over.statusCode).toBe(409);
    expect(reason(over)?.reason).toBe('CREDIT_INVALID');
    const still = await db().creditNoteRequest.findUniqueOrThrow({ where: { id: s2.id } });
    expect(still.status).toBe('PENDING_APPROVAL');
  });
});
