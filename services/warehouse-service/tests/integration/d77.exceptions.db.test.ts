import { randomUUID } from 'node:crypto';

import { istToday } from '@farmx/common/stats';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, buildTestApp, call, data, errorOf, members, outbox, randomCode, staff } from './harness.js';

/** D-77 W15: exception workflow, SLA rules (working minutes), escalation sweep, analysis. */
let app: FastifyInstance;
const KEYS = [
  'warehouse.view',
  'warehouse.create',
  'warehouse.configure',
  'inventory.exception_raise',
  'inventory.exception_approve',
  'fulfilment.view',
  'fulfilment.manage',
];
const raiser = staff(KEYS);
const investigator = staff(KEYS);
const approver = staff(KEYS);
const T = istToday();
let W = '';
const TYPE = 'TRANSFER_VARIANCE';
const SEV = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'][Math.floor(Math.random() * 4)] ?? 'HIGH';

interface Ex {
  id: string;
  status: string;
  version: number;
  slaDueAt: string;
  createdAt: string;
  links: unknown[];
}
const raise = async (title = 'Transfer short by 2 cartons') => {
  const r = await call(app, 'POST', '/admin/wms/fulfilment/exceptions', raiser, {
    type: TYPE,
    severity: SEV,
    warehouseId: W,
    title,
    links: [{ refType: 'TRANSFER', refId: `TR-${randomUUID().slice(0, 8)}`, label: 'Transfer' }],
  });
  expect(r.statusCode, r.body).toBe(201);
  return data<Ex>(r);
};
const get = async (id: string) => data<Ex & Record<string, unknown>>(await call(app, 'GET', `/admin/wms/fulfilment/exceptions/${id}`, raiser));
const post = (user: string, id: string, step: string, body: object) =>
  call(app, 'POST', `/admin/wms/fulfilment/exceptions/${id}/${step}`, user, body);

