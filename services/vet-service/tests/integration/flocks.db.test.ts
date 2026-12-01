import { randomUUID } from 'node:crypto';

import type { Database } from '@farmx/database/client';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { addDays, todayIst } from '../../src/middleware/http.js';
import { ALL_TRANSITIONS } from '../../src/transitions.js';
import {
  DB_URL,
  buildTestApp,
  call,
  data,
  errorOf,
  farmer,
  newFarm,
  staffUser,
} from './harness.js';

/**
 * D-63 phase 1 against Postgres: farm security (IDOR → 404), the bird-count ledger (exact under
 * ×10 concurrency, corrections, as-of counts), idempotency, locks (archive vs placement), the
 * reconcile lock, state-machine triggers and append-only tables.
 */
const suite = DB_URL === undefined ? describe.skip : describe;

let app: FastifyInstance;
let db: Database;
const A = farmer();
const B = farmer();
const farmA = newFarm(A);
const farmB = newFarm(B);
const pendingFarm = newFarm(A, 'PENDING_REVIEW');
const today = todayIst();
const key = () => `k-${randomUUID()}`;

interface Flock {
  id: string;
  currentCount: number;
  status: string;
  version: number;
}

suite('vet-service phase 1: sheds, flocks, bird-count ledger (Postgres)', () => {
  beforeAll(async () => {
    app = await buildTestApp();
    db = app.diContainer.resolve('db');
  });
  afterAll(async () => {
    await app.close();
  });

  const createShed = (token: string, farmId: string, name: string) =>
    call(app, 'POST', `/vet/farms/${farmId}/sheds`, token, { name, housing: 'CAGE' });
  const place = (token: string, shedId: string, body: Record<string, unknown> = {}) =>
    call(app, 'POST', `/vet/sheds/${shedId}/flocks`, token, {
      birdType: 'LAYER',
      placedOn: addDays(today, -60),
      ageAtPlacementDays: 126,
      initialStrength: 1000,
      ...body,
    });
  const adjust = (
    token: string,
    flockId: string,
    body: Record<string, unknown>,
    k: string = key(),
  ) =>
    call(app, 'POST', `/vet/flocks/${flockId}/adjustments`, token, body, { 'idempotency-key': k });
  const newFlock = async (body: Record<string, unknown> = {}) => {
    const shed = data<{ id: string }>(
      await createShed(A, farmA, `Shed ${randomUUID().slice(0, 8)}`),
    );
    const res = await place(A, shed.id, body);
    expect(res.statusCode).toBe(201);
    return { shedId: shed.id, flock: data<Flock>(res) };
  };
  const ledgerSum = async (flockId: string): Promise<number> => {
    const rows = await db.$queryRawUnsafe<{ s: number }[]>(
      'SELECT COALESCE(SUM(delta), 0)::int AS s FROM vet_flock_adjustments WHERE "flockId" = $1::uuid',
      flockId,
    );
    return rows[0]?.s ?? 0;
  };
  const countOf = async (flockId: string): Promise<number> =>
    data<Flock>(await call(app, 'GET', `/vet/flocks/${flockId}`, A)).currentCount;

  it('farm security: staff are refused, another farm answers 404 everywhere', async () => {
    const { shedId, flock } = await newFlock();
    expect((await call(app, 'GET', `/vet/farms/${farmA}/sheds`, staffUser())).statusCode).toBe(403);
    expect((await call(app, 'GET', `/vet/farms/${farmA}/sheds`, null)).statusCode).toBe(401);
    const probes = [
      call(app, 'GET', `/vet/farms/${farmA}/sheds`, B),
      call(app, 'GET', `/vet/farms/${farmA}/flocks`, B),
      call(app, 'POST', `/vet/farms/${farmA}/sheds`, B, { name: 'Intruder' }),
      call(app, 'PATCH', `/vet/sheds/${shedId}`, B, { name: 'x' }, { 'if-match': '0' }),
      call(app, 'POST', `/vet/sheds/${shedId}/archive`, B),
      place(B, shedId),
      call(app, 'GET', `/vet/flocks/${flock.id}`, B),
      call(app, 'PATCH', `/vet/flocks/${flock.id}`, B, { breed: 'x' }, { 'if-match': '0' }),
      call(app, 'POST', `/vet/flocks/${flock.id}/close`, B, { status: 'SOLD' }),
      adjust(B, flock.id, { type: 'MORTALITY', effectiveDate: today, count: 1 }),
      call(app, 'GET', `/vet/flocks/${flock.id}/adjustments`, B),
      call(app, 'PUT', `/vet/flocks/${flock.id}/production/${today}`, B, { eggsCollected: 1 }),
      call(app, 'GET', `/vet/flocks/${flock.id}/trend`, B),
      call(app, 'GET', `/vet/farms/${randomUUID()}/sheds`, A),
    ];
    for (const res of await Promise.all(probes)) expect(res.statusCode).toBe(404);
    // B's own farm still works.
    expect((await createShed(B, farmB, 'Shed 1')).statusCode).toBe(201);
    expect(await countOf(flock.id)).toBe(1000);
  });

  it('writes need an ACTIVE farm; reads do not', async () => {
    const res = await createShed(A, pendingFarm, 'Shed 1');
    expect(res.statusCode).toBe(409);
    expect(errorOf(res).details?.reason).toBe('FARM_NOT_ACTIVE');
    expect((await call(app, 'GET', `/vet/farms/${pendingFarm}/sheds`, A)).statusCode).toBe(200);
  });

  it('shed names are unique per farm (case-insensitive) until archived', async () => {
    const name = `Shed ${randomUUID().slice(0, 6)}`;
    const first = data<{ id: string }>(await createShed(A, farmA, name));
    const dup = await createShed(A, farmA, name.toUpperCase());
    expect(dup.statusCode).toBe(409);
    expect(errorOf(dup).details?.reason).toBe('SHED_NAME_TAKEN');
    expect((await call(app, 'POST', `/vet/sheds/${first.id}/archive`, A)).statusCode).toBe(200);
    expect((await createShed(A, farmA, name)).statusCode).toBe(201);
  });

  it('×10 parallel placements into one shed → exactly one flock (SHED_OCCUPIED)', async () => {
    const shed = data<{ id: string }>(
      await createShed(A, farmA, `Shed ${randomUUID().slice(0, 8)}`),
    );
    const results = await Promise.all(Array.from({ length: 10 }, () => place(A, shed.id)));
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    for (const r of results.filter((x) => x.statusCode !== 201)) {
      expect(r.statusCode).toBe(409);
      expect(errorOf(r).details?.reason).toBe('SHED_OCCUPIED');
    }
    expect(await db.flock.count({ where: { shedId: shed.id } })).toBe(1);
  });

  it('×10 parallel ledger entries keep the live count exact (= initial + Σ ledger)', async () => {
    const { flock } = await newFlock();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        adjust(A, flock.id, { type: 'MORTALITY', effectiveDate: addDays(today, -i), count: i + 1 }),
      ),
    );
    for (const r of results) expect(r.statusCode).toBe(201);
    expect(await countOf(flock.id)).toBe(1000 - 55);
    expect(1000 + (await ledgerSum(flock.id))).toBe(945);
  });

  it('a second MORTALITY of a day → USE_CORRECTION; the correction lands on its day', async () => {
    const { flock } = await newFlock();
    const first = await adjust(A, flock.id, { type: 'MORTALITY', effectiveDate: today, count: 38 });
    const mortalityId = data<{ id: string }>(first).id;
    const again = await adjust(A, flock.id, { type: 'MORTALITY', effectiveDate: today, count: 30 });
    expect(again.statusCode).toBe(409);
    expect(errorOf(again).details).toMatchObject({
      reason: 'USE_CORRECTION',
      adjustmentId: mortalityId,
    });

    const noReason = await adjust(A, flock.id, {
      type: 'CORRECTION',
      effectiveDate: today,
      delta: 8,
      correctsType: 'MORTALITY',
    });
    expect(noReason.statusCode).toBe(422);
    const wrongDay = await adjust(A, flock.id, {
      type: 'CORRECTION',
      effectiveDate: addDays(today, -1),
      delta: 8,
      correctsType: 'MORTALITY',
      correctsAdjustmentId: mortalityId,
      reason: 'counted twice',
    });
    expect(wrongDay.statusCode).toBe(422);
    const fix = await adjust(A, flock.id, {
      type: 'CORRECTION',
      effectiveDate: today,
      delta: 8,
      correctsType: 'MORTALITY',
      correctsAdjustmentId: mortalityId,
      reason: 'counted twice',
    });
    expect(fix.statusCode).toBe(201);
    expect(await countOf(flock.id)).toBe(970);
    const trend = data<{ days: { date: string; deaths: number | null }[] }>(
      await call(app, 'GET', `/vet/flocks/${flock.id}/trend?days=7`, A),
    );
    expect(trend.days.at(-1)).toMatchObject({ date: today, deaths: 30 });
    expect(
      await db.vetAuditLog.count({
        where: { targetType: 'flock_adjustment', targetId: data<{ id: string }>(fix).id },
      }),
    ).toBe(1);
  });

  it('Idempotency-Key: ×5 parallel retries → one entry, the same response; other body → 422', async () => {
    const { flock } = await newFlock();
    const k = key();
    const body = { type: 'CULL', effectiveDate: today, count: 3 };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => adjust(A, flock.id, body, k)),
    );
    for (const r of results) expect(r.statusCode).toBe(201);
    expect(new Set(results.map((r) => data<{ id: string }>(r).id)).size).toBe(1);
    expect(results.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(4);
    expect(await countOf(flock.id)).toBe(997);
    expect((await adjust(A, flock.id, { ...body, count: 4 }, k)).statusCode).toBe(422);
    const noKey = await call(app, 'POST', `/vet/flocks/${flock.id}/adjustments`, A, body);
    expect(noKey.statusCode).toBe(400);
  });

  it('dates must be placedOn..today (IST); a closed flock takes no changes', async () => {
    const { flock } = await newFlock();
    const future = await adjust(A, flock.id, {
      type: 'CULL',
      effectiveDate: addDays(today, 1),
      count: 1,
    });
    expect(future.statusCode).toBe(422);
    const early = await adjust(A, flock.id, {
      type: 'CULL',
      effectiveDate: addDays(today, -61),
      count: 1,
    });
    expect(early.statusCode).toBe(422);
    const close = await call(app, 'POST', `/vet/flocks/${flock.id}/close`, A, { status: 'SOLD' });
    expect(data<Flock>(close).status).toBe('SOLD');
    for (const res of [
      await adjust(A, flock.id, { type: 'CULL', effectiveDate: today, count: 1 }),
      await call(app, 'PUT', `/vet/flocks/${flock.id}/production/${today}`, A, {
        eggsCollected: 1,
      }),
      await call(app, 'PATCH', `/vet/flocks/${flock.id}`, A, { breed: 'x' }, { 'if-match': '0' }),
      await call(app, 'POST', `/vet/flocks/${flock.id}/close`, A, { status: 'CLOSED' }),
    ]) {
      expect(res.statusCode).toBe(409);
      expect(errorOf(res).details?.reason).toBe('FLOCK_CLOSED');
    }
  });

  it('a backdated loss may not leave any earlier day below zero birds', async () => {
    const { flock } = await newFlock({ initialStrength: 100, placedOn: addDays(today, -10) });
    expect(
      (
        await adjust(A, flock.id, {
          type: 'TRANSFER_IN',
          effectiveDate: addDays(today, -2),
          count: 50,
        })
      ).statusCode,
    ).toBe(201);
    const tooMany = await adjust(A, flock.id, {
      type: 'CULL',
      effectiveDate: addDays(today, -5),
      count: 120,
    });
    expect(tooMany.statusCode).toBe(409);
    expect(errorOf(tooMany).details?.reason).toBe('COUNT_BELOW_ZERO');
    expect(await countOf(flock.id)).toBe(150);
    expect(
      (await adjust(A, flock.id, { type: 'CULL', effectiveDate: addDays(today, -5), count: 100 }))
        .statusCode,
    ).toBe(201);
    expect(await countOf(flock.id)).toBe(50);
  });

  it('archive waits for the flock; archive vs ×5 placements stays consistent', async () => {
    const { shedId, flock } = await newFlock();
    const busy = await call(app, 'POST', `/vet/sheds/${shedId}/archive`, A);
    expect(errorOf(busy).details?.reason).toBe('SHED_HAS_FLOCK');
    await call(app, 'POST', `/vet/flocks/${flock.id}/close`, A, { status: 'DEPLETED' });
    expect((await call(app, 'POST', `/vet/sheds/${shedId}/archive`, A)).statusCode).toBe(200);

    const shed = data<{ id: string }>(
      await createShed(A, farmA, `Shed ${randomUUID().slice(0, 8)}`),
    );
    await Promise.all([
      call(app, 'POST', `/vet/sheds/${shed.id}/archive`, A),
      ...Array.from({ length: 5 }, () => place(A, shed.id)),
    ]);
    const row = await db.shed.findUnique({ where: { id: shed.id } });
    const active = await db.flock.count({ where: { shedId: shed.id, status: 'ACTIVE' } });
    expect(
      (row?.status === 'ARCHIVED' && active === 0) || (row?.status === 'ACTIVE' && active === 1),
    ).toBe(true);
  });

  it('egg log uses the count AS OF the date and needs If-Match to overwrite', async () => {
    const { flock } = await newFlock();
    await adjust(A, flock.id, { type: 'MORTALITY', effectiveDate: addDays(today, -5), count: 100 });
    const url = (d: string) => `/vet/flocks/${flock.id}/production/${d}`;
    expect(
      (await call(app, 'PUT', url(addDays(today, -5)), A, { eggsCollected: 950 })).statusCode,
    ).toBe(422);
    expect(
      (await call(app, 'PUT', url(addDays(today, -6)), A, { eggsCollected: 950 })).statusCode,
    ).toBe(200);
    const first = await call(app, 'PUT', url(addDays(today, -5)), A, { eggsCollected: 900 });
    expect(data<{ henDayPct: number; version: number }>(first)).toMatchObject({
      henDayPct: 100,
      version: 0,
    });
    const blind = await call(app, 'PUT', url(addDays(today, -5)), A, { eggsCollected: 850 });
    expect(errorOf(blind).details).toMatchObject({ reason: 'VERSION_CONFLICT', currentVersion: 0 });
    const ok = await call(
      app,
      'PUT',
      url(addDays(today, -5)),
      A,
      { eggsCollected: 850 },
      { 'if-match': '"0"' },
    );
    expect(data<{ version: number }>(ok).version).toBe(1);
    const stale = await call(
      app,
      'PUT',
      url(addDays(today, -5)),
      A,
      { eggsCollected: 800 },
      { 'if-match': '0' },
    );
    expect(stale.statusCode).toBe(409);
    const trend = data<{
      days: { date: string; henDayPct: number | null; birdsAtDayEnd: number }[];
    }>(await call(app, 'GET', `/vet/flocks/${flock.id}/trend?days=7`, A));
    expect(trend.days.find((d) => d.date === addDays(today, -5))).toMatchObject({
      birdsAtDayEnd: 900,
      henDayPct: 94.4,
    });
  });

  it('reconcile rebuilds a tampered count under the row lock, even during ×10 live entries', async () => {
    const { flock } = await newFlock();
    await db.$executeRawUnsafe(
      'UPDATE vet_flocks SET "currentCount" = 1 WHERE id = $1::uuid',
      flock.id,
    );
    const flocks = app.diContainer.resolve('flocksService');
    // Start both before awaiting either: the reconcile and the live entries really interleave.
    const reconciling = flocks.reconcileAll();
    const entries = Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        adjust(A, flock.id, { type: 'TRANSFER_IN', effectiveDate: addDays(today, -i), count: 1 }),
      ),
    );
    const first = await reconciling;
    for (const r of await entries) expect(r.statusCode).toBe(201);
    expect(first.fixed).toBeGreaterThanOrEqual(1);
    expect(await countOf(flock.id)).toBe(1000 + (await ledgerSum(flock.id)));
    expect(await countOf(flock.id)).toBe(1010);
    const second = await flocks.reconcileAll();
    expect(second.failed).toBe(0);
  });

  it('state machines: the DB table equals the code tables; raw SQL cannot skip a step', async () => {
    const rows = await db.$queryRawUnsafe<
      { entity: string; fromStatus: string; toStatus: string; systemOnly: string | null }[]
    >('SELECT entity, "fromStatus", "toStatus", "systemOnly" FROM vet_state_transitions');
    const fromDb = rows.map(
      (r) => `${r.entity}:${r.fromStatus}>${r.toStatus}:${r.systemOnly ?? ''}`,
    );
    const fromCode = ALL_TRANSITIONS.flatMap((t) =>
      t.edges.map((e) => `${t.entity}:${e.from}>${e.to}:${e.systemOnly ?? ''}`),
    );
    expect(fromDb.sort()).toEqual(fromCode.sort());

    const { flock } = await newFlock();
    await call(app, 'POST', `/vet/flocks/${flock.id}/close`, A, { status: 'SOLD' });
    await expect(
      db.$executeRawUnsafe(
        `UPDATE vet_flocks SET status = 'ACTIVE', "closedAt" = NULL WHERE id = $1::uuid`,
        flock.id,
      ),
    ).rejects.toThrow(/illegal flock status change/);
    await expect(
      db.$executeRawUnsafe(
        `INSERT INTO vet_state_transitions (entity, "fromStatus", "toStatus") VALUES ('flock', 'SOLD', 'ACTIVE')`,
      ),
    ).rejects.toThrow(/read-only/);
    await expect(
      db.$executeRawUnsafe(
        `UPDATE vet_flocks SET "initialStrength" = 5 WHERE id = $1::uuid`,
        flock.id,
      ),
    ).rejects.toThrow(/immutable/);
  });

  it('append-only: the ledger and the audit trail reject UPDATE / DELETE', async () => {
    const { flock } = await newFlock();
    await adjust(A, flock.id, { type: 'CULL', effectiveDate: today, count: 1 });
    await expect(
      db.$executeRawUnsafe(
        'UPDATE vet_flock_adjustments SET delta = -2 WHERE "flockId" = $1::uuid',
        flock.id,
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      db.$executeRawUnsafe(
        'DELETE FROM vet_flock_adjustments WHERE "flockId" = $1::uuid',
        flock.id,
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      db.$executeRawUnsafe(
        `UPDATE vet_audit_logs SET action = 'x' WHERE "targetId" = $1::uuid`,
        flock.id,
      ),
    ).rejects.toThrow(/append-only/);
  });
});
