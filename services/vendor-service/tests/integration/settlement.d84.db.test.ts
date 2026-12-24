import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { TdsRule } from '../../src/adapters/accounting-client.js';
import { type Row, S, dayAgo, fakeFiles, settlementFlow, yesterday } from './flow.js';
import {
  DB_URL,
  FakeWarehouse,
  SERVICE_TOKEN,
  buildTestApp,
  call,
  data,
  reasonOf,
  vendorMember,
} from './harness.js';

interface Run extends Row {
  runNo: string;
  grossPaise: number;
  gstHeldPaise: number;
  gstReleasedPaise: number;
  tdsPaise: number;
  netPaise: number;
}
interface Bill extends Row {
  billNo: string;
  kind: string;
  units: number;
  valuePaise: number;
  gstPaise: number;
}
interface Payment {
  id: string;
  attempt: number;
  returnStatus: string | null;
}

/** D-84 step 3 against real Postgres: daily bills, GST hold, bank checks, returned payments, TDS. */
describe.skipIf(DB_URL === undefined)(
  'vendor bills and payout safety (DB)',
  { timeout: 20_000 },
  () => {
    let app: FastifyInstance;
    let tds: TdsRule | null = null;
    const wh = new FakeWarehouse();
    const flow = settlementFlow(() => app);
    const { maker, checker, payer, superA, cradle, post, term, deliver, endDay, runFor } = flow;

    beforeAll(async () => {
      app = await buildTestApp({
        warehouseClient: wh,
        mediaFiles: fakeFiles,
        accountingClient: { tds: () => Promise.resolve(tds) },
      });
    });
    afterAll(() => app.close());

    /** A vendor with a ₹900 rate and `n` sales of 100 units of ₹1,000 (the example of the client's PDF). */
    const example = async (n = 1) => {
      const v = wh.newVendor();
      await term(v, { basis: 'RATE', ratePaise: 90_000 });
      const sales = [];
      for (let i = 0; i < n; i++) {
        const t = wh.title(v, { qty: 100, unitPricePaise: '100000' });
        await deliver(t);
        sales.push(t);
      }
      return { v, sales };
    };
    const returned = (v: string, reversesId: string, qty: number) =>
      deliver(wh.title(v, { kind: 'REVERSAL', sourceType: 'RETURN', reversesId, qty }));

    const portal = async (v: string) => {
      await cradle().db.vndProfile.upsert({
        where: { id: v },
        create: { id: v, tradeName: 'IT Vendor', categoryIds: [], status: 'ACTIVE' },
        update: {},
      });
      const user = vendorMember(v, 'vendor_finance.view', 'vendor_finance.manage');
      const headers = { 'x-vendor-id': v };
      return {
        user,
        get: (path: string) => call(app, 'GET', `/vendor/settlements${path}`, { user, headers }),
        upload: (billIds: string[], units: number, amountPaise: number, number: string) =>
          call(app, 'POST', '/vendor/settlements/invoices', {
            user,
            headers,
            payload: { number, invoiceDate: yesterday, billIds, units, amountPaise, receipt: 'r' },
          }),
      };
    };
    const payables = (vendorId: string) =>
      cradle().db.vndPayable.findMany({ where: { vendorId }, orderBy: { id: 'asc' } });
    const only = <T>(rows: readonly T[]): T => {
      expect(rows).toHaveLength(1);
      return rows[0] as T;
    };
    const paidRun = async (v: string, day = yesterday) => {
      await flow.account(v);
      const run = await flow.approve(await runFor(v, day));
      const p = await flow.pay(run);
      expect(p.statusCode, p.body).toBe(200);
      return data<Run>(p);
    };

    it('no vendor invoice: ₹90,000 paid, ₹4,500 held, paid with the next run once the invoice matches', async () => {
      const { v } = await example();
      const open = only(await cradle().db.vndBill.findMany({ where: { vendorId: v } }));
      expect([open.status, open.units, open.valuePaise, open.gstPaise]).toEqual([
        'OPEN',
        100,
        9_000_000n,
        450_000n,
      ]);
      const vendor = await portal(v);
      expect(reasonOf(await vendor.upload([open.id], 100, 9_450_000, 'GV/1'))).toBe('BILL_OPEN');

      const first = await paidRun(v, dayAgo(2));
      expect(first).toMatchObject({
        grossPaise: 9_000_000,
        gstHeldPaise: 450_000,
        netPaise: 9_000_000,
      });
      // Nothing more is due until the invoice comes.
      await flow.dueOn(v);
      expect(data<{ runs: Run[] }>(await flow.generate(v)).runs).toEqual([]);

      const bill = only(await endDay(v));
      expect(bill.status).toBe('WAITING');
      const up = await vendor.upload([bill.id], 100, 9_450_000, 'gv/1');
      expect(up.statusCode, up.body).toBe(201);
      expect(data(up)).toMatchObject({ number: 'GV/1', status: 'MATCHED', mismatch: null });
      expect(reasonOf(await vendor.upload([bill.id], 100, 9_450_000, 'GV/2'))).toBe('BILL_SETTLED');

      const second = await runFor<Run>(v);
      expect(second).toMatchObject({ grossPaise: 0, gstReleasedPaise: 450_000, netPaise: 450_000 });
      const p = only(await payables(v));
      expect([p.status, p.runId, p.gstRunId]).toEqual(['SETTLED', first.id, second.id]);
      // Giving the run back gives the GST back too; the next one pays it once.
      const rej = await post(`/runs/${second.id}/reject`, checker, {
        expectedVersion: second.version,
        note: 'Wrong day',
      });
      expect(rej.statusCode, rej.body).toBe(200);
      expect((await payables(v))[0]).toMatchObject({ status: 'SETTLED', gstRunId: null });
      expect(await runFor<Run>(v, dayAgo(3))).toMatchObject({ netPaise: 450_000 });
    });

    it('return after payout: ₹9,450 off the next payout when the GST was paid, ₹9,000 while it is held', async () => {
      for (const matched of [true, false]) {
        const { v, sales } = await example();
        const bill = only(await endDay(v, dayAgo(3)));
        if (matched)
          expect(
            data(await (await portal(v)).upload([bill.id], 100, 9_450_000, 'GV/1')),
          ).toMatchObject({
            status: 'MATCHED',
          });
        const first = await paidRun(v, dayAgo(2));
        expect(first.netPaise).toBe(matched ? 9_450_000 : 9_000_000);
        const back = await returned(v, only(sales).id, 10);
        expect([back.amountPaise, back.gstReleasedAt !== null]).toEqual([-945_000n, matched]);
        // A return of an earlier day goes on its own credit-note bill.
        expect(
          await cradle().db.vndBill.findUnique({ where: { id: back.billId ?? '' } }),
        ).toMatchObject({
          kind: 'CREDIT_NOTE',
          units: -10,
          valuePaise: -900_000n,
          gstPaise: -45_000n,
        });
        await deliver(wh.title(v, { qty: 100 }));
        expect(await runFor<Run>(v)).toMatchObject({
          netPaise: matched ? 8_055_000 : 8_100_000,
          gstHeldPaise: matched ? 450_000 : 405_000,
        });
      }
    });

    it('the invoice matches after a return: only the GST of the units kept is paid', async () => {
      const { v, sales } = await example();
      const bill = only(await endDay(v, dayAgo(3)));
      await paidRun(v, dayAgo(2));
      await returned(v, only(sales).id, 10);
      await (await portal(v)).upload([bill.id], 100, 9_450_000, 'GV/1');
      // −₹9,000 value of the return, +₹4,500 GST of the sale, −₹450 GST of the return.
      await deliver(wh.title(v, { qty: 100 }));
      expect(await runFor<Run>(v)).toMatchObject({
        netPaise: 9_000_000 - 900_000 + 450_000 - 45_000,
      });
    });

    it('daily bill: a same-day return comes off it, ×12 at once share one bill, a day that nets to nothing needs no invoice', async () => {
      const v = wh.newVendor();
      await term(v, { basis: 'RATE', ratePaise: 8000 });
      const titles = Array.from({ length: 12 }, () => wh.title(v));
      await Promise.all(titles.map(deliver));
      const [t0] = titles;
      if (t0 === undefined) throw new Error('no title');
      const back = await returned(v, t0.id, 4);
      const bill = only(await cradle().db.vndBill.findMany({ where: { vendorId: v } }));
      expect(back.billId).toBe(bill.id);
      expect([bill.units, bill.valuePaise, bill.gstPaise]).toEqual([116, 928_000n, 46_400n]);
      const sum = await cradle().db.vndPayable.aggregate({
        where: { billId: bill.id },
        _sum: { grossPaise: true, commissionPaise: true, gstPaise: true },
      });
      expect(sum._sum).toEqual({ grossPaise: 928_000n, commissionPaise: 0n, gstPaise: 46_400n });

      const nil = wh.newVendor();
      await term(nil, { basis: 'RATE', ratePaise: 8000 });
      const t = wh.title(nil);
      await deliver(t);
      await returned(nil, t.id, 10);
      expect(only(await endDay(nil))).toMatchObject({ units: 0, status: 'MATCHED' });

      // Two GSTINs of FarmX: a bill each, never on one invoice.
      const two = wh.newVendor();
      await term(two, { basis: 'RATE', ratePaise: 8000 });
      await deliver(wh.title(two, { warehouseGstin: '37AAAAA0000A1Z5' }));
      await deliver(wh.title(two, { warehouseGstin: '36AAAAA0000A1Z7' }));
      const bills = await endDay(two);
      expect(bills.map((b) => b.buyerGstin).sort()).toEqual(['36AAAAA0000A1Z7', '37AAAAA0000A1Z5']);
      const buyer = await portal(two);
      const ids = bills.map((b) => b.id);
      const both = await buyer.upload(ids, 20, 168_000, 'GV/1');
      expect(both.statusCode).toBe(422);
      const view = data(await buyer.get(`/bills/${bills[0]?.id ?? ''}`));
      expect(view).toMatchObject({ units: 10, value: '800.00', open: true });
      expect((view as { lines: object[] }).lines).toMatchObject([{ units: 10, gst: '40.00' }]);
      expect((await (await portal(v)).get(`/bills/${bills[0]?.id ?? ''}`)).statusCode).toBe(404);
    });

    it('mismatch holds only the GST; corrected, sent back or accepted by someone else', async () => {
      const { v } = await example();
      const bill = only(await endDay(v));
      const vendor = await portal(v);
      expect(data(await vendor.upload([bill.id], 90, 8_505_000, 'GV/9'))).toMatchObject({
        status: 'MISMATCH',
      });
      expect((await paidRun(v)).netPaise).toBe(9_000_000);
      const invoices = () =>
        cradle().db.vndTaxInvoice.findMany({ where: { vendorId: v }, orderBy: { id: 'asc' } });
      const billNow = async () =>
        only(await cradle().db.vndBill.findMany({ where: { vendorId: v } }));
      expect((await billNow()).status).toBe('MISMATCH');

      // The corrected one has the same number: it replaces the first, and is wrong again.
      await vendor.upload([bill.id], 100, 9_400_000, 'GV/9');
      let [, inv] = await invoices();
      expect((await invoices()).map((i) => i.status)).toEqual(['REPLACED', 'MISMATCH']);
      const resolve = (id: string, version: number, user: string, accept: boolean) =>
        post(`/invoices/${id}/resolve`, user, {
          expectedVersion: version,
          accept,
          note: 'Total differs by 500 rupees',
        });
      expect((await resolve(inv?.id ?? '', inv?.version ?? 0, checker, false)).statusCode).toBe(
        200,
      );
      expect(await billNow()).toMatchObject({ status: 'WAITING', invoiceId: null });
      expect(data<{ note: string }[]>(await vendor.get('/invoices'))[0]?.note).toContain('500');

      // Finance enters the paper invoice; another person accepts the difference, once.
      const e = await post(`/bills/${bill.id}/invoice`, maker, {
        number: 'GV/10',
        invoiceDate: yesterday,
        units: 100,
        amountPaise: 9_400_000,
        receipt: 'r',
      });
      expect(e.statusCode, e.body).toBe(201);
      inv = (await invoices()).at(-1);
      expect(reasonOf(await resolve(inv?.id ?? '', inv?.version ?? 0, maker, true))).toBe(
        'SAME_PERSON',
      );
      const tries = await Promise.all(
        Array.from({ length: 10 }, () => resolve(inv?.id ?? '', inv?.version ?? 0, checker, true)),
      );
      expect(tries.filter((r) => r.statusCode === 200)).toHaveLength(1);
      expect(await billNow()).toMatchObject({ status: 'ACCEPTED', invoiceId: inv?.id });
      expect(await runFor<Run>(v, dayAgo(2))).toMatchObject({ netPaise: 450_000 });
    });

    it('bank account changed: payouts wait until a second person checks it, Super Admin included', async () => {
      const { v } = await example(2);
      await flow.account(v);
      const run = await runFor(v);
      const sent = data<Row>(
        await post(`/runs/${run.id}/submit`, maker, { expectedVersion: run.version }),
      );
      const asks = await Promise.all(
        Array.from({ length: 5 }, () => flow.askAccount(v, '999999999999', superA)),
      );
      expect(asks.filter((a) => a.statusCode === 200)).toHaveLength(1);
      expect(asks.filter((a) => reasonOf(a) === 'CHANGE_PENDING')).toHaveLength(4);
      const change = data<Row>(asks.find((a) => a.statusCode === 200) ?? (asks[0] as never));
      const approveRun = () =>
        post(`/runs/${run.id}/approve`, checker, { expectedVersion: sent.version });
      expect(reasonOf(await approveRun())).toBe('BANK_CHANGE_PENDING');
      expect(reasonOf(await flow.decideAccount(change, superA))).toBe('SAME_PERSON');
      const detail = data(
        await call(app, 'GET', `${S}/payee-changes/${change.id}`, { user: checker }),
      );
      expect(detail).toMatchObject({ last4: '9999', current: { last4: '9012' } });
      expect(JSON.stringify(detail)).not.toContain('999999999999');
      // Rejected: the old account stays and the payout goes on.
      expect((await flow.decideAccount(change, checker, 'reject')).statusCode).toBe(200);
      const ok = data<Row>(await approveRun());
      expect(ok.status).toBe('APPROVED');

      // Asked again after the approval: the account cannot be read, nothing can be paid from now on …
      const before = new Date();
      const again = data<Row>(await flow.askAccount(v, '888888888888'));
      expect(reasonOf(await call(app, 'GET', `${S}/runs/${run.id}/payee`, { user: payer }))).toBe(
        'BANK_CHANGE_PENDING',
      );
      expect(reasonOf(await flow.pay(ok))).toBe('BANK_CHANGE_PENDING');
      // … but money that was already sent to the checked account is recorded.
      const paid = await flow.pay(ok, { paidAt: before.toISOString() });
      expect(paid.statusCode, paid.body).toBe(200);
      expect((await cradle().db.vndPayment.findFirst({ where: { runId: run.id } }))?.last4).toBe(
        '9012',
      );
      expect((await flow.decideAccount(again)).statusCode).toBe(200);
      expect(data(await call(app, 'GET', `${S}/payees/${v}`, { user: checker }))).toMatchObject({
        last4: '8888',
        checkedBy: checker,
      });
    });

    it('the bank returns a payment: confirmed by a second person, due again, paid once more with a new UTR', async () => {
      const { v } = await example();
      await flow.account(v);
      const run = await flow.approve(await runFor(v));
      const utr = flow.utr();
      const paid = data<Row>(await flow.pay(run, { utr }));
      const back = (user: string) =>
        post(`/runs/${run.id}/payment-returned`, user, {
          expectedVersion: paid.version,
          returnedAt: new Date().toISOString(),
          reason: 'Account closed at the bank',
          proofReceipt: 'r',
        });
      const raised = await Promise.all(Array.from({ length: 5 }, () => back(superA)));
      expect(raised.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409, 409]);
      const ret = data<Row>(raised.find((r) => r.statusCode === 201) ?? (raised[0] as never));
      // Taking the money from the vendor as well is refused.
      expect(
        reasonOf(
          await post('/reversals', maker, { runId: run.id, amountPaise: 1, reason: 'Twice' }),
        ),
      ).toBe('RETURN_PENDING');
      const confirm = (user: string) =>
        post(`/payment-returns/${ret.id}/approve`, user, { expectedVersion: ret.version });
      expect(reasonOf(await confirm(superA))).toBe('SAME_PERSON');
      const tries = await Promise.all(Array.from({ length: 10 }, () => confirm(checker)));
      expect(tries.filter((r) => r.statusCode === 200)).toHaveLength(1);
      const due = data<Row & { payments: Payment[] }>(
        await call(app, 'GET', `${S}/runs/${run.id}`, { user: maker }),
      );
      expect(due.status).toBe('APPROVED');
      expect(only(await payables(v)).status).toBe('IN_RUN');
      expect(reasonOf(await flow.pay(due, { utr }))).toBe('UTR_USED');
      const again = await Promise.all(Array.from({ length: 5 }, () => flow.pay(due)));
      expect(again.filter((r) => r.statusCode === 200)).toHaveLength(1);
      const now = data<{ payments: Payment[] }>(
        await call(app, 'GET', `${S}/runs/${run.id}`, { user: maker }),
      );
      expect(now.payments.map((p) => [p.attempt, p.returnStatus])).toEqual([
        [1, 'APPROVED'],
        [2, null],
      ]);
      // Paid twice, returned once: the vendor has the money once and nothing was deducted.
      const st = await post('/statements', maker, { vendorId: v, from: yesterday, to: dayAgo(0) });
      expect(data<{ totals: object }>(st).totals).toMatchObject({
        paidPaise: 9_000_000,
        deductionsPaise: 0,
      });
      const seen = data<{ timeline: { status: string }[] }>(
        await (await portal(v)).get(`/payout-runs/${run.id}`),
      );
      expect(seen.timeline.filter((t) => t.status === 'RETURNED')).toHaveLength(1);
    });

    it('approve several runs at once: each on its own, never your own, Super Admin included', async () => {
      const runs = await Promise.all(
        [maker, maker, superA].map(async (user) => {
          const { v } = await example();
          await flow.dueOn(v);
          const run = only(data<{ runs: Run[] }>(await flow.generate(v, user)).runs);
          const s = await post(`/runs/${run.id}/submit`, user, { expectedVersion: run.version });
          return { ...run, ...data<Row>(s) };
        }),
      );
      const res = data<{ approved: number; results: { ok: boolean; problem: string | null }[] }>(
        await post('/runs/approve', superA, { ids: [...runs.map((r) => r.id), randomUUID()] }),
      );
      expect(res.approved).toBe(2);
      expect(res.results.map((r) => r.ok)).toEqual([true, true, false, false]);
      expect(res.results[2]?.problem).toContain('did not prepare');
    });

    it('TDS: off by default; on what goes above the yearly limit at payment, or fixed when the goods leave', async () => {
      expect(await runFor<Run>((await example()).v)).toMatchObject({ tdsPaise: 0 });
      // Limit ₹1,00,000: the first ₹90,000 carry none, of the next ₹90,000 only ₹80,000 count.
      tds = { bps: 10, limitPaise: 10_000_000, atDispatch: false };
      const { v } = await example();
      const first = await paidRun(v, dayAgo(2));
      expect([first.tdsPaise, first.netPaise]).toEqual([0, 9_000_000]);
      const t = wh.title(v, { qty: 100 });
      await deliver(t);
      expect(await runFor<Run>(v)).toMatchObject({ tdsPaise: 8000, netPaise: 8_992_000 });

      tds = { bps: 10, limitPaise: 10_000_000, atDispatch: true };
      const { v: w, sales } = await example(2);
      expect((await payables(w)).map((p) => p.tdsPaise)).toEqual([0n, 8000n]);
      const back = await returned(w, sales[1]?.id ?? '', 50);
      // A return gives back its share of what its own sale deducted.
      expect(back.tdsPaise).toBe(-4000n);
      expect(await runFor<Run>(w)).toMatchObject({
        grossPaise: 13_500_000,
        tdsPaise: 4000,
        netPaise: 13_496_000,
      });
      tds = null;
    });

    it('offers: the vendor pays for its own, FarmX for the rest', async () => {
      const v = wh.newVendor();
      await term(v, { basis: 'RATE', ratePaise: 90_000 });
      const off = { vendorDiscountPaise: '100000', farmxDiscountPaise: '50000' };
      const rate = await deliver(wh.title(v, { qty: 10, unitPricePaise: '85000', ...off }));
      expect([rate.grossPaise, rate.gstPaise]).toEqual([800_000n, 40_000n]);
      const w = wh.newVendor();
      await term(w, { basis: 'COMMISSION', commissionBps: 1000 });
      // Sold at ₹850 after ₹50 of FarmX and ₹100 of the vendor per unit … the price already has both off.
      const share = await deliver(wh.title(w, { qty: 10, unitPricePaise: '100000', ...off }));
      expect([share.grossPaise, share.commissionPaise]).toEqual([950_000n, 95_000n]);
    });

    it('positions and the accounting feeds tell the same money', async () => {
      const read = async <T>(path: string) => {
        const res = await app.inject({
          method: 'GET',
          url: `/internal/settlements/accounting/${path}`,
          headers: { 'x-internal-token': SERVICE_TOKEN },
        });
        expect(res.statusCode, res.body).toBe(200);
        return data<T>(res);
      };
      const { v, sales } = await example(2);
      // What the books must agree with: goods on the road, what is owed, and the GST kept back in it.
      const balance = async (of = v) =>
        (await read<{ vendorId: string }[]>('balances')).find((b) => b.vendorId === of);
      const { v: other } = await example(1);
      const road = wh.title(other, { qty: 100, titleTrigger: 'DISPATCH' });
      await deliver(road);
      expect(await balance(other)).toMatchObject({ notDuePaise: 9_450_000, duePaise: 9_450_000 });
      // Failed delivery: the sale nobody was owed for yet closes.
      await deliver(wh.title(other, { kind: 'REVERSAL', reversesId: road.id, qty: 100 }));
      expect(await balance(other)).toMatchObject({ notDuePaise: 0, duePaise: 9_450_000 });
      const pos = async () =>
        only(
          data<Record<string, unknown>[]>(
            await call(app, 'GET', `${S}/positions?vendorId=${v}`, { user: maker }),
          ),
        );
      expect(await pos()).toMatchObject({
        deliveredPaise: 18_900_000,
        gstHeldPaise: 900_000,
        payoutPaise: 18_000_000,
        status: 'NO_INVOICE',
        bank: 'MISSING',
      });
      const bill = only(await endDay(v));
      await (await portal(v)).upload([bill.id], 200, 18_900_000, 'GV/77');
      expect(await pos()).toMatchObject({ payoutPaise: 18_900_000, status: 'READY' });
      expect(await balance()).toMatchObject({ duePaise: 18_900_000, gstHeldPaise: 0 });
      const run = await paidRun(v);
      expect(run.netPaise).toBe(18_900_000);
      expect(
        data<unknown[]>(await call(app, 'GET', `${S}/positions?vendorId=${v}`, { user: maker })),
      ).toEqual([]);
      await returned(v, sales[0]?.id ?? '', 100);
      expect(await pos()).toMatchObject({ owesPaise: 9_450_000, payoutPaise: 0, status: 'OWES' });
      expect(await balance()).toMatchObject({ duePaise: -9_450_000 });

      const since = `${new Date(Date.now() - 120_000).toISOString()}_${randomUUID()}`;
      const feed = async <T>(name: string) =>
        (await read<{ items: T[] }>(`${name}?limit=500&after=${since}`)).items;
      const fed = (await feed<Bill & { invoice: { number: string } | null }>('bills')).find(
        (b) => b.id === bill.id,
      );
      expect(fed).toMatchObject({
        valuePaise: 18_000_000,
        gstPaise: 900_000,
        status: 'MATCHED',
        invoice: { number: 'GV/77' },
        // Two products, so two lines.
        lines: Array(2).fill({
          units: 100,
          valuePaise: 9_000_000,
          gstPaise: 450_000,
          gstBps: 500,
        }) as object[],
      });
      // Opened from a ledger entry: the bill, and the vendor's own invoice file.
      expect(await read(`bill-of?titleEventId=${sales[0]?.id ?? ''}`)).toEqual({ billId: bill.id });
      expect(await read(`bill-of?titleEventId=${randomUUID()}`)).toEqual({ billId: null });
      expect(await read(`bills/${bill.id}/file`)).toMatchObject({
        mime: 'application/pdf',
        base64: expect.any(String) as string,
      });
      const fedRun = (await feed<Run & { payments: object[] }>('runs')).find(
        (r) => r.id === run.id,
      );
      expect(fedRun).toMatchObject({
        netPaise: 18_900_000,
        tdsAtPaymentPaise: 0,
        payments: [{ attempt: 1, amountPaise: 18_900_000, last4: '9012' }],
        returns: [],
      });
      expect(
        (await app.inject({ method: 'GET', url: '/internal/settlements/accounting/deductions' }))
          .statusCode,
      ).toBe(401);

      // The 180-day rule for input GST: what is still unpaid counts, what was paid does not.
      const late = await example(1);
      const { vndPayable } = cradle().db;
      const old = new Date('2001-01-01T00:00:00.000Z');
      await vndPayable.updateMany({
        where: { vendorId: { in: [v, late.v] }, kind: 'TRANSFER' },
        data: { occurredAt: old },
      });
      const unpaid = (
        await read<{ vendorId: string }[]>('unpaid-since?before=2001-01-02T00:00:00.000Z')
      ).filter((u) => [v, late.v].includes(u.vendorId));
      expect(unpaid).toMatchObject([{ vendorId: late.v, amountPaise: 9_450_000, payables: 1 }]);
    });

    it('race: sales, returns, the end of the day, invoices and runs at once never lose or double a paisa', async () => {
      await Promise.all(
        Array.from({ length: 4 }, async (_, i) => {
          const { v, sales } = await example(3);
          const bill = only(await endDay(v, dayAgo(3)));
          await flow.dueOn(v, dayAgo(2));
          const vendor = await portal(v);
          await Promise.all([
            vendor.upload([bill.id], 300, 28_350_000, `RC/${String(i)}`),
            vendor.upload([bill.id], 300, 28_350_000, `RC/${String(i)}B`),
            returned(v, sales[0]?.id ?? '', 10),
            flow.generate(v, maker, dayAgo(2)),
            deliver(wh.title(v, { qty: 100 })),
            cradle().settlementBills.closeDays(),
          ]);
          expect(
            await cradle().db.vndTaxInvoice.count({ where: { vendorId: v, status: 'MATCHED' } }),
          ).toBe(1);
          // Everything left goes into one more run; the open bill of today still holds its GST.
          await runFor(v);
          const runs = await cradle().db.vndRun.findMany({ where: { vendorId: v } });
          const rows = await payables(v);
          const held = rows
            .filter((p) => p.gstReleasedAt === null)
            .reduce((n, p) => n + p.gstPaise, 0n);
          expect(rows.every((p) => p.status === 'IN_RUN' || p.status === 'SETTLED')).toBe(true);
          const paidOut = runs.reduce((n, r) => n + r.netPaise, 0n);
          const unclaimedGst = rows
            .filter((p) => p.gstReleasedAt !== null && p.gstRunId === null)
            .reduce((n, p) => n + p.gstPaise, 0n);
          expect(paidOut + held + unclaimedGst).toBe(rows.reduce((n, p) => n + p.amountPaise, 0n));
          const bills = await cradle().db.vndBill.findMany({ where: { vendorId: v } });
          expect(bills.reduce((n, b) => n + b.valuePaise + b.gstPaise, 0n)).toBe(
            rows.reduce((n, p) => n + p.amountPaise, 0n),
          );
        }),
      );
    });
  },
);
