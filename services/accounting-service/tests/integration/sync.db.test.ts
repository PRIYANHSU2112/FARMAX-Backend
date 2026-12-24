import { randomUUID } from 'node:crypto';

import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';
import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { istDay } from '../../src/shared/clock.js';
import {
  DB_URL,
  INTERNAL_TOKEN,
  booksOf,
  buildTestApp,
  call,
  charteredAccountant,
  data,
  finance,
  reasonOf,
  staff,
  superAdmin,
} from './harness.js';
import { FEEDS, Owners, TestOrder, gstin, next } from './owners.js';

interface Issue {
  id: string;
  kind: string;
  refKey: string;
  subject: string;
  detail: string;
  status: string;
  version: number;
  attempts: number;
}
interface DocumentRow {
  refId: string;
  docNo: string;
  status: string;
  journalId: string | null;
  totalPaise: number;
}

/** Midday IST of a day this month, and of a day in the month before. */
const DAY_MS = 86_400_000;
const now = new Date();
const today = istDay(now);
const thisMonth = today.slice(0, 7);
const lastDay = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, 0));
const lastMonthDay = lastDay.toISOString().slice(0, 10);
const noon = (day: string) => `${day}T06:30:00.000Z`;
const NOW = new Date(now.getTime() - 60_000).toISOString();

