import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, TEMPLATE, buildTestApp, call, data, grantAt, members, randomCode, staff } from './harness.js';

/** D-78 N03 approvals inbox, N24 integrations, N25 audit, N29 numbering, C53 me. */
let app: FastifyInstance;
let W = '';
let W2 = '';
const admin = staff(['warehouse.view', 'warehouse.create', 'warehouse.configure']);
const me = staff([]);
const other = staff([]);
const db = () => app.diContainer.resolve('db');
const tag = randomUUID().slice(0, 6).toUpperCase();
const wh = async (name: string) => {
  const id = data<{ id: string }>(
    await call(app, 'POST', '/admin/warehouses', admin, {
      code: randomCode('st'),
      name,
      type: 'DEPOT',
      addressLine: 'Plot 5, Auto Nagar',
      city: 'Eluru',
      district: 'Eluru',
      stateCode: '37',
      pinCode: '534007',
      temperatureClasses: ['AMB'],
    }),
  ).id;
  await db().wmsWarehouse.update({ where: { id }, data: { status: 'ACTIVE' } });
  return id;
};

interface InboxItem {
  subject: string;
  refNo: string;
  status: string;
  approverRole: string;
  requestedBy: { id: string };
}

describe.skipIf(DB_URL === undefined)('D-78 setup reads against Postgres', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    W = await wh('IT Setup Hub');
    W2 = await wh('IT Setup Hub 2');
    grantAt(me, W, ['warehouse.view']);
    grantAt(other, W2, ['warehouse.view']);
    members.set(W, new Map([[me, { roleId: TEMPLATE.id, roleKey: 'picker' }]]));
    const now = Date.now();
    await db().wmsStockAdjustment.create({
      data: {
        adjNo: `ADJ-T${tag}`,
        warehouseId: W,
        lines: [],
        totalUnits: 4,
        reasonCode: 'DAMAGED',
        status: 'PENDING_APPROVAL',
        idempotencyKey: randomUUID(),
        requestedBy: me,
        createdAt: new Date(now - 60_000),
      },
    });
    await db().wmsLabelReprintRequest.create({
      data: { warehouseId: W, codes: [`FX-${tag}-0001`], reason: 'Torn label', status: 'REJECTED', requestedBy: me, decidedAt: new Date() },
    });
    await db().wmsFloorApproval.create({
      data: { approvalNo: `OVR-T${tag}`, taskId: randomUUID(), warehouseId: W2, type: 'OVERRIDE', binId: randomUUID(), reasonCode: 'BIN_FULL', requestedBy: other },
    });
    // An audit row by a team member, and one by an outsider.
    await db().wmsAuditLog.createMany({
      data: [
        { actorUserId: me, action: 'staff.test_event', targetType: 'warehouse', targetId: W },
        { actorUserId: other, action: 'staff.test_event', targetType: 'warehouse', targetId: W2 },
      ],
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('N03: only my requests, newest first, mapped statuses, filters, page + total', async () => {
    const res = await call(app, 'GET', '/wms/approvals/inbox', me);
    expect(res.statusCode, res.body).toBe(200);
    const items = data<InboxItem[]>(res);
    expect(items.map((i) => i.subject)).toEqual(['LABEL_REPRINT', 'STOCK_ADJUSTMENT']);
    expect(items[0]).toMatchObject({ status: 'REJECTED', refNo: `FX-${tag}-0001`, requestedBy: { id: me } });
    expect(items[1]).toMatchObject({ status: 'PENDING', approverRole: 'ADMIN' });
    expect((JSON.parse(res.body) as { meta: { total: number } }).meta.total).toBe(2);
    const pending = data<InboxItem[]>(await call(app, 'GET', '/wms/approvals/inbox?status=PENDING', me));
    expect(pending.map((i) => i.subject)).toEqual(['STOCK_ADJUSTMENT']);
    const floor = data<InboxItem[]>(await call(app, 'GET', '/wms/approvals/inbox?subject=PUTAWAY_OVERRIDE', other));
    expect(floor).toHaveLength(1);
    expect((await call(app, 'GET', `/wms/approvals/inbox?warehouseId=${W2}`, me)).statusCode).toBe(404);
  });

  it('N24: integration rows with honest states', async () => {
    const rows = data<{ key: string; state: string }[]>(await call(app, 'GET', `/wms/integrations/status?warehouseId=${W}`, me));
    expect(rows.map((r) => r.key)).toEqual(['ERP', 'PAYMENT_GATEWAY', 'EWAY_API', 'EINVOICE_API', 'IOT_GATEWAY', 'LABEL_PRINTER', 'SMS', 'WHATSAPP']);
    expect(rows.find((r) => r.key === 'IOT_GATEWAY')?.state).toBe('NOT_CONFIGURED');
  });

  it('N25: scoped callers see their team only; admins see all', async () => {
    const mine = data<{ actor: { id: string } | null; event: string }[]>(
      await call(app, 'GET', `/wms/audit?warehouseId=${W}&entityType=warehouse`, me),
    );
    expect(mine.some((r) => r.actor?.id === me && r.event === 'staff.test_event')).toBe(true);
    expect(mine.some((r) => r.actor?.id === other)).toBe(false);
    const all = await call(app, 'GET', '/admin/wms/audit?entityType=warehouse', admin);
    expect(all.statusCode, all.body).toBe(200);
    expect(data<{ actor: { id: string } | null }[]>(all).some((r) => r.actor?.id === other)).toBe(true);
    expect((await call(app, 'GET', '/wms/audit?from=2026-01-01&to=2026-12-01', me)).statusCode).toBe(422);
  });

  it('N29 numbering + C53 me fields', async () => {
    const series = data<{ key: string; example: string; resetsEvery: string }[]>(await call(app, 'GET', '/wms/settings/numbering', me));
    expect(series.find((s) => s.key === 'GRN')?.example).toMatch(/^GRN-\d{4}-0001$/);
    expect(series.find((s) => s.key === 'WV')?.resetsEvery).toBe('DAY');
    const m = data<{ user: { employeeCode: string | null; jobTitle: string | null }; preferences: { dateFormat: string } | null; defaultWarehouseId: string }>(
      await call(app, 'GET', '/wms/me', me),
    );
    expect(m.user.employeeCode).toBe('EMP-0001');
    expect(m.preferences?.dateFormat).toBe('DD/MM/YYYY');
    expect(m.defaultWarehouseId).toBe(W);
  });
});
