import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_URL, TEMPLATE, buildTestApp, call, data, errorOf, grantAt, members, randomCode, staff } from './harness.js';

/** D-78 N01 team summary, N02 one task list, D12 free-form team task (four-eyes close, versions). */
let app: FastifyInstance;
let W = '';
const sup = staff(['warehouse.view', 'warehouse.create', 'warehouse.configure', 'fulfilment.supervise']);
const sup2 = staff(['warehouse.view', 'fulfilment.supervise']);
const w1 = staff([]);
const outsider = randomUUID();
const idem = (k = randomUUID()) => ({ 'idempotency-key': k });
const db = () => app.diContainer.resolve('db');

interface Task {
  id: string;
  taskNo: string;
  status: string;
  version: number;
  assignee: { id: string } | null;
}
interface Row {
  taskId: string;
  type: string;
  status: string;
  slaState: string | null;
}

describe.skipIf(DB_URL === undefined)('D-78 team tasks against Postgres', () => {
  let task: Task;

  beforeAll(async () => {
    app = await buildTestApp();
    W = data<{ id: string }>(
      await call(app, 'POST', '/admin/warehouses', sup, {
        code: randomCode('tt'),
        name: 'IT Team Hub',
        type: 'DEPOT',
        addressLine: 'Plot 3, Auto Nagar',
        city: 'Eluru',
        district: 'Eluru',
        stateCode: '37',
        pinCode: '534007',
        temperatureClasses: ['AMB'],
      }),
    ).id;
    await db().wmsWarehouse.update({ where: { id: W }, data: { status: 'ACTIVE' } });
    grantAt(w1, W, ['warehouse.view']);
    members.set(W, new Map([[w1, { roleId: TEMPLATE.id, roleKey: 'picker' }]]));
    // An overdue cycle count led by w1 (another source of the same list).
    await db().wmsCountTask.create({
      data: {
        countNo: randomCode('CC-T'),
        warehouseId: W,
        countType: 'BIN',
        scope: {},
        scopeLabel: 'Bin T1',
        binIds: [],
        blind: true,
        counterId: w1,
        counterIds: [w1],
        dueAt: new Date(Date.now() - 3_600_000),
        createdBy: sup,
      },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('D12 create: idempotent, assignee must be on the team', async () => {
    const key = randomUUID();
    const body = { warehouseId: W, title: 'Clean dock 2', assigneeId: w1, priority: 'HIGH', items: [{ label: 'Sweep' }] };
    const res = await call(app, 'POST', '/wms/team/tasks', sup, body, idem(key));
    expect(res.statusCode, res.body).toBe(201);
    task = data<Task>(res);
    expect(task.taskNo).toMatch(/^TT-\d{4}-\d{4}$/);
    expect(task.status).toBe('OPEN');
    const again = data<Task>(await call(app, 'POST', '/wms/team/tasks', sup, body, idem(key)));
    expect(again.id).toBe(task.id);
    const bad = await call(app, 'POST', '/wms/team/tasks', sup, { ...body, assigneeId: outsider }, idem());
    expect(bad.statusCode).toBe(422);
    expect(errorOf(bad).details).toMatchObject({ reason: 'NOT_A_MEMBER' });
    expect((await call(app, 'POST', '/wms/team/tasks', w1, body, idem())).statusCode).toBe(403);
  });

  it('N02 one list across sources, type filter, SLA state', async () => {
    const res = await call(app, 'GET', `/wms/team/tasks?warehouseId=${W}`, sup);
    expect(res.statusCode, res.body).toBe(200);
    const rows = data<Row[]>(res);
    expect(rows.map((r) => r.type).sort()).toEqual(['COUNT', 'GENERAL']);
    expect(rows[0]?.type).toBe('COUNT');
    expect(rows[0]?.slaState).toBe('OVERDUE');
    expect((JSON.parse(res.body) as { meta: { total: number } }).meta.total).toBe(2);
    const counts = data<Row[]>(await call(app, 'GET', `/wms/team/tasks?warehouseId=${W}&type=COUNT`, sup));
    expect(counts).toHaveLength(1);
    expect((await call(app, 'GET', `/wms/team/tasks?warehouseId=${W}`, w1)).statusCode).toBe(403);
    expect((await call(app, 'GET', `/wms/team/tasks?warehouseId=${W}&page=60`, sup)).statusCode).toBe(422);
  });

  it('D12 status flow: assignee starts + submits, cannot close; versions race', async () => {
    const start = await call(app, 'PATCH', `/wms/team/tasks/${task.id}`, w1, { expectedVersion: 0, status: 'IN_PROGRESS' });
    expect(start.statusCode, start.body).toBe(200);
    expect((await call(app, 'PATCH', `/wms/team/tasks/${task.id}`, w1, { expectedVersion: 1, title: 'Other' })).statusCode).toBe(403);
    const [a, b] = await Promise.all([
      call(app, 'PATCH', `/wms/team/tasks/${task.id}`, w1, { expectedVersion: 1, status: 'NEEDS_REVIEW' }),
      call(app, 'PATCH', `/wms/team/tasks/${task.id}`, sup, { expectedVersion: 1, priority: 'URGENT' }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    let t = data<Task>(await call(app, 'GET', `/wms/team/tasks/${task.id}`, w1));
    if (t.status !== 'NEEDS_REVIEW')
      t = data<Task>(await call(app, 'PATCH', `/wms/team/tasks/${task.id}`, w1, { expectedVersion: t.version, status: 'NEEDS_REVIEW' }));
    expect((await call(app, 'PATCH', `/wms/team/tasks/${task.id}`, w1, { expectedVersion: t.version, status: 'DONE' })).statusCode).toBe(403);
    const done = await call(app, 'PATCH', `/wms/team/tasks/${task.id}`, sup2, { expectedVersion: t.version, status: 'DONE', note: 'Checked' });
    expect(done.statusCode, done.body).toBe(200);
    expect(data<Task>(done).status).toBe('DONE');
    const cancel = await call(app, 'POST', `/wms/team/tasks/${task.id}/cancel`, sup, { reason: 'Not needed now', expectedVersion: data<Task>(done).version });
    expect(cancel.statusCode).toBe(409);
    const audit = await db().wmsAuditLog.findMany({ where: { targetId: task.id }, orderBy: { id: 'asc' } });
    expect(audit.map((r) => r.action)).toEqual(
      expect.arrayContaining(['team_task.created', 'team_task.in_progress', 'team_task.needs_review', 'team_task.done']),
    );
  });

  it('N01 summary: team, open / done today, at risk, areas', async () => {
    const res = await call(app, 'GET', `/wms/team/summary?warehouseId=${W}`, w1);
    expect(res.statusCode, res.body).toBe(200);
    const s = data<{
      team: { total: number; byRole: { roleKey: string; count: number }[] };
      tasks: { open: number; completedToday: number; slaAtRisk: number; byArea: { area: string; open: number; done: number }[] };
    }>(res);
    expect(s.team.total).toBe(1);
    expect(s.tasks.completedToday).toBe(1);
    expect(s.tasks.open).toBe(1);
    expect(s.tasks.slaAtRisk).toBe(1);
    expect(s.tasks.byArea.find((a) => a.area === 'GENERAL')).toMatchObject({ open: 0, done: 1 });
    expect(s.tasks.byArea.find((a) => a.area === 'COUNT')).toMatchObject({ open: 1, done: 0 });
  });

  it('D12 cancel an open task (supervisor, reason)', async () => {
    const t = data<Task>(await call(app, 'POST', '/wms/team/tasks', sup, { warehouseId: W, title: 'Label shelf B' }, idem()));
    const res = await call(app, 'POST', `/wms/team/tasks/${t.id}/cancel`, sup, { reason: 'Duplicate request', expectedVersion: 0 });
    expect(res.statusCode, res.body).toBe(200);
    expect(data<Task>(res).status).toBe('CANCELLED');
    expect((await call(app, 'GET', `/wms/team/tasks/${t.id}`, w1)).statusCode).toBe(404);
  });
});