describe.skipIf(DB_URL === undefined)('records of the other services enter the books', () => {
  let app: FastifyInstance;
  const owners = new Owners();
  const vendorId = randomUUID();
  const user = finance();

  const sync = () => app.diContainer.resolve('syncService');
  const order = (o?: ConstructorParameters<typeof TestOrder>[2]) =>
    new TestOrder(owners, vendorId, o);

  const booked = (...keys: string[]) => booksOf(app).booked(...keys);
  const dayOf = (key: string) => booksOf(app).dayOf(key);
  const openIssues = async (kind: string) =>
    data<Issue[]>(await call(app, 'GET', `/issues?status=OPEN&kind=${kind}&limit=100`, { user }));

  beforeAll(async () => {
    app = await buildTestApp();
    owners.install(app);
    owners.put(FEEDS.vendors, {
      id: vendorId,
      code: 'V-1',
      name: 'Interferon Labs',
      gstin: null,
      status: 'ACTIVE',
    });
    await sync().runAll();
  });
  afterAll(() => app.close());

  it('the example order: every balance as in the plan', async () => {
    const o = order();
    const payment = o.paid(NOW, 10_500_000);
    const invoice = o.putDocument({ issuedAt: NOW });
    await sync().runAll();
    // Paid and invoiced, not dispatched: only the money is in the books.
    expect(await booked(`cap:${payment}`)).toEqual({
      GATEWAY_CLEARING: 10_500_000,
      CUSTOMER_ADVANCES: -10_500_000,
    });
    expect(await booked(`sale:${invoice.id}`)).toEqual({});

    o.leaves(NOW, invoice.docNo);
    const payable = o.payable({ at: NOW });
    await sync().runAll();
    expect(await booked(`sale:${invoice.id}`)).toEqual({
      CUSTOMER_ADVANCES: 10_500_000,
      SALES: -10_000_000,
      OUTPUT_CGST: -250_000,
      OUTPUT_SGST: -250_000,
    });
    expect(await booked(`vsale:${o.allocationId}`)).toEqual({
      CONSIGNMENT_COST: 9_000_000,
      INPUT_GST_PENDING: 450_000,
      VENDOR_NOT_DUE: -9_450_000,
    });
    expect(await booked(`vdue:${payable}`)).toEqual({});

    o.payable({ id: payable, at: NOW, dueAt: NOW });
    await sync().runAll();
    expect(await booked(`vdue:${payable}`)).toEqual({
      VENDOR_NOT_DUE: 9_450_000,
      VENDOR_DUE: -9_450_000,
    });
  });

  it('delivery fee and round-off are the same on the invoice and in the books', async () => {
    const o = order({ freight: 50_000, roundOff: -40, qty: 1, unit: 123_440, gstRateBp: 1000 });
    const invoice = o.putDocument({ issuedAt: NOW });
    o.leaves(NOW, invoice.docNo);
    await sync().runAll();
    expect(await booked(`sale:${invoice.id}`)).toEqual({
      CUSTOMER_ADVANCES: invoice.grandTotalPaise,
      SALES: -123_440,
      DELIVERY_INCOME: -50_000,
      OUTPUT_CGST: -invoice.cgstPaise,
      OUTPUT_SGST: -invoice.sgstPaise,
      ROUND_OFF: 40,
    });
  });

  it('an inter-state sale posts IGST; a wallet order uses the wallet, once', async () => {
    const o = order({ interState: true, qty: 2 });
    const invoice = o.putDocument({ issuedAt: NOW });
    const payment = o.paid(NOW, invoice.grandTotalPaise, 'WALLET');
    o.leaves(NOW, invoice.docNo);
    await sync().runAll();
    expect(await booked(`sale:${invoice.id}`, `cap:${payment}`)).toEqual({
      CUSTOMER_WALLETS: invoice.grandTotalPaise,
      SALES: -200_000,
      OUTPUT_IGST: -10_000,
    });
  });

  it('a credit note posts only after its sale, also when it was read first', async () => {
    const o = order();
    const invoiceId = randomUUID();
    const note = o.putDocument({ issuedAt: NOW, creditOf: invoiceId, units: 10 });
    await sync().runAll();
    expect(await booked(`cn:${note.id}`)).toEqual({});
    const invoice = o.putDocument({
      id: invoiceId,
      issuedAt: NOW,
      status: 'PARTIALLY_CREDITED',
    });
    await sync().runAll();
    expect(await booked(`cn:${note.id}`)).toEqual({});
    o.leaves(NOW, invoice.docNo);
    const refund = o.refunded(NOW, 1_050_000, randomUUID());
    await sync().runAll();
    expect(await booked(`cn:${note.id}`)).toEqual({
      SALES_RETURNS: 1_000_000,
      OUTPUT_CGST: 25_000,
      OUTPUT_SGST: 25_000,
      CUSTOMER_ADVANCES: -1_050_000,
    });
    expect(await booked(`ref:${refund}`)).toEqual({
      CUSTOMER_ADVANCES: 1_050_000,
      GATEWAY_CLEARING: -1_050_000,
    });
  });

  it('a delivery that failed because of the buyer: its charge is an income of its own', async () => {
    const o = order({ freight: 20_000 });
    const invoice = o.putDocument({ issuedAt: NOW });
    const charge = {
      ...o.document({ issuedAt: NOW, units: 0 }),
      shipmentId: null,
      originalDocId: invoice.id,
      idempotencyKey: `fd:cnr:${invoice.id}`,
    };
    owners.put(FEEDS.invoices, charge);
    await sync().runAll();
    expect(await booked(`sale:${charge.id}`)).toEqual({
      CUSTOMER_ADVANCES: 21_000,
      FAILED_DELIVERY_INCOME: -20_000,
      OUTPUT_CGST: -500,
      OUTPUT_SGST: -500,
    });
  });

  it('an invoice reissued before dispatch: one sale, from the latest invoice', async () => {
    const o = order();
    const first = o.putDocument({ issuedAt: new Date(now.getTime() - 5 * 60_000).toISOString() });
    const note = o.putDocument({
      issuedAt: new Date(now.getTime() - 4 * 60_000).toISOString(),
      creditOf: first.id,
      isVoid: true,
    });
    o.putDocument({ ...first, issuedAt: first.issuedAt, status: 'CREDITED', id: first.id });
    const second = o.putDocument({ issuedAt: new Date(now.getTime() - 3 * 60_000).toISOString() });
    o.leaves(NOW, second.docNo, true);
    await sync().runAll();
    expect(await booked(`sale:${first.id}`, `cn:${note.id}`, `undispatched:${first.id}`)).toEqual(
      {},
    );
    expect((await booked(`sale:${second.id}`)).SALES).toBe(-10_000_000);
    const list = data<DocumentRow[]>(
      await call(app, 'GET', `/documents?types=SALES_INVOICE&q=${o.orderNo}`, { user }),
    );
    expect(list.map((d) => [d.docNo, d.status, d.journalId !== null])).toEqual(
      expect.arrayContaining([
        [first.docNo, 'VOID', false],
        [second.docNo, 'ISSUED', true],
      ]),
    );
  });

  it('month end in time: void in the old month, sale from the new invoice in the new one', async () => {
    const o = order();
    const first = o.putDocument({ issuedAt: noon(lastMonthDay) });
    const note = o.putDocument({
      issuedAt: `${lastMonthDay}T18:01:00.000Z`,
      creditOf: first.id,
      isVoid: true,
    });
    await sync().runAll();
    await sync().monthEnds(1);
    const second = o.putDocument({ issuedAt: NOW });
    o.leaves(NOW, second.docNo, true);
    await sync().runAll();
    expect(await booked(`sale:${first.id}`, `cn:${note.id}`, `undispatched:${first.id}`)).toEqual(
      {},
    );
    expect(await dayOf(`sale:${second.id}`)).toBe(istDay(new Date(NOW)));
  });

  it('month end missed: GST in the old month, taken back by the credit note in the new one', async () => {
    const o = order();
    const first = o.putDocument({ issuedAt: noon(lastMonthDay) });
    await sync().runAll();
    await sync().monthEnds(1);
    expect(await dayOf(`undispatched:${first.id}`)).toBe(lastMonthDay);
    expect(await booked(`undispatched:${first.id}`)).toEqual({
      GST_UNDISPATCHED: 500_000,
      OUTPUT_CGST: -250_000,
      OUTPUT_SGST: -250_000,
    });
    const note = o.putDocument({ issuedAt: NOW, creditOf: first.id, isVoid: true });
    const second = o.putDocument({ issuedAt: NOW });
    o.leaves(NOW, second.docNo, true);
    await sync().runAll();
    expect(await booked(`undispatched:${first.id}`, `cn:${note.id}`)).toEqual({});
    expect((await dayOf(`cn:${note.id}`))?.slice(0, 7)).toBe(thisMonth);
    expect((await booked(`sale:${second.id}`)).SALES).toBe(-10_000_000);
  });

  it('an invoice of last month that leaves this month owes its GST only once', async () => {
    const o = order();
    const invoice = o.putDocument({ issuedAt: noon(lastMonthDay) });
    o.leaves(NOW, invoice.docNo);
    await sync().runAll();
    await sync().monthEnds(1);
    expect(await booked(`undispatched:${invoice.id}`, `sale:${invoice.id}`)).toEqual({
      CUSTOMER_ADVANCES: 10_500_000,
      SALES: -10_000_000,
      OUTPUT_CGST: -250_000,
      OUTPUT_SGST: -250_000,
    });
  });

  it('goods back before they were due close the sale; after that they come off the vendor', async () => {
    const early = order();
    early.payable({ at: NOW, status: 'CLOSED' });
    const r1 = randomUUID();
    early.payable({ kind: 'REVERSAL', at: NOW, status: 'CLOSED', titleEventId: r1 });
    const late = order();
    const p = late.payable({ at: NOW, dueAt: NOW });
    const r2 = randomUUID();
    late.payable({ kind: 'REVERSAL', units: 10, at: NOW, dueAt: NOW, titleEventId: r2 });
    await sync().runAll();
    expect(await booked(`vsale:${early.allocationId}`, `vrev:${r1}`)).toEqual({});
    expect(await booked(`vsale:${late.allocationId}`, `vdue:${p}`, `vrev:${r2}`)).toEqual({
      CONSIGNMENT_COST: 8_100_000,
      INPUT_GST_PENDING: 405_000,
      VENDOR_DUE: -8_505_000,
    });
  });

  it('damage before sale: GST is part of the loss until the CA says otherwise', async () => {
    const o = order();
    const t = randomUUID();
    o.payable({ kind: 'LOSS', units: 10, at: NOW, dueAt: NOW, titleEventId: t });
    await sync().runAll();
    expect(await booked(`vloss:${t}`)).toEqual({ STOCK_LOSS: 945_000, VENDOR_DUE: -945_000 });
  });

  it('units that never reached the buyer: a loss of FarmX, a claim on the carrier, or nothing', async () => {
    /** 100 units sold, then 10 of them kept by FarmX; what the second entry changes. */
    const kept = async (borneBy: 'FARMX' | 'LOGISTICS' | 'BUYER') => {
      const o = order();
      const t = randomUUID();
      const due = o.payable({ at: NOW, dueAt: NOW });
      o.payable({ kind: 'KEPT', units: 10, at: NOW, titleEventId: t, borneBy });
      await sync().runAll();
      // The vendor keeps the money for all 100 units.
      expect((await booked(`vsale:${o.allocationId}`, `vdue:${due}`)).VENDOR_DUE).toBe(-9_450_000);
      return booked(`vloss:${t}`);
    };
    const loss = { STOCK_LOSS: 945_000, CONSIGNMENT_COST: -900_000, INPUT_GST_PENDING: -45_000 };
    const claim = { LOGISTICS_CLAIMS: 945_000, LOSS_RECOVERED: -945_000 };
    expect(await kept('FARMX')).toEqual(loss);
    expect(await kept('LOGISTICS')).toEqual({ ...loss, ...claim });
    expect(await kept('BUYER')).toEqual({});

    const o = order();
    const t = randomUUID();
    o.payable({
      kind: 'LOSS',
      units: 10,
      at: NOW,
      dueAt: NOW,
      titleEventId: t,
      borneBy: 'LOGISTICS',
    });
    await sync().runAll();
    expect(await booked(`vloss:${t}`)).toEqual({
      STOCK_LOSS: 945_000,
      VENDOR_DUE: -945_000,
      ...claim,
    });
  });

  it('GST on losses can be claimed from the day the CA says so: only the value is lost', async () => {
    const db = app.diContainer.resolve('db');
    const createdBy = randomUUID();
    await db.accRule.create({
      data: {
        key: 'loss.gst_reversed',
        value: false,
        validFrom: new Date(today),
        reason: 'Test',
        createdBy,
      },
    });
    const o = order();
    const [lost, kept] = [randomUUID(), randomUUID()];
    o.payable({ kind: 'LOSS', units: 10, at: NOW, dueAt: NOW, titleEventId: lost });
    o.payable({ kind: 'KEPT', units: 10, at: NOW, titleEventId: kept, borneBy: 'LOGISTICS' });
    try {
      await sync().runAll();
    } finally {
      await db.accRule.deleteMany({ where: { createdBy } });
    }
    expect(await booked(`vloss:${lost}`)).toEqual({
      STOCK_LOSS: 900_000,
      INPUT_GST_PENDING: 45_000,
      VENDOR_DUE: -945_000,
    });
    expect(await booked(`vloss:${kept}`)).toEqual({
      STOCK_LOSS: 900_000,
      CONSIGNMENT_COST: -900_000,
      LOGISTICS_CLAIMS: 900_000,
      LOSS_RECOVERED: -900_000,
    });
  });

  it('returns, lost goods and count shortages without a decision wait in Needs attention', async () => {
    const [ret, loss, batch] = [randomUUID(), randomUUID(), randomUUID()];
    const row = { warehouseName: 'Nuzvid', since: noon(lastMonthDay) };
    let waiting = [
      { ...row, kind: 'RETURN', key: ret, no: 'RX-2612-0001', about: 'SHP-1', units: 3 },
      { ...row, kind: 'LOSS', key: loss, no: 'LC-2612-0001', about: 'SHP-2', units: 2 },
      { ...row, kind: 'COUNT', key: batch, no: 'LAS-77', about: 'Interferon Labs', units: 5 },
    ];
    owners.answer('/internal/wms/accounting/waiting', () => waiting);
    const checks = app.diContainer.resolve('syncChecks');
    await checks.waiting();
    const mine = async () =>
      (await openIssues('STOCK')).map((i) => i.refKey).filter((k) => !k.startsWith('x'));
    expect((await mine()).sort()).toEqual([`count:${batch}`, `loss:${loss}`, `return:${ret}`]);
    expect((await openIssues('STOCK')).map((i) => i.subject)).toEqual(
      expect.arrayContaining([
        'Return RX-2612-0001: 3 units not decided',
        'Loss case LC-2612-0001: 2 units missing',
        'Batch LAS-77: 5 vendor units less after counts',
      ]),
    );
    waiting = waiting.slice(1, 2);
    await checks.waiting();
    expect(await mine()).toEqual([`loss:${loss}`]);
    waiting = [];
    await checks.waiting();
    expect(await mine()).toEqual([]);
  });

  it('Consignment Register: live from the warehouse, for the CA too, never without accounting.view', async () => {
    const lot = { id: randomUUID(), vendorName: 'Interferon Labs', batchNo: 'LAS-77', units: 100 };
    const totals = { units: 100, vendors: 1, undecided: 0, dueSoon: 0, returnNow: 0, overdue: 0 };
    owners.answer('/internal/wms/accounting/consignment?', () => ({
      items: [lot],
      nextCursor: 'c1',
    }));
    owners.answer('/internal/wms/accounting/consignment/totals?', () => totals);
    const ca = charteredAccountant();
    const res = await call(app, 'GET', `/consignment?vendorId=${vendorId}&state=DUE_SOON&limit=1`, {
      user: ca,
    });
    expect(data(res)).toEqual([lot]);
    expect(res.json()).toMatchObject({ meta: { nextCursor: 'c1' } });
    expect(owners.asked.at(-1)).toBe(
      `/internal/wms/accounting/consignment?vendorId=${vendorId}&state=DUE_SOON&limit=1`,
    );
    expect(data(await call(app, 'GET', '/consignment/totals', { user: ca }))).toEqual(totals);
    expect((await call(app, 'GET', '/consignment', { user: staff([], []) })).statusCode).toBe(403);
    expect((await call(app, 'GET', '/consignment?state=LATE', { user: ca })).statusCode).toBe(422);
  });

  const vendorParty = async () =>
    (
      await app.diContainer
        .resolve('db')
        .accParty.findFirst({ where: { type: 'VENDOR', refId: vendorId } })
    )?.id ?? '';

  it('vendor payout: paid, returned by the bank, paid again: the vendor has the money once', async () => {
    const run = (over: object) =>
      owners.put(FEEDS.runs, {
        id: runId,
        runNo,
        vendorId,
        status: 'PAID',
        grossPaise: 9_000_000,
        gstPaise: 450_000,
        gstHeldPaise: 450_000,
        gstReleasedPaise: 0,
        deductionsPaise: 0,
        tdsPaise: 9_000,
        tdsAtPaymentPaise: 9_000,
        returns: [],
        payments: [],
        ...over,
      });
    const [runId, p1, p2, back] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const runNo = next('SET-');
    const pay = (id: string, attempt: number) => ({
      id,
      attempt,
      utr: next('UTR'),
      paidAt: NOW,
      amountPaise: 8_991_000,
      last4: '9012',
    });
    const first = pay(p1, 1);
    run({ status: 'APPROVED' });
    await sync().run('vendor_payouts');
    expect(await booked(`rtds:${runId}`)).toEqual({});
    run({ payments: [first] });
    await sync().run('vendor_payouts');
    expect(await booked(`vpay:${p1}`, `rtds:${runId}`)).toEqual({
      VENDOR_DUE: 9_000_000,
      BANK: -8_991_000,
      TDS_PAYABLE: -9_000,
    });
    run({
      payments: [first, pay(p2, 2)],
      returns: [{ id: back, returnNo: next('PRT-'), paymentId: p1, returnedAt: NOW }],
    });
    await sync().run('vendor_payouts');
    expect(await booked(`vpay:${p1}`, `vret:${back}`)).toEqual({});
    expect(await booked(`vpay:${p2}`)).toEqual({ VENDOR_DUE: 8_991_000, BANK: -8_991_000 });

    // The CA opens it from any of its ledger lines: masked account, no way to change it.
    const ca = charteredAccountant();
    const list = data<(DocumentRow & { reference: string })[]>(
      await call(app, 'GET', `/documents?types=PAYOUT&section=VENDOR&q=${first.utr}`, { user: ca }),
    );
    expect(list).toMatchObject([{ docNo: runNo, status: 'RETURNED', reference: first.utr }]);
    const detail = await call(app, 'GET', `/documents/PAYOUT/${p1}`, { user: ca });
    expect(data<{ journals: object[]; lines: { totalPaise: number }[] }>(detail)).toMatchObject({
      hasFile: false,
      meta: { bankAccountEnding: '9012' },
    });
    expect(data<{ journals: object[] }>(detail).journals).toHaveLength(3);
    expect(
      data<{ lines: { totalPaise: number }[] }>(detail).lines.reduce((n, l) => n + l.totalPaise, 0),
    ).toBe(8_991_000);
    const entry = data<{ id: string }[]>(
      await call(app, 'GET', `/journals?sourceType=TAX&q=${runNo}`, { user: ca }),
    )[0];
    expect(
      data<{ document: object }>(
        await call(app, 'GET', `/journals/${entry?.id ?? ''}`, { user: ca }),
      ).document,
    ).toMatchObject({ type: 'PAYOUT', refId: p1 });
  });

  it('TDS taken when the goods leave: off the undue part, then only the net is due', async () => {
    const o = order();
    const id = o.payable({ at: NOW, tdsPaise: 9_000 });
    await sync().run('payables');
    expect(await booked(`vsale:${o.allocationId}`, `vtds:${o.titleEventId}`)).toMatchObject({
      VENDOR_NOT_DUE: -9_441_000,
      TDS_PAYABLE: -9_000,
    });
    o.payable({ id, at: NOW, dueAt: NOW, tdsPaise: 9_000 });
    const t = randomUUID();
    o.payable({
      kind: 'REVERSAL',
      units: 50,
      at: NOW,
      dueAt: NOW,
      titleEventId: t,
      tdsPaise: -4_500,
    });
    await sync().run('payables');
    expect(
      await booked(
        `vsale:${o.allocationId}`,
        `vtds:${o.titleEventId}`,
        `vdue:${id}`,
        `vrev:${t}`,
        `vtds:${t}`,
      ),
    ).toEqual({
      CONSIGNMENT_COST: 4_500_000,
      INPUT_GST_PENDING: 225_000,
      TDS_PAYABLE: -4_500,
      VENDOR_DUE: -4_720_500,
    });
  });

  it('vendor charges: each kind on its account, GST inside only when the CA says so', async () => {
    const charge = (kind: string, decidedAt = NOW) => {
      const id = randomUUID();
      owners.put(FEEDS.deductions, {
        id,
        dedNo: next('DED-'),
        vendorId,
        kind,
        sourceNo: 'RTV-1',
        amountPaise: 118_000,
        reason: 'Return freight of RTV-1',
        status: 'APPROVED',
        decidedAt,
      });
      return `vded:${id}`;
    };
    const from = istDay(
      new Date(now.getTime() + (4_000 + Math.floor(Math.random() * 3_000)) * DAY_MS),
    );
    const admin = superAdmin();
    expect(
      (
        await call(app, 'POST', '/rules', {
          user: admin,
          payload: {
            key: 'gst.vendor_charges_bps',
            value: '18',
            validFrom: from,
            reason: 'Test of GST on charges',
          },
        })
      ).statusCode,
    ).toBe(201);
    const keys = ['RTV_FREIGHT', 'STORAGE', 'WRITE_OFF', 'REVERSAL', 'DEBIT_NOTE'].map((k) =>
      charge(k),
    );
    const taxed = charge('RTV_FREIGHT', noon(from));
    const config = app.diContainer.resolve('config');
    app.diContainer.register({ config: asValue({ ...config, SELLER_GSTIN: gstin('37') }) });
    await sync().run('vendor_charges');
    app.diContainer.register({ config: asValue(config) });
    await app.diContainer.resolve('db').accRule.deleteMany({ where: { createdBy: admin } });
    const accounts = await Promise.all(keys.map((k) => booked(k)));
    expect(accounts).toEqual(
      [
        'FREIGHT_RECOVERED',
        'OTHER_INCOME',
        'LOSS_RECOVERED',
        'CONSIGNMENT_COST',
        'SUPPLIER_PAYABLE',
      ].map((account) => ({ VENDOR_DUE: 118_000, [account]: -118_000 })),
    );
    expect(await booked(taxed)).toEqual({
      VENDOR_DUE: 118_000,
      FREIGHT_RECOVERED: -100_000,
      OUTPUT_CGST: -9_000,
      OUTPUT_SGST: -9_000,
    });
  });

  it('the daily vendor bill: register, its file, and the way back from a purchase entry', async () => {
    const o = order();
    const payable = o.payable({ at: NOW, dueAt: NOW });
    const bill = {
      id: randomUUID(),
      billNo: next('VDB-'),
      vendorId,
      buyerGstin: gstin('36'),
      billDate: `${today}T00:00:00.000Z`,
      kind: 'INVOICE',
      status: 'WAITING',
      units: 100,
      valuePaise: 9_000_000,
      gstPaise: 450_000,
      invoice: null as object | null,
      lines: [
        {
          variantId: o.variantId,
          sku: 'VAC-1',
          productName: 'Lasota vaccine',
          hsnCode: '30024200',
          gstBps: 500,
          units: 100,
          valuePaise: 9_000_000,
          gstPaise: 450_000,
        },
      ],
    };
    owners.put(FEEDS.bills, bill);
    await app.diContainer.resolve('db').accParty.update({
      where: { id: await vendorParty() },
      data: { gstin: gstin('37', 'AAACI1234F') },
    });
    await sync().runAll();
    const ca = charteredAccountant();
    const open = () => call(app, 'GET', `/documents/VENDOR_BILL/${bill.id}`, { user: ca });
    expect(data(await open())).toMatchObject({
      docNo: bill.billNo,
      partyName: 'Interferon Labs',
      status: 'WAITING',
      section: 'INVOICE',
      igstPaise: 450_000,
      totalPaise: 9_450_000,
      hasFile: false,
      lines: [{ hsnSac: '30024200', qty: 100, igstPaise: 450_000 }],
    });
    const file = () => call(app, 'GET', `/documents/VENDOR_BILL/${bill.id}/file`, { user: ca });
    expect(reasonOf(await file())).toBe('NO_FILE');

    bill.invoice = {
      number: 'GV/77',
      invoiceDate: `${today}T00:00:00.000Z`,
      status: 'MATCHED',
      amountPaise: 9_450_000,
    };
    owners.put(FEEDS.bills, { ...bill, status: 'MATCHED' });
    await sync().run('vendor_bills');
    owners.answer(`/internal/settlements/accounting/bills/${bill.id}/file`, () => ({
      fileName: 'gv-77.pdf',
      mime: 'application/pdf',
      base64: 'JVBERg==',
    }));
    expect(data(await file())).toMatchObject({ fileName: 'gv-77.pdf' });
    expect(
      data<DocumentRow[]>(
        await call(app, 'GET', '/documents?types=VENDOR_BILL&q=gv/77', { user: ca }),
      ).map((d) => d.refId),
    ).toContain(bill.id);

    owners.answer('/internal/settlements/accounting/bill-of', (path) => ({
      billId: path.endsWith(`?id=${payable}`) ? bill.id : null,
    }));
    const due = await app.diContainer
      .resolve('db')
      .accJournal.findUnique({ where: { sourceKey: `vdue:${payable}` } });
    expect(
      data<{ document: object }>(await call(app, 'GET', `/journals/${due?.id ?? ''}`, { user: ca }))
        .document,
    ).toMatchObject({ type: 'VENDOR_BILL', refId: bill.id, docNo: bill.billNo });
  });

  it('a purchase unpaid for 150 days is raised, and closes once it is paid', async () => {
    let unpaid = [{ vendorId, since: noon('2026-06-12'), amountPaise: 9_450_000, payables: 2 }];
    owners.answer('/internal/settlements/accounting/unpaid-since', () => unpaid);
    const checks = app.diContainer.resolve('syncChecks');
    await checks.unpaid();
    const mine = async () =>
      (await openIssues('PAYABLE')).find((i) => i.refKey === `unpaid:${vendorId}`);
    expect(await mine()).toMatchObject({ subject: 'Interferon Labs: not paid for 150 days' });
    expect((await mine())?.detail).toContain('₹94,500 for goods bought since 2026-06-12');
    unpaid = [];
    await checks.unpaid();
    expect(await mine()).toBeUndefined();
  });

  it('the shipment draft: a missing vendor rate keeps it inside, then sale and purchase post together', async () => {
    const o = order();
    const invoice = o.document({ issuedAt: NOW });
    owners.answer('/internal/invoices/accounting/one', () => invoice);
    let rate = false;
    owners.answer('/internal/settlements/quotes', () => [
      rate
        ? {
            allocationId: o.allocationId,
            ok: true,
            grossPaise: 9_000_000,
            commissionPaise: 0,
            gstPaise: 450_000,
            amountPaise: 9_450_000,
          }
        : { allocationId: o.allocationId, ok: false, reason: 'NO_TERM' },
    ]);
    const draft = async () =>
      data<{ status: string; error: string | null }>(
        await app.inject({
          method: 'POST',
          url: '/internal/accounting/drafts',
          headers: { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN },
          payload: {
            shipmentId: o.shipmentId,
            shipmentNo: o.shipmentNo,
            orderId: o.orderId,
            warehouseId: owners.warehouse.id,
            invoiceNo: invoice.docNo,
            lots: [
              {
                allocationId: o.allocationId,
                vendorId,
                variantId: o.variantId,
                batchId: randomUUID(),
                sku: 'VAC-1',
                qty: 100,
                unitPricePaise: 100_000,
                gstRate: '5.00',
                atDispatch: true,
              },
            ],
          },
        }),
      );
    expect(await draft()).toEqual({ status: 'ERROR', error: 'VAC-1: no vendor rate' });
    expect((await openIssues('DRAFT')).map((i) => i.refKey)).toContain(o.shipmentId);
    rate = true;
    expect(await draft()).toEqual({ status: 'READY', error: null });
    expect((await openIssues('DRAFT')).map((i) => i.refKey)).not.toContain(o.shipmentId);
    expect(await booked(`sale:${invoice.id}`, `vsale:${o.allocationId}`)).toEqual({});

    owners.put(FEEDS.invoices, invoice);
    o.leaves(NOW, invoice.docNo, true);
    await sync().run('dispatches');
    const both = await booked(`sale:${invoice.id}`, `vsale:${o.allocationId}`);
    expect(both.SALES).toBe(-10_000_000);
    expect(both.VENDOR_NOT_DUE).toBe(-9_450_000);
    // The payable of the same goods arrives later and changes nothing.
    o.payable({ at: NOW });
    await sync().runAll();
    expect(await booked(`vsale:${o.allocationId}`)).toEqual({
      CONSIGNMENT_COST: 9_000_000,
      INPUT_GST_PENDING: 450_000,
      VENDOR_NOT_DUE: -9_450_000,
    });
  });

  it('refuses a draft without the service token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/internal/accounting/drafts',
      payload: {},
    });
    expect(res.statusCode).toBe(401);
  });

  it('the same records read many times, also at the same moment, post once', async () => {
    const orders = Array.from({ length: 10 }, () => {
      const o = order();
      o.paid(NOW, 10_500_000);
      const invoice = o.putDocument({ issuedAt: NOW });
      o.leaves(NOW, invoice.docNo);
      const payable = o.payable({ at: NOW, dueAt: NOW });
      return { o, keys: [`sale:${invoice.id}`, `vsale:${o.allocationId}`, `vdue:${payable}`] };
    });
    await Promise.all(Array.from({ length: 4 }, () => sync().runAll()));
    await sync().retryOpen();
    const all = orders.flatMap((x) => x.keys);
    expect(
      await app.diContainer.resolve('db').accJournal.count({ where: { sourceKey: { in: all } } }),
    ).toBe(30);
    expect((await booked(...all)).SALES).toBe(-100_000_000);
    expect(data<{ balanced: boolean }>(await call(app, 'GET', '/summary', { user })).balanced).toBe(
      true,
    );
  });

  it('one bad record waits in Needs attention; the rest post; it posts when its cause is gone', async () => {
    const bad = order();
    const good = order();
    const own = owners.warehouse.gstin;
    bad.payable({ at: NOW });
    owners.warehouse.gstin = null;
    const invoice = good.putDocument({ issuedAt: NOW });
    good.leaves(NOW, invoice.docNo);
    await sync().runAll();
    expect((await booked(`sale:${invoice.id}`)).SALES).toBe(-10_000_000);
    const issue = (await openIssues('POSTING')).find((i) => i.subject.includes(bad.shipmentNo));
    expect(issue?.detail).toContain('no GSTIN');

    const close = await call(app, 'POST', `/issues/${issue?.id ?? ''}/close`, {
      user,
      payload: { expectedVersion: issue?.version, note: 'Not needed any more' },
    });
    expect([close.statusCode, reasonOf(close)]).toEqual([409, 'MUST_POST']);

    owners.warehouse.gstin = own;
    const again = await call(app, 'POST', `/issues/${issue?.id ?? ''}/retry`, { user });
    expect(data<Issue>(again).status).toBe('RESOLVED');
    expect((await booked(`vsale:${bad.allocationId}`)).VENDOR_NOT_DUE).toBe(-9_450_000);
  });

  it('a service that is down is late, not lost', async () => {
    const o = order();
    const payment = o.paid(NOW, 10_500_000);
    owners.down.add('payment');
    const r = await sync().runAll();
    expect(r.down).toEqual(expect.arrayContaining(['payments', 'refunds']));
    expect(await booked(`cap:${payment}`)).toEqual({});
    owners.down.clear();
    await sync().runAll();
    expect((await booked(`cap:${payment}`)).GATEWAY_CLEARING).toBe(10_500_000);
  });

  it('Rebuild posts everything again, twice with the same balances', async () => {
    const checker = finance();
    const totals = async () => {
      const res = await call(app, 'POST', '/rebuild', {
        user: checker,
        payload: { reason: 'Test of the rebuild' },
      });
      expect(res.statusCode).toBe(200);
      await sync().readAll();
      const s = data<{ balanced: boolean; debitPaise: number }>(
        await call(app, 'GET', '/summary', { user }),
      );
      expect(s.balanced).toBe(true);
      return s.debitPaise;
    };
    // Another test file may have cleared the books since the last read.
    await sync().readAll();
    const entries = () => app.diContainer.resolve('db').accJournal.count();
    const before = await entries();
    const first = await totals();
    expect(first).toBeGreaterThan(0);
    expect(await totals()).toBe(first);
    // Only entries of records that exist nowhere any more (earlier test runs) may be gone.
    expect(await entries()).toBeLessThanOrEqual(before);
  }, 30_000);

  it('the details drawer: read-only, for the CA too, without bank or contact data', async () => {
    const o = order();
    const invoice = o.putDocument({ issuedAt: NOW });
    o.leaves(NOW, invoice.docNo);
    await sync().runAll();
    const ca = charteredAccountant();
    const res = await call(app, 'GET', `/documents/SALES_INVOICE/${invoice.id}`, { user: ca });
    const d = data<{
      docNo: string;
      partyName: string;
      hasFile: boolean;
      journals: { journalNo: string; id: string; lines: object[] }[];
    }>(res);
    expect(d).toMatchObject({
      docNo: invoice.docNo,
      partyName: 'Ravi Poultry Farm',
      hasFile: true,
    });
    expect(d.journals).toHaveLength(1);
    expect(res.body).not.toMatch(/phone|email|accountNo|"upi":/i);

    const journal = data<{ document: { type: string; refId: string } }>(
      await call(app, 'GET', `/journals/${d.journals[0]?.id ?? ''}`, { user: ca }),
    );
    expect(journal.document).toMatchObject({ type: 'SALES_INVOICE', refId: invoice.id });

    owners.answer(`/internal/invoices/accounting/${invoice.id}/file`, () => ({
      url: 'https://files.example/x.pdf',
      expiresAt: NOW,
    }));
    const file = await call(app, 'GET', `/documents/SALES_INVOICE/${invoice.id}/file`, {
      user: ca,
    });
    expect(data<{ url: string }>(file).url).toBe('https://files.example/x.pdf');
    const audit = data<{ action: string; actorUserId: string }[]>(
      await call(app, 'GET', `/audit?targetType=document&targetId=${invoice.id}`, { user }),
    );
    expect(audit).toMatchObject([{ action: 'document.file_opened', actorUserId: ca }]);

    for (const [path, payload] of [
      ['/sources/run', {}],
      ['/month-end/run', {}],
      [
        '/rules',
        { key: 'points.liability', value: 'Yes', validFrom: today, reason: 'CA may not write' },
      ],
    ] as const) {
      const refused = await call(app, 'POST', path, { user: ca, payload });
      expect([path, refused.statusCode, reasonOf(refused)]).toEqual([path, 403, 'CA_READ_ONLY']);
    }
    const nobody = staff(['warehouse_manager'], ['warehouse.view']);
    for (const path of [
      '/documents?types=SALES_INVOICE',
      '/issues',
      '/sources',
      '/items',
      '/rules',
    ])
      expect((await call(app, 'GET', path, { user: nobody })).statusCode).toBe(403);
  });

  it('a rule changes from a day on, never inside a locked month, never twice for a day', async () => {
    const admin = superAdmin();
    const from = istDay(
      new Date(now.getTime() + (30 + Math.floor(Math.random() * 3_000)) * DAY_MS),
    );
    const change = (value: string, validFrom = from) =>
      call(app, 'POST', '/rules', {
        user: admin,
        payload: { key: 'loss.gst_reversed', value, validFrom, reason: 'Test of a dated rule' },
      });
    const ok = await change('No');
    expect(ok.statusCode).toBe(201);
    expect(data<{ value: string; history: { validFrom: string }[] }>(ok)).toMatchObject({
      value: 'Yes',
      history: expect.arrayContaining([expect.objectContaining({ validFrom: from })]) as object,
    });
    expect(reasonOf(await change('Yes'))).toBe('RULE_DATE_TAKEN');
    expect((await change('10', '2027-05-01')).statusCode).toBe(422);
    await app.diContainer.resolve('db').accRule.deleteMany({ where: { createdBy: admin } });
  });

  it('Items: tax facts and the vendor rate in force', async () => {
    const o = order();
    const sku = `SKU-${o.variantId.slice(-8).toUpperCase()}`;
    owners.put(FEEDS.items, {
      id: o.variantId,
      sku,
      name: 'Lasota vaccine 1000 doses',
      hsnCode: '30024200',
      gstRateBp: 500,
      uqc: null,
      active: true,
    });
    await sync().runAll();
    owners.answer('/internal/wms/accounting/vendor-skus', () => [
      { vendorId, vendorName: 'Interferon Labs', variantId: o.variantId, sku, qty: 100 },
    ]);
    owners.answer('/internal/settlements/terms/of', () => [
      { vendorId, variantId: o.variantId, term: { basis: 'RATE', ratePaise: 90_000 } },
    ]);
    const [item] = data<{ sku: string; uqc: string | null; rates: object[] }[]>(
      await call(app, 'GET', `/items?q=${sku}&missingUnit=true`, { user }),
    );
    expect(item).toMatchObject({
      sku,
      uqc: null,
      rates: [{ vendorName: 'Interferon Labs', ratePaise: 90_000, inStock: 100 }],
    });
  });
});
