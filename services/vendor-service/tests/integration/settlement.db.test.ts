import { randomUUID } from 'node:crypto';

import type { EventEnvelope } from '@farmx/infra/events';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { istAt, istDay } from '../../src/adapters/clock.js';
import type { TitleFacts } from '../../src/adapters/warehouse-client.js';
import {
  DB_URL,
  FakeWarehouse,
  SERVICE_TOKEN,
  buildTestApp,
  call,
  data,
  reasonOf,
  staff,
} from './harness.js';

interface Row {
  id: string;
  version: number;
  status: string;
}

describe.skipIf(DB_URL === undefined)('vendor settlement (DB)', () => {
  let app: FastifyInstance;
  const wh = new FakeWarehouse();
  const maker = staff(
    'settlements.view',
    'settlements.manage',
    'settlements.approve',
    'settlements.export',
  );
  const checker = staff('settlements.view', 'settlements.manage', 'settlements.approve');
  const checker2 = staff('settlements.view', 'settlements.manage', 'settlements.approve');
  const superA = staff(
    'settlements.view',
    'settlements.manage',
    'settlements.approve',
    'settlements.export',
    'settlements.reverse',
  );
  const payer = staff('settlements.view', 'settlements.manage');
  const yesterday = istDay(new Date(Date.now() - 86_400_000));
  const S = '/admin/settlements';

  beforeAll(async () => {
    app = await buildTestApp({ warehouseClient: wh });
  });
  afterAll(() => app.close());

  const cradle = () => app.diContainer.cradle;

  const term = async (vendorId: string, body: object, scopeKey = 'ALL') => {
    const c = await call(app, 'POST', `${S}/terms`, {
      user: maker,
      payload: { vendorId, scopeKey, ...body },
    });
    expect(c.statusCode, c.body).toBe(201);
    const s = await call(app, 'POST', `${S}/terms/${data<Row>(c).id}/submit`, {
      user: maker,
      payload: { expectedVersion: data<Row>(c).version },
    });
    const a = await call(app, 'POST', `${S}/terms/${data<Row>(s).id}/approve`, {
      user: checker,
      payload: { expectedVersion: data<Row>(s).version },
    });
    expect(a.statusCode, a.body).toBe(200);
    return data<Row>(a);
  };

  /** The warehouse event through the inbox handler, then the pricing job. */
  const deliver = async (t: TitleFacts) => {
    const type =
      t.kind === 'REVERSAL' ? 'warehouse.title_reversed.v1' : 'warehouse.title_transferred.v1';
    const handler = cradle().settlementPayables.eventHandlers()[type];
    const env = {
      id: randomUUID(),
      type,
      version: 1,
      occurredAt: new Date().toISOString(),
      source: 'warehouse-service',
      correlationId: t.id,
      data: { titleEventId: t.id, kind: t.kind, vendorId: t.vendorId },
    } as EventEnvelope;
    await cradle().runInTransaction((tx) => handler?.(env, tx) ?? Promise.resolve());
    await cradle().settlementPayables.priceByTitle(t.id);
    const p = await cradle().settlementRepository.payableByTitle(t.id);
    if (p === null) throw new Error('no payable');
    return p;
  };

  /** Accrued and due payables of a vendor → yesterday noon IST, so a run of yesterday takes them (clock-proof). */
  const accrueYesterday = (vendorId: string) =>
    cradle().db.vndPayable.updateMany({
      where: { vendorId, status: 'ACCRUED', dueAt: { not: null } },
      data: { accruedAt: istAt(yesterday, '12:00'), dueAt: istAt(yesterday, '12:00') },
    });

  const generate = (vendorId: string, user = maker) =>
    call(app, 'POST', `${S}/runs/generate`, { user, payload: { day: yesterday, vendorId } });

  /** One approved run (net below dual control) of a fresh vendor with one payable. */
  const approvedRun = async (vendorId: string) => {
    await term(vendorId, { basis: 'RATE', ratePaise: 8000 });
    await deliver(wh.title(vendorId));
    await accrueYesterday(vendorId);
    const run = data<{ runs: Row[] }>(await generate(vendorId)).runs[0];
    if (run === undefined) throw new Error('no run');
    const s = await call(app, 'POST', `${S}/runs/${run.id}/submit`, {
      user: maker,
      payload: { expectedVersion: run.version },
    });
    const a = await call(app, 'POST', `${S}/runs/${run.id}/approve`, {
      user: checker,
      payload: { expectedVersion: data<Row>(s).version },
    });
    expect(data<Row>(a).status).toBe('APPROVED');
    return data<Row>(a);
  };

  it('terms: one open draft, SoD, ×10 approve → one, a new version supersedes', async () => {
    const v = wh.newVendor();
    expect(
      (
        await call(app, 'POST', `${S}/terms`, {
          user: maker,
          payload: { vendorId: randomUUID(), scopeKey: 'ALL', basis: 'RATE', ratePaise: 1 },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await call(app, 'POST', `${S}/terms`, {
          user: maker,
          payload: { vendorId: v, scopeKey: 'ALL', basis: 'RATE' },
        })
      ).statusCode,
    ).toBe(422);
    const c = await call(app, 'POST', `${S}/terms`, {
      user: maker,
      payload: { vendorId: v, scopeKey: 'ALL', basis: 'RATE', ratePaise: 8000 },
    });
    expect(c.statusCode).toBe(201);
    const dup = await call(app, 'POST', `${S}/terms`, {
      user: maker,
      payload: { vendorId: v, scopeKey: 'ALL', basis: 'RATE', ratePaise: 9000 },
    });
    expect(reasonOf(dup), dup.body).toBe('DRAFT_EXISTS');
    const s = data<Row>(
      await call(app, 'POST', `${S}/terms/${data<Row>(c).id}/submit`, {
        user: maker,
        payload: { expectedVersion: 0 },
      }),
    );
    expect(
      reasonOf(
        await call(app, 'POST', `${S}/terms/${s.id}/approve`, {
          user: maker,
          payload: { expectedVersion: s.version },
        }),
      ),
    ).toBe('SAME_PERSON');
    const tries = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `${S}/terms/${s.id}/approve`, {
          user: checker,
          payload: { expectedVersion: s.version },
        }),
      ),
    );
    expect(tries.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(tries.filter((r) => r.statusCode === 409)).toHaveLength(9);
    const second = await term(v, { basis: 'RATE', ratePaise: 9000 });
    expect(second.status).toBe('ACTIVE');
    expect(data<Row>(await call(app, 'GET', `${S}/terms/${s.id}`, { user: maker })).status).toBe(
      'SUPERSEDED',
    );
  });

  it('payables: one per event, NO_TERM waits, RATE and variant COMMISSION priced, warehouse down retried', async () => {
    const v = wh.newVendor();
    const t0 = wh.title(v);
    await deliver(t0);
    const p0 = await deliver(t0);
    expect(await cradle().db.vndPayable.count({ where: { titleEventId: t0.id } })).toBe(1);
    expect([p0.status, p0.lastError]).toEqual(['PENDING_PRICING', 'NO_TERM']);
    await term(v, { basis: 'RATE', ratePaise: 8000 });
    await cradle().settlementPayables.price(p0.id);
    const priced = await cradle().settlementRepository.payable(p0.id);
    expect([priced?.status, priced?.grossPaise, priced?.gstPaise, priced?.amountPaise]).toEqual([
      'ACCRUED',
      80000n,
      4000n,
      84000n,
    ]);

    const variantId = randomUUID();
    await term(v, { basis: 'COMMISSION', commissionBps: 1000, minFeePaise: 500 }, variantId);
    const p1 = await deliver(wh.title(v, { variantId }));
    expect([p1.basis, p1.grossPaise, p1.commissionPaise, p1.gstPaise, p1.amountPaise]).toEqual([
      'COMMISSION',
      100000n,
      10000n,
      4500n,
      94500n,
    ]);

    wh.down = true;
    const t2 = wh.title(v);
    const p2 = await deliver(t2);
    expect([p2.status, p2.attempts]).toEqual(['PENDING_PRICING', 1]);
    wh.down = false;
    await cradle().settlementPayables.price(p2.id);
    expect((await cradle().settlementRepository.payable(p2.id))?.status).toBe('ACCRUED');
  });

  it('LOSS without a price is held and priced on release; REVERSAL takes back pro rata', async () => {
    const v = wh.newVendor();
    await term(v, { basis: 'COMMISSION', commissionBps: 1000 });
    const loss = await deliver(
      wh.title(v, {
        kind: 'LOSS',
        sourceType: 'WRITE_OFF',
        unitPricePaise: null,
        listPricePaise: null,
        orderId: null,
        shipmentId: null,
      }),
    );
    expect([loss.status, loss.holdReason]).toEqual(['ON_HOLD', 'NO_PRICE']);
    const rel = await call(app, 'POST', `${S}/payables/${loss.id}/release`, {
      user: checker,
      payload: {
        expectedVersion: loss.version,
        reason: 'List price confirmed by category',
        unitPricePaise: 12000,
      },
    });
    expect(rel.statusCode, rel.body).toBe(200);
    expect(data<{ status: string; amountPaise: number }>(rel)).toMatchObject({
      status: 'ACCRUED',
      amountPaise: 113400,
    });

    const orig = wh.title(v);
    expect((await deliver(orig)).amountPaise).toBe(94500n);
    const rev = await deliver(wh.title(v, { kind: 'REVERSAL', reversesId: orig.id, qty: 4 }));
    expect([
      rev.status,
      rev.grossPaise,
      rev.commissionPaise,
      rev.gstPaise,
      rev.amountPaise,
    ]).toEqual(['ACCRUED', -40000n, -4000n, -1800n, -37800n]);

    const lossApi = await app.inject({
      method: 'GET',
      url: `/internal/settlements/loss-totals?from=${new Date(Date.now() - 3_600_000).toISOString()}&to=${new Date(Date.now() + 60_000).toISOString()}`,
      headers: { 'x-internal-token': SERVICE_TOKEN },
    });
    expect(lossApi.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/internal/settlements/loss-totals?from=2026-01-01&to=2026-02-01',
        })
      ).statusCode,
    ).toBe(401);
  });

  /** The warehouse's shipment event through the inbox handler, then the jobs it would schedule. */
  const shipmentMoved = async (t: TitleFacts, to: 'OUT_FOR_DELIVERY' | 'DELIVERED') => {
    const jobs: string[] = [];
    const spy = vi.spyOn(cradle().jobsRuntime, 'schedule').mockImplementation((job) => {
      if (job.name === 'payable-due') jobs.push(job.data.titleEventId);
      return Promise.resolve();
    });
    const env = {
      id: randomUUID(),
      type: 'shipment.status_changed.v1',
      version: 1,
      occurredAt: new Date().toISOString(),
      source: 'warehouse-service',
      correlationId: t.id,
      data: { shipmentId: t.shipmentId, to },
    } as EventEnvelope;
    await cradle().runInTransaction(
      (tx) => cradle().settlementPayables.eventHandlers()[env.type]?.(env, tx) ?? Promise.resolve(),
    );
    spy.mockRestore();
    for (const id of jobs) await cradle().settlementPayables.dueByTitle(id);
    return jobs;
  };
  const parts = (t: TitleFacts) => cradle().settlementRepository.payableParts(t.id);

  it('D-84: goods on the road are never paid; the payable is due at delivery and enters the next run', async () => {
    const v = wh.newVendor();
    await term(v, { basis: 'RATE', ratePaise: 8000 });
    const t = wh.title(v, { titleTrigger: 'DISPATCH' });
    expect(await deliver(t)).toMatchObject({
      status: 'ACCRUED',
      dueAt: null,
      shipmentId: t.shipmentId,
      amountPaise: 84000n,
    });
    // Accrued yesterday, still on the road: no run, by vendor or by the daily job.
    await cradle().db.vndPayable.updateMany({
      where: { vendorId: v },
      data: { accruedAt: istAt(yesterday, '12:00') },
    });
    expect(data<{ runs: Row[]; skipped: { reason: string }[] }>(await generate(v))).toMatchObject({
      runs: [],
      skipped: [{ reason: 'NOTHING_DUE' }],
    });
    expect(await cradle().settlementRepository.vendorsDue(new Date())).not.toContain(v);
    expect(await shipmentMoved(t, 'OUT_FOR_DELIVERY')).toEqual([]);

    const list = (due: boolean) =>
      call(app, 'GET', `${S}/payables?vendorId=${v}&due=${String(due)}`, { user: maker });
    expect([data<Row[]>(await list(false)).length, data<Row[]>(await list(true)).length]).toEqual([
      1, 0,
    ]);

    // Delivered, but only the event arrived twice and in parallel: due once, on the delivery day.
    t.delivered = { qty: 10, at: istAt(yesterday, '11:00').toISOString() };
    expect(await shipmentMoved(t, 'DELIVERED')).toEqual([t.id]);
    await Promise.all(
      Array.from({ length: 10 }, () => cradle().settlementPayables.dueByTitle(t.id)),
    );
    const [p, ...more] = await parts(t);
    expect(more).toEqual([]);
    expect(p?.dueAt).toEqual(istAt(yesterday, '11:00'));
    expect(
      (await cradle().auditService.history(p?.id ?? '')).filter((h) => h.action === 'payable.due'),
    ).toHaveLength(1);
    const run = data<{ runs: { netPaise: number }[] }>(await generate(v)).runs[0];
    expect(run?.netPaise).toBe(84000);
  });

  it('D-84: part delivery ×10 in parallel → only the delivered units due; the rest later, to the paisa', async () => {
    const v = wh.newVendor();
    await term(v, { basis: 'COMMISSION', commissionBps: 1000 });
    const t = wh.title(v, { titleTrigger: 'DISPATCH', qty: 7, unitPricePaise: '33333' });
    const whole = await deliver(t);
    t.delivered = { qty: 3, at: new Date().toISOString() };
    await Promise.all(
      Array.from({ length: 10 }, () => cradle().settlementPayables.dueByTitle(t.id)),
    );
    let rows = await parts(t);
    expect(rows.map((r) => [r.part, r.qty, r.status, r.dueAt !== null])).toEqual([
      [0, 3, 'ACCRUED', true],
      [1, 4, 'ACCRUED', false],
    ]);
    const total = (k: 'grossPaise' | 'commissionPaise' | 'gstPaise' | 'amountPaise') =>
      rows.reduce((n, r) => n + r[k], 0n);
    const same = () => {
      for (const k of ['grossPaise', 'commissionPaise', 'gstPaise', 'amountPaise'] as const)
        expect(total(k), k).toBe(whole[k]);
    };
    same();
    const summary = await cradle().settlementVendor.summary(v);
    expect(summary.notDue).toBe((Number(rows[1]?.amountPaise) / 100).toFixed(2));
    // A return of 2 delivered units is a deduction; it does not touch the missing ones.
    const back = await deliver(
      wh.title(v, {
        kind: 'REVERSAL',
        sourceType: 'RETURN',
        reversesId: t.id,
        titleTrigger: 'DISPATCH',
        qty: 2,
      }),
    );
    expect([back.status, back.dueAt !== null, back.amountPaise < 0n]).toEqual([
      'ACCRUED',
      true,
      true,
    ]);
    // The missing units are confirmed later (no event): the sweep finds them.
    t.delivered = { qty: 7, at: new Date().toISOString() };
    await cradle().db.vndPayable.updateMany({
      where: { titleEventId: t.id, part: 1 },
      data: { updatedAt: new Date(Date.now() - 7 * 3_600_000) },
    });
    await cradle().settlementPayables.dueSweep();
    rows = await parts(t);
    expect(rows.map((r) => [r.part, r.qty, r.dueAt !== null])).toEqual([
      [0, 3, true],
      [1, 4, true],
    ]);
    same();
  });

  it('D-84: failed delivery → sale and reversal close, no other payout pays for it; a hold does not block that', async () => {
    const v = wh.newVendor();
    await term(v, { basis: 'RATE', ratePaise: 8000 });
    const paidSale = await deliver(wh.title(v));
    const t = wh.title(v, { titleTrigger: 'DISPATCH' });
    const sale = await deliver(t);
    const held = await call(app, 'POST', `${S}/payables/${sale.id}/hold`, {
      user: maker,
      payload: { expectedVersion: sale.version, reason: 'Vendor papers differ' },
    });
    expect(held.statusCode, held.body).toBe(200);
    const rev = await deliver(
      wh.title(v, { kind: 'REVERSAL', reversesId: t.id, titleTrigger: 'DISPATCH' }),
    );
    expect([rev.status, rev.dueAt, rev.amountPaise]).toEqual(['CLOSED', null, -84000n]);
    expect((await parts(t)).map((r) => [r.status, r.dueAt])).toEqual([['CLOSED', null]]);
    await accrueYesterday(v);
    const run = data<{ runs: { netPaise: number; payableCount: number }[] }>(await generate(v))
      .runs[0];
    expect(run).toMatchObject({ netPaise: Number(paidSale.amountPaise), payableCount: 1 });
    // The reversal of a sale that was due is a deduction, as before.
    const due = wh.title(v);
    await deliver(due);
    expect(await deliver(wh.title(v, { kind: 'REVERSAL', reversesId: due.id }))).toMatchObject({
      status: 'ACCRUED',
      amountPaise: -84000n,
    });
  });

  it('D-84: delivered before it was priced, returned before the delivery was noticed, held without a price', async () => {
    const v = wh.newVendor();
    const at = new Date().toISOString();
    // No term yet: delivered meanwhile, priced later → due without any event.
    const late = wh.title(v, { titleTrigger: 'DISPATCH' });
    expect((await deliver(late)).lastError).toBe('NO_TERM');
    late.delivered = { qty: 10, at };
    await term(v, { basis: 'COMMISSION', commissionBps: 1000 });
    await cradle().settlementPayables.priceByTitle(late.id);
    expect((await parts(late))[0]?.dueAt).toEqual(new Date(at));
    // The return is the first news of the delivery.
    const t = wh.title(v, { titleTrigger: 'DISPATCH' });
    await deliver(t);
    const ret = wh.title(v, {
      kind: 'REVERSAL',
      sourceType: 'RETURN',
      reversesId: t.id,
      titleTrigger: 'DISPATCH',
      qty: 4,
    });
    expect(await deliver(ret)).toMatchObject({
      status: 'PENDING_PRICING',
      lastError: 'ORIGINAL_NOT_DUE',
    });
    t.delivered = { qty: 10, at };
    await cradle().settlementPayables.priceByTitle(ret.id);
    expect((await cradle().settlementRepository.payableByTitle(ret.id))?.status).toBe('ACCRUED');
    // NO_PRICE hold on goods delivered meanwhile: the release prices it and makes it due.
    const h = wh.title(v, { titleTrigger: 'DISPATCH', unitPricePaise: null });
    const hp = await deliver(h);
    expect([hp.status, hp.holdReason]).toEqual(['ON_HOLD', 'NO_PRICE']);
    h.delivered = { qty: 10, at };
    const rel = await call(app, 'POST', `${S}/payables/${hp.id}/release`, {
      user: checker,
      payload: {
        expectedVersion: hp.version,
        reason: 'Order price confirmed',
        unitPricePaise: 10000,
      },
    });
    expect(rel.statusCode, rel.body).toBe(200);
    expect(data<{ dueAt: string | null; status: string }>(rel)).toMatchObject({
      status: 'ACCRUED',
      dueAt: at,
    });
  });

  it('D-84 race: delivery × failed-delivery reversal × runs at once never pays an undelivered unit', async () => {
    await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        const v = wh.newVendor();
        await term(v, { basis: 'RATE', ratePaise: 8000 });
        const t = wh.title(v, {
          titleTrigger: 'DISPATCH',
          occurredAt: istAt(yesterday, '10:00').toISOString(),
        });
        await deliver(t);
        await cradle().db.vndPayable.updateMany({
          where: { vendorId: v },
          data: { accruedAt: istAt(yesterday, '12:00') },
        });
        const delivered = i % 2 === 0;
        if (delivered) t.delivered = { qty: 6, at: istAt(yesterday, '11:00').toISOString() };
        const rev = delivered
          ? null
          : wh.title(v, { kind: 'REVERSAL', reversesId: t.id, titleTrigger: 'DISPATCH' });
        await Promise.all([
          cradle().settlementPayables.dueByTitle(t.id),
          rev === null ? cradle().settlementPayables.dueByTitle(t.id) : deliver(rev),
          generate(v),
          generate(v),
        ]);
        await generate(v);
        const runs = await cradle().db.vndRun.findMany({ where: { vendorId: v } });
        expect(runs.map((r) => r.netPaise)).toEqual(delivered ? [50400n] : []);
        if (!delivered) expect((await parts(t)).map((r) => r.status)).toEqual(['CLOSED']);
      }),
    );
  });

  let paid: { runId: string; utr: string; vendorId: string } | undefined;

  it('runs: generate ×10 → one, deduction applied once, SoD, mark-paid ×10 → one', async () => {
    const v = wh.newVendor();
    await term(v, { basis: 'RATE', ratePaise: 8000 });
    for (let i = 0; i < 3; i++) await deliver(wh.title(v));
    const d = await call(app, 'POST', `${S}/deductions`, {
      user: maker,
      payload: {
        vendorId: v,
        kind: 'RTV_FREIGHT',
        amountPaise: 2000,
        reason: 'Freight of RTV-2612-0001',
        sourceNo: 'RTV-2612-0001',
      },
    });
    expect(d.statusCode, d.body).toBe(201);
    const ds = data<Row>(
      await call(app, 'POST', `${S}/deductions/${data<Row>(d).id}/submit`, {
        user: maker,
        payload: { expectedVersion: 0 },
      }),
    );
    expect(
      reasonOf(
        await call(app, 'POST', `${S}/deductions/${ds.id}/approve`, {
          user: maker,
          payload: { expectedVersion: ds.version },
        }),
      ),
    ).toBe('SAME_PERSON');
    expect(
      (
        await call(app, 'POST', `${S}/deductions/${ds.id}/approve`, {
          user: checker,
          payload: { expectedVersion: ds.version },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await call(app, 'POST', `${S}/runs/generate`, {
          user: maker,
          payload: { day: yesterday, vendorId: v },
          key: 'x',
        })
      ).statusCode,
    ).toBe(422);

    await accrueYesterday(v);
    const gens = await Promise.all(Array.from({ length: 10 }, () => generate(v)));
    expect(gens.every((g) => g.statusCode === 200)).toBe(true);
    const runs = await cradle().db.vndRun.findMany({ where: { vendorId: v } });
    expect(runs).toHaveLength(1);
    const run = runs[0];
    if (run === undefined) throw new Error('no run');
    expect([run.payableCount, run.deductionCount, run.netPaise, run.status]).toEqual([
      3,
      1,
      250000n,
      'DRAFT',
    ]);
    expect((await cradle().db.vndDeduction.findUnique({ where: { id: ds.id } }))?.status).toBe(
      'APPLIED',
    );
    expect(
      await cradle().db.vndPayable.count({
        where: { vendorId: v, runId: run.id, status: 'IN_RUN' },
      }),
    ).toBe(3);

    const s = data<Row>(
      await call(app, 'POST', `${S}/runs/${run.id}/submit`, {
        user: maker,
        payload: { expectedVersion: run.version },
      }),
    );
    expect(
      reasonOf(
        await call(app, 'POST', `${S}/runs/${run.id}/approve`, {
          user: maker,
          payload: { expectedVersion: s.version },
        }),
      ),
    ).toBe('SAME_PERSON');
    const a = data<Row>(
      await call(app, 'POST', `${S}/runs/${run.id}/approve`, {
        user: checker,
        payload: { expectedVersion: s.version },
      }),
    );
    expect(a.status).toBe('APPROVED');
    const utr = `UTR${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const pay = { expectedVersion: a.version, utr, paidAt: new Date().toISOString() };
    expect(
      reasonOf(
        await call(app, 'POST', `${S}/runs/${run.id}/mark-paid`, { user: checker, payload: pay }),
      ),
    ).toBe('SAME_PERSON');
    const tries = await Promise.all(
      Array.from({ length: 10 }, () =>
        call(app, 'POST', `${S}/runs/${run.id}/mark-paid`, { user: payer, payload: pay }),
      ),
    );
    expect(tries.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await cradle().db.vndPayment.count({ where: { runId: run.id } })).toBe(1);
    expect(
      await cradle().db.vndPayable.count({ where: { runId: run.id, status: 'SETTLED' } }),
    ).toBe(3);
    paid = { runId: run.id, utr, vendorId: v };
  });

  it('dual control above the threshold, UTR reuse refused, reject gives items back', async () => {
    const v = wh.newVendor();
    await term(v, { basis: 'RATE', ratePaise: 1_000_000 });
    await deliver(wh.title(v, { qty: 60 }));
    await accrueYesterday(v);
    const run = data<{ runs: Row[] }>(await generate(v)).runs[0];
    if (run === undefined) throw new Error('no run');
    const s = data<Row>(
      await call(app, 'POST', `${S}/runs/${run.id}/submit`, {
        user: maker,
        payload: { expectedVersion: run.version },
      }),
    );
    const a = data<Row>(
      await call(app, 'POST', `${S}/runs/${run.id}/approve`, {
        user: checker,
        payload: { expectedVersion: s.version },
      }),
    );
    expect(a.status).toBe('PENDING_DUAL');
    expect(
      reasonOf(
        await call(app, 'POST', `${S}/runs/${run.id}/approve`, {
          user: checker2,
          payload: { expectedVersion: a.version },
        }),
      ),
    ).toBe('DUAL_CONTROL');
    expect(
      reasonOf(
        await call(app, 'POST', `${S}/runs/${run.id}/approve`, {
          user: checker,
          payload: { expectedVersion: a.version },
        }),
      ),
    ).toBe('SAME_PERSON');
    const dual = data<Row>(
      await call(app, 'POST', `${S}/runs/${run.id}/approve`, {
        user: superA,
        payload: { expectedVersion: a.version },
      }),
    );
    expect(dual.status).toBe('APPROVED');
    const reuse = await call(app, 'POST', `${S}/runs/${run.id}/mark-paid`, {
      user: payer,
      payload: { expectedVersion: dual.version, utr: paid?.utr, paidAt: new Date().toISOString() },
    });
    expect(reasonOf(reuse)).toBe('UTR_USED');

    const v3 = wh.newVendor();
    await term(v3, { basis: 'RATE', ratePaise: 8000 });
    const p = await deliver(wh.title(v3));
    await accrueYesterday(v3);
    const r3 = data<{ runs: Row[] }>(await generate(v3)).runs[0];
    if (r3 === undefined) throw new Error('no run');
    const rej = await call(app, 'POST', `${S}/runs/${r3.id}/reject`, {
      user: checker,
      payload: { expectedVersion: r3.version, note: 'Wrong vendor terms' },
    });
    expect(data<Row>(rej).status).toBe('REJECTED');
    const back = await cradle().settlementRepository.payable(p.id);
    expect([back?.status, back?.runId]).toEqual(['ACCRUED', null]);
  });

  it('reversal: capped at what was paid, Super Admin ≠ raiser, becomes an approved deduction', async () => {
    if (paid === undefined) throw new Error('needs the paid run');
    const over = await call(app, 'POST', `${S}/reversals`, {
      user: maker,
      payload: { runId: paid.runId, amountPaise: 250001, reason: 'Duplicate payout' },
    });
    expect(reasonOf(over)).toBe('OVER_REVERSAL');
    const r = await call(app, 'POST', `${S}/reversals`, {
      user: maker,
      payload: { runId: paid.runId, amountPaise: 5000, reason: 'Short-supplied units' },
    });
    expect(r.statusCode, r.body).toBe(201);
    expect(
      (
        await call(app, 'POST', `${S}/reversals/${data<Row>(r).id}/approve`, {
          user: checker,
          payload: { expectedVersion: 0 },
        })
      ).statusCode,
    ).toBe(403);
    const ok = await call(app, 'POST', `${S}/reversals/${data<Row>(r).id}/approve`, {
      user: superA,
      payload: { expectedVersion: 0 },
    });
    const rev = data<{ status: string; deductionId: string }>(ok);
    expect(rev.status).toBe('APPROVED');
    const ded = await cradle().db.vndDeduction.findUnique({ where: { id: rev.deductionId } });
    expect([ded?.kind, ded?.status, ded?.amountPaise]).toEqual(['REVERSAL', 'APPROVED', 5000n]);
    const own = await call(app, 'POST', `${S}/reversals`, {
      user: superA,
      payload: { runId: paid.runId, amountPaise: 100, reason: 'Rounding difference' },
    });
    expect(
      reasonOf(
        await call(app, 'POST', `${S}/reversals/${data<Row>(own).id}/approve`, {
          user: superA,
          payload: { expectedVersion: 0 },
        }),
      ),
    ).toBe('SAME_PERSON');
  });

  it('statement: immutable snapshot with PDF and CSV', async () => {
    if (paid === undefined) throw new Error('needs the paid run');
    const c = await call(app, 'POST', `${S}/statements`, {
      user: maker,
      payload: { vendorId: paid.vendorId, from: yesterday, to: istDay() },
    });
    expect(c.statusCode, c.body).toBe(201);
    const st = data<{ id: string; totals: Record<string, number> }>(c);
    expect(st.totals).toMatchObject({
      payablesPaise: 252000,
      deductionsPaise: 2000,
      netPaise: 250000,
      paidPaise: 250000,
    });
    await expect(
      cradle().db
        .$executeRaw`UPDATE "vendor_statements" SET "stmtNo" = 'X' WHERE "id" = ${st.id}::uuid`,
    ).rejects.toThrow();
    const pdf = await call(app, 'GET', `${S}/statements/${st.id}/pdf`, { user: maker });
    expect([
      pdf.statusCode,
      pdf.headers['content-type'],
      pdf.rawPayload.subarray(0, 4).toString(),
    ]).toEqual([200, 'application/pdf', '%PDF']);
    expect(
      (await call(app, 'GET', `${S}/statements/${st.id}/pdf`, { user: checker })).statusCode,
    ).toBe(403);
    expect(
      (await call(app, 'GET', `${S}/statements/${st.id}/export.csv`, { user: maker })).body,
    ).toContain('PAYMENT');
  });

  it('payee: encrypted, masked, frozen while a run is in flight, full read audited and refused to approvers', async () => {
    const v = wh.newVendor();
    const put = await call(app, 'PUT', `${S}/payees/${v}`, {
      user: maker,
      payload: {
        accountName: 'Godavari Vet Supplies',
        accountNumber: '123456789012',
        ifsc: 'sbin0001234',
        reason: 'Cancelled cheque received',
      },
    });
    expect(put.statusCode, put.body).toBe(200);
    expect(data(put)).toMatchObject({ accountMasked: 'XXXXXX9012', ifsc: 'SBIN0001234' });
    const row = await cradle().db.vndPayee.findUnique({ where: { vendorId: v } });
    expect(Buffer.from(row?.accountCipher ?? new Uint8Array()).toString('latin1')).not.toContain(
      '123456789012',
    );
    expect(
      JSON.stringify(data(await call(app, 'GET', `${S}/payees/${v}`, { user: checker }))),
    ).not.toContain('123456789012');

    const run = await approvedRun(v);
    const again = await call(app, 'PUT', `${S}/payees/${v}`, {
      user: maker,
      payload: {
        expectedVersion: 0,
        accountName: 'X Traders',
        accountNumber: '999999999999',
        ifsc: 'HDFC0001234',
        reason: 'Bank changed by phone',
      },
    });
    expect(reasonOf(again)).toBe('RUN_IN_FLIGHT');
    expect(reasonOf(await call(app, 'GET', `${S}/runs/${run.id}/payee`, { user: checker }))).toBe(
      'SAME_PERSON',
    );
    const full = await call(app, 'GET', `${S}/runs/${run.id}/payee`, { user: payer });
    expect(data(full)).toMatchObject({ accountNumber: '123456789012' });
    expect(full.headers['cache-control']).toBe('no-store');
    expect(
      await cradle().db.vndAuditLog.count({
        where: { targetId: v, action: 'payee.read', actorUserId: payer },
      }),
    ).toBe(1);
  });

  it('KPIs and D-76 metrics (K2, lag, exposure; reversals for Super Admin only)', async () => {
    const k = data(await call(app, 'GET', `${S}/kpis`, { user: checker }));
    expect(k).toMatchObject({ tds: 'NOT_AVAILABLE' });
    expect(['OK', 'ALERT']).toContain(k.exposureState);
    expect((await call(app, 'GET', `${S}/kpis`, { user: staff() })).statusCode).toBe(403);
    const q = `from=${yesterday}&to=${istDay()}`;
    const m = data<{ metrics: { key: string; value: number | null; denominator?: number }[] }>(
      await call(app, 'GET', `${S}/metrics?${q}`, { user: checker }),
    );
    expect(m.metrics.map((x) => x.key)).toEqual([
      'k2',
      'settlementLagHours',
      'exposurePct',
      'exposureValue',
    ]);
    expect(m.metrics[0]?.denominator).toBeGreaterThanOrEqual(1);
    expect(m.metrics[1]?.value).not.toBeNull();
    expect(
      (await call(app, 'GET', `${S}/metrics/reversals?${q}`, { user: checker })).statusCode,
    ).toBe(403);
    const rv = data<{ metrics: { key: string; value: number }[] }>(
      await call(app, 'GET', `${S}/metrics/reversals?${q}`, { user: superA }),
    );
    expect(rv.metrics.find((x) => x.key === 'reversals')?.value).toBeGreaterThanOrEqual(1);
  });
});
