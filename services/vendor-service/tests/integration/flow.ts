import { randomUUID } from 'node:crypto';

import type { EventEnvelope } from '@farmx/infra/events';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { expect } from 'vitest';

import { istAt, istDay, toDateColumn } from '../../src/adapters/clock.js';
import type { TitleFacts } from '../../src/adapters/warehouse-client.js';
import { call, data, staff } from './harness.js';

export interface Row {
  id: string;
  version: number;
  status: string;
}

export const S = '/admin/settlements';
/** The IST day `n` days ago. */
export const dayAgo = (n: number): string => istDay(new Date(Date.now() - n * 86_400_000));
export const yesterday = dayAgo(1);

/** Uploads without media-service: every receipt is a fresh PDF of its own. */
export const fakeFiles = {
  verify: () => ({
    key: `vendor/it/${randomUUID()}.pdf`,
    mime: 'application/pdf',
    size: 1000,
    fileName: 'paper.pdf',
    sha256: 'a'.repeat(64),
  }),
  read: () => Promise.resolve({ mime: 'application/pdf', body: Buffer.from('%PDF-1.4 it') }),
};

/** The steps every settlement test repeats: a rate, a sale, the end of a day, a run, its payment. */
export const settlementFlow = (app: () => FastifyInstance) => {
  const FINANCE = ['settlements.view', 'settlements.manage', 'settlements.approve'];
  const maker = staff(...FINANCE, 'settlements.export');
  const checker = staff(...FINANCE);
  const payer = staff('settlements.view', 'settlements.manage');
  const superA = staff(...FINANCE, 'settlements.reverse');
  const cradle = () => app().diContainer.cradle;
  type Res = Promise<LightMyRequestResponse>;
  const post = (path: string, user: string, payload: object): Res =>
    call(app(), 'POST', `${S}${path}`, { user, payload });

  /** An approved term. */
  const term = async (vendorId: string, body: object, scopeKey = 'ALL') => {
    const c = await post('/terms', maker, { vendorId, scopeKey, ...body });
    expect(c.statusCode, c.body).toBe(201);
    const s = await post(`/terms/${data<Row>(c).id}/submit`, maker, {
      expectedVersion: data<Row>(c).version,
    });
    const a = await post(`/terms/${data<Row>(s).id}/approve`, checker, {
      expectedVersion: data<Row>(s).version,
    });
    expect(a.statusCode, a.body).toBe(200);
    return data<Row>(a);
  };

  /** The warehouse event through the inbox handler, then the pricing job. */
  const deliver = async (t: TitleFacts) => {
    const type =
      t.kind === 'REVERSAL' ? 'warehouse.title_reversed.v1' : 'warehouse.title_transferred.v1';
    const env = {
      id: randomUUID(),
      type,
      version: 1,
      occurredAt: new Date().toISOString(),
      source: 'warehouse-service',
      correlationId: t.id,
      data: { titleEventId: t.id, kind: t.kind, vendorId: t.vendorId },
    } as EventEnvelope;
    await cradle().runInTransaction(
      (tx) => cradle().settlementPayables.eventHandlers()[type]?.(env, tx) ?? Promise.resolve(),
    );
    await cradle().settlementPayables.priceByTitle(t.id);
    const p = await cradle().settlementRepository.payableByTitle(t.id);
    if (p === null) throw new Error('no payable');
    return p;
  };

  /** What is due and the GST released now → noon of `day`, so a run of that day takes them (clock-proof). */
  const dueOn = async (vendorId: string, day = yesterday) => {
    const at = istAt(day, '12:00');
    const { vndPayable } = cradle().db;
    await vndPayable.updateMany({
      where: { vendorId, status: 'ACCRUED', dueAt: { not: null } },
      data: { accruedAt: at, dueAt: at },
    });
    await vndPayable.updateMany({
      where: { vendorId, gstRunId: null, gstReleasedAt: { not: null } },
      data: { gstReleasedAt: at },
    });
  };

  /** Today's open bills of a vendor become those of `day`, and that day ends. */
  const endDay = async (vendorId: string, day = yesterday) => {
    await cradle().db.vndBill.updateMany({
      where: { vendorId, status: 'OPEN' },
      data: { billDate: toDateColumn(day) },
    });
    await cradle().settlementBills.closeDays();
    return cradle().db.vndBill.findMany({
      where: { vendorId, billDate: toDateColumn(day) },
      orderBy: { kind: 'desc' },
    });
  };

  const generate = (vendorId: string, user = maker, day = yesterday) =>
    post('/runs/generate', user, { day, vendorId });

  /** The run of `day` over everything due now. */
  const runFor = async <T = Row>(vendorId: string, day = yesterday) => {
    await dueOn(vendorId, day);
    const g = await generate(vendorId, maker, day);
    expect(g.statusCode, g.body).toBe(200);
    const run = data<{ runs: (Row & T)[] }>(g).runs[0];
    if (run === undefined) throw new Error(`no run: ${g.body}`);
    return run;
  };

  const approve = async (run: Row) => {
    const s = await post(`/runs/${run.id}/submit`, maker, { expectedVersion: run.version });
    const a = await post(`/runs/${run.id}/approve`, checker, {
      expectedVersion: data<Row>(s).version,
    });
    expect(data<Row>(a).status, a.body).toBe('APPROVED');
    return data<Row>(a);
  };

  /** Asks for a payout account; it is not in use yet. */
  const askAccount = (vendorId: string, accountNumber = '123456789012', user = maker): Res =>
    call(app(), 'PUT', `${S}/payees/${vendorId}`, {
      user,
      payload: {
        accountName: 'Godavari Vet Supplies',
        accountNumber,
        ifsc: 'sbin0001234',
        reason: 'Cancelled cheque received',
        proofReceipt: 'r',
      },
    });
  const decideAccount = (change: Row, user = checker, to: 'approve' | 'reject' = 'approve') =>
    post(`/payee-changes/${change.id}/${to}`, user, {
      expectedVersion: change.version,
      note: 'Called the owner on the number on file',
    });
  /** A payout account that a second person has checked. */
  const account = async (vendorId: string) => {
    const a = await decideAccount(data<Row>(await askAccount(vendorId)));
    expect(a.statusCode, a.body).toBe(200);
  };

  const utr = () => `UTR${randomUUID().replaceAll('-', '').slice(0, 16).toUpperCase()}`;
  const pay = (run: Row, over: object = {}, user = payer) =>
    post(`/runs/${run.id}/mark-paid`, user, {
      expectedVersion: run.version,
      utr: utr(),
      paidAt: new Date().toISOString(),
      ...over,
    });

  return {
    maker,
    checker,
    payer,
    superA,
    cradle,
    post,
    term,
    deliver,
    dueOn,
    endDay,
    generate,
    runFor,
    approve,
    askAccount,
    decideAccount,
    account,
    utr,
    pay,
  };
};