describe.skipIf(DB_URL === undefined)('D-77 W15 exceptions (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', raiser, {
        code: randomCode('ex'),
        name: 'Exception depot',
        type: 'DEPOT',
        addressLine: 'Plot 9, Industrial Estate',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: '534001',
        temperatureClasses: ['AMB'],
      }),
    ).id;
    // The rule key is global: start from a clean row for this type × severity.
    await app.diContainer.resolve('db').wmsExceptionRule.deleteMany({ where: { type: TYPE, severity: SEV as never } });
  });
  afterAll(async () => {
    await app.close();
  });

  it('SLA rule: create once, version-checked change, unknown permission 422, GLOBAL only', async () => {
    const url = `/admin/wms/fulfilment/exception-rules/${TYPE}/${SEV}`;
    const body = { ownerPermission: 'fulfilment.manage', slaMinutes: 120, escalationPermission: 'inventory.exception_approve' };
    const made = await Promise.all(Array.from({ length: 5 }, () => call(app, 'PUT', url, raiser, body)));
    expect(made.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(made.filter((r) => r.statusCode === 409)).toHaveLength(4);
    const v = data<{ version: number }>(made.find((r) => r.statusCode === 200) ?? made[0]!).version;
    expect((await call(app, 'PUT', url, raiser, { ...body, expectedVersion: v + 5 })).statusCode).toBe(409);
    expect((await call(app, 'PUT', url, raiser, { ...body, ownerPermission: 'made.up' })).statusCode).toBe(422);
    expect((await call(app, 'PUT', url, staff(['fulfilment.view']), body)).statusCode).toBe(403);
    const ok = await call(app, 'PUT', url, raiser, { ...body, expectedVersion: v });
    expect(ok.statusCode, ok.body).toBe(200);
    const listed = data<{ items: { type: string; severity: string }[] }>(await call(app, 'GET', '/admin/wms/fulfilment/exception-rules', raiser));
    expect(listed.items.some((r) => r.type === TYPE && r.severity === SEV)).toBe(true);
  });

  it('raise: due time = 120 working minutes on the warehouse calendar; links; unknown vendor 422', async () => {
    const e = await raise();
    const expected = await app.diContainer.resolve('calendarService').addWorkingMinutes(W, new Date(e.createdAt), 120);
    expect(Math.abs(new Date(e.slaDueAt).getTime() - expected.getTime())).toBeLessThan(5_000);
    expect((await get(e.id)).links).toHaveLength(1);
    const bad = await call(app, 'POST', '/admin/wms/fulfilment/exceptions', raiser, { type: TYPE, warehouseId: W, title: 'Vendor short', vendorId: randomUUID() });
    expect(bad.statusCode).toBe(422);
    const link = (e.links[0] as { refType: string; refId: string } | undefined) ?? (await get(e.id)).links[0] as { refType: string; refId: string };
    const byLink = data<{ id: string }[]>(
      await call(app, 'GET', `/admin/wms/fulfilment/exceptions?status=all&refType=${link.refType}&refId=${link.refId}`, raiser),
    );
    expect(byLink.map((x) => x.id)).toEqual([e.id]);
  });

  it('assign → investigate → SoD → send back → approve once under 10 parallel approvals', async () => {
    const e = await raise();
    let r = await post(raiser, e.id, 'assign', { userId: investigator, expectedVersion: e.version });
    expect(errorOf(r).details?.reason).toBe('NOT_A_MEMBER');
    members.set(W, new Map([[investigator, { roleId: randomUUID(), roleKey: 'picker' }]]));
    r = await post(raiser, e.id, 'assign', { userId: investigator, expectedVersion: e.version });
    expect(r.statusCode, r.body).toBe(200);
    expect((await outbox(app, 'warehouse.user_notice.v1', W)).some((n) => n.userId === investigator)).toBe(true);
    let cur = await get(e.id);
    expect(cur.status).toBe('IN_REVIEW');
    const findings = { rootCauseCode: 'HANDLING_DAMAGE', correctiveAction: 'Retrain loaders on carton stacking', costImpactPaise: 125_000 };
    r = await post(investigator, e.id, 'investigation', { ...findings, expectedVersion: cur.version });
    expect(r.statusCode, r.body).toBe(200);
    cur = await get(e.id);
    expect(cur.status).toBe('PENDING_APPROVAL');
    // No side door out of PENDING_APPROVAL.
    const patched = await call(app, 'PATCH', `/admin/wms/fulfilment/exceptions/${e.id}`, raiser, { status: 'OPEN', expectedVersion: cur.version });
    expect(errorOf(patched).details?.reason).toBe('PENDING_APPROVAL');
    expect((await post(raiser, e.id, 'resolve', { action: 'NO_ACTION' })).statusCode).toBe(409);
    for (const who of [raiser, investigator])
      expect(errorOf(await post(who, e.id, 'approve', { expectedVersion: cur.version })).details?.reason).toBe('SOD_VIOLATION');
    r = await post(approver, e.id, 'return', { reason: 'Attach the loading photos', expectedVersion: cur.version });
    expect(r.statusCode, r.body).toBe(200);
    cur = await get(e.id);
    expect(cur.status).toBe('IN_REVIEW');
    await post(investigator, e.id, 'investigation', { ...findings, evidenceKeys: ['wms_evidence/x.jpg'], expectedVersion: cur.version });
    cur = await get(e.id);
    const all = await Promise.all(Array.from({ length: 10 }, () => post(approver, e.id, 'approve', { expectedVersion: cur.version })));
    expect(all.filter((x) => x.statusCode === 200)).toHaveLength(1);
    expect(all.filter((x) => x.statusCode === 409)).toHaveLength(9);
    const done = await get(e.id);
    expect(done.status).toBe('RESOLVED');
    expect(done.investigation).toMatchObject({ rootCauseCode: 'HANDLING_DAMAGE', costImpactPaise: 125_000 });
    const hist = data<{ items: { action: string }[] }>(await call(app, 'GET', `/admin/wms/fulfilment/exceptions/${e.id}/history`, raiser));
    expect(hist.items.map((h) => h.action)).toEqual(
      expect.arrayContaining(['exception.raised', 'exception.assigned', 'exception.investigated', 'exception.returned', 'exception.approved']),
    );
  });

  it('cancel: terminal, one winner under 10 parallel cancels, then nothing else applies', async () => {
    const e = await raise('Raised against the wrong transfer');
    const all = await Promise.all(
      Array.from({ length: 10 }, () => post(raiser, e.id, 'cancel', { reason: 'Raised in error', expectedVersion: e.version })),
    );
    expect(all.filter((x) => x.statusCode === 200)).toHaveLength(1);
    const cur = await get(e.id);
    expect(cur.status).toBe('CANCELLED');
    expect((await post(raiser, e.id, 'escalate', { reason: 'Too late now', expectedVersion: cur.version })).statusCode).toBe(409);
  });

  it('escalation: overdue case escalates once across parallel sweeps; manual escalation goes up a level', async () => {
    const e = await raise('Overdue variance');
    const db = app.diContainer.resolve('db');
    await db.wmsException.update({ where: { id: e.id }, data: { slaDueAt: new Date('2000-01-01T00:00:00Z') } }); // first in the sweep's oldest-first batch
    const flow = app.diContainer.resolve('fulfilmentExceptionFlow');
    await Promise.all([flow.sweepEscalations(), flow.sweepEscalations(), flow.sweepEscalations()]);
    const events = (await outbox(app, 'warehouse.exception_escalated.v1', W)).filter((x) => x.exceptionId === e.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: 1, auto: true, permission: 'inventory.exception_approve' });
    const cur = await get(e.id);
    expect(cur.escalation).toMatchObject({ level: 1 });
    const r = await post(raiser, e.id, 'escalate', { reason: 'Dock blocked, need manager', expectedVersion: cur.version });
    expect(r.statusCode, r.body).toBe(200);
    expect(((await get(e.id)).escalation as { level: number }).level).toBe(2);
    const overdue = data<{ id: string }[]>(await call(app, 'GET', `/admin/wms/fulfilment/exceptions?warehouseId=${W}&slaState=OVERDUE`, raiser));
    expect(overdue.map((x) => x.id)).toContain(e.id);
  });

  it('KPIs + analysis (range required, ≤ 92 days) + CSV', async () => {
    const k = data<{ pendingApproval: number; resolvedWithinSlaPct: number | null }>(
      await call(app, 'GET', `/admin/wms/fulfilment/exceptions/kpis?warehouseId=${W}`, raiser),
    );
    expect(k.resolvedWithinSlaPct).toBe(100);
    const a = data<{ totals: { raised: number; resolved: number; cancelled: number; costImpactPaise: number }; byRootCause: { key: string | null }[] }>(
      await call(app, 'GET', `/admin/wms/fulfilment/exceptions/analysis?from=${T}&to=${T}&warehouseId=${W}`, raiser),
    );
    expect(a.totals).toMatchObject({ raised: 4, resolved: 1, cancelled: 1, costImpactPaise: 125_000 });
    expect(a.byRootCause.map((g) => g.key)).toContain('HANDLING_DAMAGE');
    expect((await call(app, 'GET', `/admin/wms/fulfilment/exceptions/analysis?from=2026-01-01&to=2026-12-31`, raiser)).statusCode).toBe(422);
    expect((await call(app, 'GET', '/admin/wms/fulfilment/exceptions/analysis', raiser)).statusCode).toBe(422);
    const csv = await call(app, 'GET', `/admin/wms/fulfilment/exceptions/analysis/export.csv?from=${T}&to=${T}&warehouseId=${W}`, raiser);
    expect(csv.statusCode).toBe(200);
    expect(csv.body).toContain('HANDLING_DAMAGE');
  });
});
