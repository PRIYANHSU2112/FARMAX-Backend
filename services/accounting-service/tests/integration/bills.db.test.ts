import { randomUUID } from 'node:crypto';

import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { StoredFile } from '../../src/adapters/media.js';
import { istDay } from '../../src/shared/clock.js';
import {
  DB_URL,
  booksOf,
  buildTestApp,
  call,
  charteredAccountant,
  data,
  finance,
  issuesOf,
  reasonOf,
  superAdmin,
  upload,
} from './harness.js';
import { FEEDS, Owners, gstin, next } from './owners.js';

interface Row {
  id: string;
  version: number;
  status: string;
}
interface Voucher extends Row {
  voucherNo: string;
  document: {
    docNo: string;
    tdsPaise: number;
    duePaise: number;
    openPaise: number | null;
    lines: object[];
  };
}
interface Payment extends Row {
  paymentNo: string;
  amountPaise: number;
  bills: { documentId: string; amountPaise: number }[];
}
interface Doc {
  id: string;
  docNo: string;
  status: string;
  section: string | null;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
  duePaise: number;
  paidPaise: number;
  openPaise: number;
}
interface Provider {
  owedPaise: number;
  unbilledPaise: number;
  onBillsPaise: number;
  onTheWayPaise: number;
}

const NOW = new Date(Date.now() - 60_000).toISOString();
const today = istDay(new Date(NOW));
const daysAgo = (n: number) => istDay(new Date(Date.now() - n * 86_400_000));

describe.skipIf(DB_URL === undefined)('bills, payments and invoices for other sales', () => {
  let app: FastifyInstance;
  const owners = new Owners();
  const maker = finance();
  const checker = finance();
  const third = finance();
  const accounts = new Map<string, string>();

  const run = () => app.diContainer.resolve('syncService').runAll();
  const booked = (...keys: string[]) => booksOf(app).booked(...keys);
  const db = () => app.diContainer.resolve('db');
  const post = (path: string, payload: object, user = maker) =>
    call(app, 'POST', path, { user, payload });
  const party = async (o: { gstin?: string; name?: string } = {}) =>
    data<{ id: string }>(
      await post('/parties', { type: 'OTHER', name: o.name ?? next('Party '), gstin: o.gstin }),
    ).id;
  const acc = (key: string) => accounts.get(key) ?? 'missing';
  const doc = async (type: string, refId: string) =>
    data<Doc>(await call(app, 'GET', `/documents/${type}/${refId}`, { user: maker }));
  const openBills = async (partyId: string, side?: 'PAY' | 'RECEIVE') =>
    data<Doc[]>(
      await call(
        app,
        'GET',
        `/open-bills?partyId=${partyId}${side === undefined ? '' : `&side=${side}`}`,
        { user: maker },
      ),
    );

  const expense = (partyId: string, o: Record<string, unknown> = {}, user = maker) =>
    post(
      '/expense-bills',
      {
        partyId,
        billNo: next('B/'),
        billDate: today,
        lines: [{ accountId: acc('RENT'), description: 'Rent, Nuzvid', amountPaise: 100_000 }],
        totalPaise: 100_000,
        receipts: [upload(user, 'vendor_document')],
        ...o,
      },
      user,
    );
  const approve = async (res: Awaited<ReturnType<typeof post>>, user = checker) => {
    expect(res.statusCode, res.body).toBe(201);
    const v = data<Voucher>(res);
    const done = await post(`/vouchers/${v.id}/approve`, { expectedVersion: v.version }, user);
    expect(done.statusCode, done.body).toBe(200);
    return data<Voucher>(done);
  };
  /** An approved bill of this amount, as an open item. */
  const bill = async (partyId: string, paise: number) => {
    const v = await approve(
      await expense(partyId, {
        lines: [{ accountId: acc('RENT'), description: 'Rent', amountPaise: paise }],
        totalPaise: paise,
      }),
    );
    return doc('EXPENSE_BILL', v.id);
  };

  const pay = (partyId: string, bills: [Doc, number][], user = maker) =>
    post(
      '/payments',
      { partyId, bills: bills.map(([d, amountPaise]) => ({ documentId: d.id, amountPaise })) },
      user,
    );
  const step = async (p: Row, action: string, user: string, body: object = {}) =>
    post(`/payments/${p.id}/${action}`, { expectedVersion: p.version, ...body }, user);
  const ok = async (res: ReturnType<typeof post>, status = 200) => {
    const r = await res;
    expect(r.statusCode, r.body).toBe(status);
    return data<Payment>(r);
  };
  const utr = () => next('HDFCN5');
  /** Made, approved, and sent through the bank. */
  const settled = async (partyId: string, bills: [Doc, number][]) => {
    const made = await ok(pay(partyId, bills), 201);
    const approved = await ok(step(made, 'approve', checker));
    return ok(step(approved, 'paid', maker, { paidOn: today, utr: utr() }));
  };

  beforeAll(async () => {
    app = await buildTestApp();
    const { config, mediaFiles } = app.diContainer.cradle;
    app.diContainer.register({
      config: asValue({
        ...config,
        SELLER_GSTIN: gstin('37'),
        SELLER_LEGAL_NAME: 'FarmX Agri Private Limited',
      }),
      mediaFiles: asValue(
        Object.assign(mediaFiles, {
          read: (f: StoredFile) =>
            Promise.resolve({ fileName: f.fileName ?? 'file', mime: f.mime, base64: 'JVBERg==' }),
        }),
      ),
    });
    owners.install(app);
    for (const a of data<{ id: string; systemKey: string | null }[]>(
      await call(app, 'GET', '/accounts', { user: maker }),
    ))
      if (a.systemKey !== null) accounts.set(a.systemKey, a.id);
  });
  afterAll(() => app.close());

  // ── expense bills ──

  it('an expense bill: nothing before a second person, then cost, GST, TDS and what we owe', async () => {
    const partyId = await party({ gstin: gstin('37') });
    const made = await expense(partyId, {
      dueOn: today,
      lines: [
        { accountId: acc('RENT'), description: 'Rent', amountPaise: 100_000, gstPaise: 18_000 },
        {
          accountId: acc('FUEL'),
          description: 'Food at the depot',
          amountPaise: 5_000,
          gstPaise: 900,
          noCredit: true,
        },
      ],
      totalPaise: 123_950,
      tdsNature: 'RENT_PROPERTY',
      tdsBps: 1_000,
    });
    expect(made.statusCode, made.body).toBe(201);
    const v = data<Voucher>(made);
    expect(v).toMatchObject({
      status: 'PENDING_APPROVAL',
      document: { tdsPaise: 10_500, openPaise: null },
    });
    expect(await booked(`voucher:${v.id}`)).toEqual({});
    expect(
      (await call(app, 'GET', `/documents/EXPENSE_BILL/${v.id}`, { user: maker })).statusCode,
    ).toBe(404);
    const self = await post(`/vouchers/${v.id}/approve`, { expectedVersion: v.version });
    expect([self.statusCode, reasonOf(self)]).toEqual([403, 'SAME_PERSON']);

    await approve(made);
    expect(await booked(`voucher:${v.id}`)).toEqual({
      RENT: 100_000,
      FUEL: 5_900,
      INPUT_GST_PENDING: 18_000,
      ROUND_OFF: 50,
      TDS_PAYABLE: -10_500,
      EXPENSE_PAYABLE: -113_450,
    });
    expect(await doc('EXPENSE_BILL', v.id)).toMatchObject({
      docNo: v.voucherNo,
      taxablePaise: 105_000,
      cgstPaise: 9_450,
      sgstPaise: 9_450,
      totalPaise: 123_950,
      duePaise: 113_450,
      openPaise: 113_450,
    });
    // The scan opens from the register and from the voucher; the CA may read it.
    const ca = charteredAccountant();
    for (const path of [`/documents/EXPENSE_BILL/${v.id}/file`, `/vouchers/${v.id}/files/0`])
      expect(data(await call(app, 'GET', path, { user: ca }))).toMatchObject({
        fileName: 'scan.pdf',
        mime: 'application/pdf',
      });
  });

  it('refuses a bill that cannot be right, and says where', async () => {
    const partyId = await party();
    const line = { description: 'Rent', amountPaise: 100_000 };
    const cases: [Record<string, unknown>, string][] = [
      [{ totalPaise: 100_200 }, 'totalPaise'],
      [{ billDate: istDay(new Date(Date.now() + 2 * 86_400_000)) }, 'billDate'],
      [{ dueOn: daysAgo(3) }, 'dueOn'],
      [{ lines: [{ ...line, accountId: acc('BANK') }] }, 'lines.0.accountId'],
      [
        { lines: [{ ...line, accountId: acc('RENT'), gstPaise: 18_000 }], totalPaise: 118_000 },
        'partyId',
      ],
      [{ receipts: ['x.y'] }, 'receipts.0'],
      [{ receipts: [upload(checker, 'vendor_document')] }, 'receipts.0'],
      [{ receipts: [upload(maker, 'bank_proof')] }, 'receipts.0'],
      [{ tdsBps: 100 }, 'body.tdsBps'],
    ];
    for (const [change, path] of cases) {
      const res = await expense(partyId, change);
      expect([path, res.statusCode, issuesOf(res)]).toEqual([path, 422, [path]]);
    }
    expect((await expense(partyId, {}, charteredAccountant())).statusCode).toBe(403);
    expect(await db().accVoucher.count({ where: { partyId } })).toBe(0);
  });

  it('the same bill counts once a year, also when five people enter it at the same moment', async () => {
    const partyId = await party();
    const billNo = next('KWH/');
    const results = await Promise.all(
      Array.from({ length: 5 }, () => expense(partyId, { billNo })),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(results.filter((r) => r.statusCode === 409).map(reasonOf)).toEqual(
      Array.from({ length: 4 }, () => 'SAME_BILL'),
    );
    const first = data<Voucher>(results.find((r) => r.statusCode === 201) ?? expect.fail('none'));
    expect(reasonOf(await expense(partyId, { billNo: billNo.toLowerCase() }))).toBe('SAME_BILL');
    // Rejected, it can be entered again; the same number of the year before is another bill.
    expect(
      (
        await post(
          `/vouchers/${first.id}/reject`,
          { expectedVersion: first.version, note: 'Wrong scan' },
          checker,
        )
      ).statusCode,
    ).toBe(200);
    expect((await expense(partyId, { billNo })).statusCode).toBe(201);
    expect((await expense(partyId, { billNo, billDate: daysAgo(366) })).statusCode).toBe(201);
  });

  it('reverse charge: off until the CA says so, then we owe the GST ourselves', async () => {
    const partyId = await party({ name: 'Rao Transport' });
    const input = {
      lines: [
        {
          accountId: acc('REPAIRS'),
          description: 'Carriage',
          amountPaise: 200_000,
          gstPaise: 10_000,
        },
      ],
      totalPaise: 200_000,
      reverseCharge: true,
    };
    expect(reasonOf(await expense(partyId, input))).toBe('REVERSE_CHARGE_OFF');
    const createdBy = randomUUID();
    await db().accRule.create({
      data: {
        key: 'gst.reverse_charge',
        value: true,
        validFrom: new Date(`${today}T00:00:00Z`),
        reason: 'test',
        createdBy,
      },
    });
    try {
      const v = await approve(await expense(partyId, input));
      expect(await booked(`voucher:${v.id}`)).toEqual({
        REPAIRS: 200_000,
        INPUT_CGST: 5_000,
        INPUT_SGST: 5_000,
        RCM_PAYABLE: -10_000,
        EXPENSE_PAYABLE: -200_000,
      });
    } finally {
      await db().accRule.deleteMany({ where: { createdBy } });
    }
  });

  it('a wrong bill is taken back by a second entry, but not while a payment uses it', async () => {
    const partyId = await party();
    const d = await bill(partyId, 80_000);
    const voucherId = (await db().accDocument.findUniqueOrThrow({ where: { id: d.id } })).refId;
    const reverse = () => post(`/vouchers/${voucherId}/reverse`, { reason: 'Entered twice' });
    const p = await ok(pay(partyId, [[d, 80_000]]), 201);
    expect(reasonOf(await reverse())).toBe('ALREADY_PAID');
    expect(await openBills(partyId)).toEqual([]);
    const cancelled = await ok(step(p, 'cancel', maker, { note: 'Wrong bill' }));
    expect(cancelled.status).toBe('CANCELLED');
    expect(await openBills(partyId)).toHaveLength(1);

    // Made again between the request and the approval: the approval waits for the payment.
    const back = data<Voucher>(await reverse());
    const again = await ok(pay(partyId, [[d, 30_000]]), 201);
    const early = await post(
      `/vouchers/${back.id}/approve`,
      { expectedVersion: back.version },
      checker,
    );
    expect([early.statusCode, reasonOf(early)]).toEqual([409, 'ALREADY_PAID']);
    await ok(step(again, 'reject', checker, { note: 'Bill is wrong' }));
    expect(
      (await post(`/vouchers/${back.id}/approve`, { expectedVersion: back.version }, checker))
        .statusCode,
    ).toBe(200);
    expect(await doc('EXPENSE_BILL', voucherId)).toMatchObject({
      status: 'REVERSED',
      openPaise: 0,
    });
    expect(await booked(`voucher:${voucherId}`, `voucher:${back.id}`)).toEqual({});
    expect(await openBills(partyId)).toEqual([]);
  });

  // ── payments ──

  it('one payment for two bills, one of them in part: maker, approver, bank, books', async () => {
    const partyId = await party();
    const [a, b] = [await bill(partyId, 100_000), await bill(partyId, 50_000)];
    const made = await ok(
      pay(partyId, [
        [a, 60_000],
        [b, 50_000],
      ]),
      201,
    );
    expect(made).toMatchObject({ status: 'PENDING_APPROVAL', amountPaise: 110_000 });
    expect((await openBills(partyId)).map((d) => [d.id, d.openPaise])).toEqual([[a.id, 40_000]]);
    const own = await step(made, 'approve', maker);
    expect([own.statusCode, reasonOf(own)]).toEqual([403, 'SAME_PERSON']);
    const early = await step(made, 'paid', third, { paidOn: today, utr: utr() });
    expect([early.statusCode, reasonOf(early)]).toEqual([409, 'BAD_STATUS']);

    const approved = await ok(step(made, 'approve', checker));
    const self = await step(approved, 'paid', checker, { paidOn: today, utr: utr() });
    expect([self.statusCode, reasonOf(self)]).toEqual([403, 'SAME_PERSON']);
    expect(await booked(`pay:${made.id}`)).toEqual({});
    const no = utr();
    const paid = await ok(
      step(approved, 'paid', maker, {
        paidOn: today,
        utr: no.toLowerCase(),
        proofReceipt: upload(maker, 'bank_proof', 'transfer.pdf'),
      }),
    );
    expect(paid).toMatchObject({ status: 'PAID', utr: no, proofs: [{ which: 'payment' }] });
    expect(await booked(`pay:${made.id}`)).toEqual({ EXPENSE_PAYABLE: 110_000, BANK: -110_000 });
    const payouts = async (section: string) =>
      data<{ refId: string }[]>(
        await call(app, 'GET', `/documents?types=PAYOUT&section=${section}&partyId=${partyId}`, {
          user: maker,
        }),
      ).map((d) => d.refId);
    expect(await payouts('BILLS')).toEqual([made.id]);
    expect(await payouts('VENDOR')).toEqual([]);
    expect(await doc('PAYOUT', made.id)).toMatchObject({
      docNo: made.paymentNo,
      totalPaise: 110_000,
    });

    // One transfer pays one payment.
    const other = await ok(pay(partyId, [[a, 40_000]]), 201);
    const twice = await step(await ok(step(other, 'approve', checker)), 'paid', maker, {
      paidOn: today,
      utr: no,
    });
    expect([twice.statusCode, reasonOf(twice)]).toEqual([409, 'UTR_USED']);

    // The proof shows an account number: finance opens it, the CA does not.
    const proof = `/payments/${made.id}/proof/payment`;
    expect(data(await call(app, 'GET', proof, { user: third }))).toMatchObject({
      fileName: 'transfer.pdf',
    });
    expect((await call(app, 'GET', proof, { user: charteredAccountant() })).statusCode).toBe(403);
  });

  it('five people pay the same bill at the same moment: one payment', async () => {
    const partyId = await party();
    const d = await bill(partyId, 70_000);
    const results = await Promise.all(Array.from({ length: 5 }, () => pay(partyId, [[d, 70_000]])));
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes[0]).toBe(201);
    // Too late to read it as open (422), or too late to take it (409).
    for (const code of codes.slice(1)) expect([409, 422]).toContain(code);
    expect(await db().accPayment.count({ where: { partyId } })).toBe(1);
    expect(
      (
        await doc(
          'EXPENSE_BILL',
          (await db().accDocument.findUniqueOrThrow({ where: { id: d.id } })).refId,
        )
      ).paidPaise,
    ).toBe(70_000);
  });

  it('refuses to pay more than is open, or a bill of someone else', async () => {
    const [mine, theirs] = [await party(), await party()];
    const [a, b] = [await bill(mine, 10_000), await bill(theirs, 10_000)];
    const tooMuch = await pay(mine, [[a, 10_001]]);
    expect([tooMuch.statusCode, issuesOf(tooMuch)]).toEqual([422, ['bills.0.amountPaise']]);
    const foreign = await pay(mine, [
      [a, 10_000],
      [b, 10_000],
    ]);
    expect([foreign.statusCode, issuesOf(foreign)]).toEqual([422, ['bills.1.documentId']]);
    expect(await openBills(mine)).toHaveLength(1);
  });

  it('the bank sends a payment back: two people, then it is owed again and paid with a new UTR', async () => {
    const partyId = await party();
    const d = await bill(partyId, 90_000);
    const paid = await settled(partyId, [[d, 90_000]]);
    const report = {
      returnedOn: today,
      reason: 'Account closed',
      proofReceipt: upload(maker, 'bank_proof', 'return.pdf'),
    };
    const early = await step(paid, 'returned', maker, { ...report, returnedOn: daysAgo(2) });
    expect(issuesOf(early)).toEqual(['returnedOn']);
    const reported = await ok(step(paid, 'returned', maker, report));
    expect(await openBills(partyId)).toEqual([]);
    const self = await step(reported, 'returned/confirm', maker);
    expect([self.statusCode, reasonOf(self)]).toEqual([403, 'SAME_PERSON']);

    // Not returned after all, then really returned.
    const dismissed = await ok(
      step(reported, 'returned/reject', checker, { note: 'Another payment' }),
    );
    expect(dismissed).toMatchObject({ status: 'PAID', returnedOn: null, proofs: [] });
    const again = await ok(
      step(dismissed, 'returned', maker, { ...report, proofReceipt: upload(maker, 'bank_proof') }),
    );
    expect((await ok(step(again, 'returned/confirm', third))).status).toBe('RETURNED');
    expect(await booked(`pay:${paid.id}`, `payret:${paid.id}`)).toEqual({});
    expect(await doc('PAYOUT', paid.id)).toMatchObject({ status: 'RETURNED' });
    const [open] = await openBills(partyId);
    expect(open?.openPaise).toBe(90_000);

    const second = await settled(partyId, [[d, 90_000]]);
    expect(await booked(`pay:${paid.id}`, `payret:${paid.id}`, `pay:${second.id}`)).toEqual({
      EXPENSE_PAYABLE: 90_000,
      BANK: -90_000,
    });
  });

  // ── suppliers ──

  const supplierInvoice = (vendorId: string, paise: number, invoiceDate = today) => {
    const id = randomUUID();
    owners.put(FEEDS.supplierInvoices, {
      id,
      docNo: next('SI-'),
      vendorId,
      vendorName: 'Feed Mill',
      vendorGstin: gstin('37'),
      warehouseId: owners.warehouse.id,
      invoiceNo: next('FM/'),
      invoiceDate,
      grnNos: ['GRN-1'],
      postedAt: NOW,
      taxablePaise: paise,
      taxPaise: paise / 20,
      totalPaise: paise + paise / 20,
      lines: [
        {
          variantId: randomUUID(),
          sku: 'MAIZE',
          name: 'Maize',
          qty: 10,
          amountPaise: paise,
          owned: true,
        },
      ],
    });
    return id;
  };
  const debitNote = (vendorId: string, paise: number, dnNo = next('DN-')) => {
    owners.put(FEEDS.debitNotes, {
      id: randomUUID(),
      dnNo,
      vendorId,
      vendorName: 'Feed Mill',
      vendorGstin: gstin('37'),
      warehouseId: owners.warehouse.id,
      reason: 'Short supply',
      decidedAt: NOW,
      lines: [
        {
          kind: 'ITEM',
          variantId: null,
          description: '2 bags',
          qty: 2,
          gstRateBp: 0,
          amountPaise: paise,
          taxPaise: 0,
          owned: true,
        },
      ],
    });
    return dnNo;
  };
  const supplierParty = async (vendorId: string) =>
    (await db().accParty.findFirstOrThrow({ where: { type: 'SUPPLIER', refId: vendorId } })).id;

  it('a supplier: the debit note lowers the payment', async () => {
    const vendorId = randomUUID();
    supplierInvoice(vendorId, 200_000);
    debitNote(vendorId, 30_000);
    await run();
    const partyId = await supplierParty(vendorId);
    const [invoice, note] = [
      (await openBills(partyId, 'PAY'))[0] ?? expect.fail('no bill'),
      (await openBills(partyId, 'RECEIVE'))[0] ?? expect.fail('no note'),
    ];
    expect([invoice.openPaise, note.openPaise]).toEqual([210_000, -30_000]);
    expect(note).toMatchObject({ amountPaise: 30_000 });
    expect((await pay(partyId, [[note, 30_000]])).statusCode).toBe(422);
    const paid = await settled(partyId, [
      [invoice, 210_000],
      [note, 30_000],
    ]);
    expect(paid.amountPaise).toBe(180_000);
    expect(await booked(`pay:${paid.id}`)).toEqual({ SUPPLIER_PAYABLE: 180_000, BANK: -180_000 });
    expect(await booksOf(app).owes('SUPPLIER', vendorId, 'SUPPLIER_PAYABLE')).toBe(0);
    expect(await openBills(partyId)).toEqual([]);
    // Read again by the hourly check, the documents stay settled.
    supplierInvoice(vendorId, 10_000);
    await run();
    expect(await openBills(partyId)).toHaveLength(1);
  });

  it('a debit note taken from the vendor payout cannot be used a second time, in either order', async () => {
    const charge = (vendorId: string, dnNo: string, paise: number) => {
      owners.put(FEEDS.deductions, {
        id: randomUUID(),
        dedNo: next('DED-'),
        vendorId,
        kind: 'DEBIT_NOTE',
        sourceNo: dnNo,
        amountPaise: paise,
        reason: 'Debit note',
        status: 'APPROVED',
        decidedAt: NOW,
      });
    };
    const [noteFirst, chargeFirst] = [randomUUID(), randomUUID()];
    const no = debitNote(noteFirst, 40_000);
    await run();
    const partyId = await supplierParty(noteFirst);
    expect((await openBills(partyId))[0]?.openPaise).toBe(-40_000);
    charge(noteFirst, no, 25_000);
    await run();
    expect((await openBills(partyId))[0]?.openPaise).toBe(-15_000);
    // Reading everything again changes nothing.
    await run();
    expect((await openBills(partyId))[0]?.openPaise).toBe(-15_000);

    const later = next('DN-');
    charge(chargeFirst, later, 40_000);
    await run();
    debitNote(chargeFirst, 40_000, later);
    await run();
    expect(await openBills(await supplierParty(chargeFirst))).toEqual([]);
    expect(await booksOf(app).owes('SUPPLIER', chargeFirst, 'SUPPLIER_PAYABLE')).toBe(0);
  });

  it('a bill with GST unpaid for 150 days is raised, and closes once it is paid', async () => {
    owners.answer('/internal/settlements/accounting/unpaid-since', () => []);
    const checks = app.diContainer.resolve('syncChecks');
    const vendorId = randomUUID();
    const old = supplierInvoice(vendorId, 100_000, daysAgo(155));
    supplierInvoice(vendorId, 100_000, daysAgo(100));
    await run();
    const mine = async () => {
      await checks.unpaid();
      return data<{ refKey: string; detail: string }[]>(
        await call(app, 'GET', '/issues?status=OPEN&kind=PAYABLE&limit=100', { user: maker }),
      ).filter((i) => i.refKey.startsWith('bill:'));
    };
    const partyId = await supplierParty(vendorId);
    const late = (await openBills(partyId))[0] ?? expect.fail('no bill');
    const raised = (await mine()).filter((i) => i.refKey === `bill:${late.id}`);
    expect(raised).toHaveLength(1);
    expect(raised[0]?.detail).toContain('₹1,050 open');
    expect((await db().accDocument.findUniqueOrThrow({ where: { id: late.id } })).refId).toBe(old);
    await settled(partyId, [[late, 105_000]]);
    expect((await mine()).some((i) => i.refKey === `bill:${late.id}`)).toBe(false);
  });

  // ── vets and labs ──

  const consultations = async (providerId: string, fees: number[]) => {
    for (const feePaise of fees)
      owners.put(FEEDS.consultations, {
        id: randomUUID(),
        no: next('CON-'),
        farmerUserId: randomUUID(),
        paymentId: null,
        providerId,
        providerName: 'Dr Lakshmi',
        inHouse: false,
        feePaise,
        refundPaise: 0,
        status: 'COMPLETED',
        done: true,
        closed: true,
        doneAt: NOW,
      });
    await run();
    return (
      await db().accParty.findFirstOrThrow({ where: { type: 'PROVIDER', refId: providerId } })
    ).id;
  };
  const providerRow = async (partyId: string) =>
    data<(Provider & { id: string })[]>(
      await call(app, 'GET', '/providers?limit=100', { user: maker }),
    ).find((p) => p.id === partyId);

  it('a vet: services without a bill, one bill for them, paid', async () => {
    const providerId = randomUUID();
    const partyId = await consultations(providerId, [50_000, 30_000]);
    expect(await providerRow(partyId)).toMatchObject({ owedPaise: 80_000, unbilledPaise: 80_000 });
    const waiting = data<{ amountPaise: number; day: string }[]>(
      await call(app, 'GET', `/providers/${partyId}/services`, { user: maker }),
    );
    expect(waiting.map((s) => [s.amountPaise, s.day])).toEqual([
      [50_000, today],
      [30_000, today],
    ]);

    // Two people at the same moment: the services are on one bill.
    const input = { partyId, upTo: today };
    const two = await Promise.all([post('/provider-bills', input), post('/provider-bills', input)]);
    expect(two.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(two.map(reasonOf).filter(Boolean)).toEqual(['NOTHING_TO_BILL']);
    const made = two.find((r) => r.statusCode === 201) ?? expect.fail('none');
    const v = await approve(made);
    expect(v.document).toMatchObject({ duePaise: 80_000, tdsPaise: 0 });
    // The fees are in the books since the services: the bill itself adds nothing.
    expect(await booked(`voucher:${v.id}`)).toEqual({});
    expect(await providerRow(partyId)).toMatchObject({ unbilledPaise: 0, onBillsPaise: 80_000 });

    const d = await doc('PROVIDER_BILL', v.id);
    const p = await ok(pay(partyId, [[d, 80_000]]), 201);
    expect(await providerRow(partyId)).toMatchObject({ onBillsPaise: 0, onTheWayPaise: 80_000 });
    const approved = await ok(step(p, 'approve', checker));
    await ok(step(approved, 'paid', maker, { paidOn: today, utr: utr() }));
    expect(await booked(`pay:${p.id}`)).toEqual({ PROVIDER_PAYABLE: 80_000, BANK: -80_000 });
    expect(await providerRow(partyId)).toMatchObject({ owedPaise: 0, onTheWayPaise: 0 });
  });

  it('a lab: its own amount and GST; TDS above the yearly limit, on the whole year', async () => {
    const providerId = randomUUID();
    const partyId = await consultations(providerId, [4_000_000]);
    const noGstin = await post('/provider-bills', { partyId, upTo: today, gstPaise: 100 });
    expect(issuesOf(noGstin)).toEqual(['gstPaise']);
    await db().accParty.update({ where: { id: partyId }, data: { gstin: gstin('37') } });
    // ₹40,000 is below the limit of ₹50,000.
    const first = await approve(
      await post('/provider-bills', {
        partyId,
        upTo: today,
        billNo: 'LAB/1',
        billDate: today,
        valuePaise: 4_010_000,
        gstPaise: 721_800,
        receipts: [upload(maker, 'vendor_document')],
      }),
    );
    expect(first.document).toMatchObject({ tdsPaise: 0, duePaise: 4_731_800 });
    expect(await booked(`voucher:${first.id}`)).toEqual({
      SERVICE_COST: 10_000,
      INPUT_GST_PENDING: 721_800,
      PROVIDER_PAYABLE: -731_800,
    });
    // Now ₹55,100: 10 % of all of it, taken from this bill.
    await consultations(providerId, [1_500_000]);
    const second = await approve(await post('/provider-bills', { partyId, upTo: today }));
    expect(second.document).toMatchObject({ tdsPaise: 551_000, duePaise: 949_000 });
    expect(await booked(`voucher:${second.id}`)).toEqual({
      PROVIDER_PAYABLE: 551_000,
      TDS_PAYABLE: -551_000,
    });
    // After that, 10 % of each bill.
    await consultations(providerId, [100_000]);
    const next3 = await approve(await post('/provider-bills', { partyId, upTo: today }));
    expect(next3.document).toMatchObject({ tdsPaise: 10_000, duePaise: 90_000 });
    expect(await providerRow(partyId)).toMatchObject({
      owedPaise: 4_731_800 + 949_000 + 90_000,
      unbilledPaise: 0,
    });
  });

  it('TDS that a small bill cannot carry waits for the next one', async () => {
    const providerId = randomUUID();
    const partyId = await consultations(providerId, [4_990_000]);
    await approve(await post('/provider-bills', { partyId, upTo: today }));
    // 10 % of ₹50,200 is ₹5,020; this bill is only ₹300.
    await consultations(providerId, [30_000]);
    const small = await approve(await post('/provider-bills', { partyId, upTo: today }));
    expect(small.document).toMatchObject({ tdsPaise: 30_000, duePaise: 0 });
    await consultations(providerId, [1_000_000]);
    const rest = await approve(await post('/provider-bills', { partyId, upTo: today }));
    expect(rest.document.tdsPaise).toBe(602_000 - 30_000);
  });

  // ── invoices for other sales ──

  const sale = (partyId: string, lines: object[], o: object = {}, user = maker) =>
    post(
      '/sales-invoices',
      { partyId, buyerAddress: 'Plot 4, Autonagar, Vijayawada', lines, ...o },
      user,
    );
  const cartons = {
    description: 'Used cartons',
    hsnSac: '4707',
    amountPaise: 1_000_000,
    gstRateBp: 500,
  };

  it('an invoice for another sale: a GST number without gaps, only once it is approved', async () => {
    const partyId = await party({ gstin: gstin('37'), name: 'Krishna Papers' });
    const made = await sale(partyId, [
      cartons,
      { ...cartons, amountPaise: 50_001, gstRateBp: 1_800 },
    ]);
    const draft = data<Voucher>(made);
    expect(draft.document.docNo).toMatch(/^SD-/);
    const v = await approve(made);
    expect(v.document.docNo).toMatch(/^OS-\d{4}-\d{5}$/);
    const named = await call(app, 'GET', `/vouchers?kind=INVOICE&q=${v.document.docNo}`, {
      user: maker,
    });
    expect(data<Voucher[]>(named).map((x) => x.id)).toEqual([v.id]);
    expect(await booked(`voucher:${v.id}`)).toEqual({
      OTHER_RECEIVABLES: 1_109_001,
      OTHER_INCOME: -1_050_001,
      OUTPUT_CGST: -29_500,
      OUTPUT_SGST: -29_500,
    });
    expect(await doc('OTHER_INVOICE', v.id)).toMatchObject({
      docNo: v.document.docNo,
      section: 'B2B',
      totalPaise: 1_109_001,
      openPaise: -1_109_001,
    });

    // A rejected draft leaves no hole; five approvals at once give five numbers in a row.
    const drafts = [];
    for (let i = 0; i < 6; i += 1) drafts.push(data<Voucher>(await sale(partyId, [cartons])));
    const [bad, ...good] = drafts;
    await post(
      `/vouchers/${bad?.id ?? ''}/reject`,
      { expectedVersion: bad?.version, note: 'Wrong buyer' },
      checker,
    );
    const numbers = (
      await Promise.all(
        good.map((d) => post(`/vouchers/${d.id}/approve`, { expectedVersion: d.version }, checker)),
      )
    ).map((r) => Number(data<Voucher>(r).document.docNo.slice(-5)));
    const from = Number(v.document.docNo.slice(-5));
    expect(numbers.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5].map((n) => from + n));
    expect(reasonOf(await post(`/vouchers/${v.id}/reverse`, { reason: 'Wrong buyer' }))).toBe(
      'NOT_REVERSIBLE',
    );
  });

  it('IGST to another state, the GSTR-1 table of each kind of buyer, and the PDF', async () => {
    const other = await party({ gstin: gstin('36') });
    const igst = await approve(await sale(other, [cartons]));
    expect(await doc('OTHER_INVOICE', igst.id)).toMatchObject({
      section: 'B2B',
      igstPaise: 50_000,
      cgstPaise: 0,
    });
    const person = await party();
    const small = await approve(await sale(person, [cartons], { placeOfSupply: '36' }));
    expect((await doc('OTHER_INVOICE', small.id)).section).toBe('B2CS');
    const big = await approve(
      await sale(person, [{ ...cartons, amountPaise: 20_000_000 }], { placeOfSupply: '36' }),
    );
    expect((await doc('OTHER_INVOICE', big.id)).section).toBe('B2CL');
    const free = await approve(await sale(person, [{ ...cartons, gstRateBp: 0 }]));
    expect((await doc('OTHER_INVOICE', free.id)).section).toBe('EXEMPT');

    const file = data<{ fileName: string; base64: string }>(
      await call(app, 'GET', `/documents/OTHER_INVOICE/${igst.id}/file`, {
        user: charteredAccountant(),
      }),
    );
    expect(file.fileName).toBe(`${igst.document.docNo}.pdf`);
    expect(Buffer.from(file.base64, 'base64').subarray(0, 5).toString()).toBe('%PDF-');

    const wrong = await sale(person, [{ ...cartons, accountId: acc('RENT') }]);
    expect(issuesOf(wrong)).toEqual(['lines.0.accountId']);
    expect((await sale(person, [cartons], {}, charteredAccountant())).statusCode).toBe(403);
  });

  it('money comes in, part of the sale is credited, the rest is owed back', async () => {
    const partyId = await party({ gstin: gstin('37') });
    const v = await approve(await sale(partyId, [{ ...cartons, amountPaise: 1_000_010 }]));
    const credit = (body: object) =>
      post(`/sales-invoices/${v.id}/credit-note`, { reason: 'Wet cartons', ...body });
    const invoice = async () => doc('OTHER_INVOICE', v.id);
    const total = 1_050_010;
    expect((await invoice()).openPaise).toBe(-total);

    // ₹2,000 less: the buyer has to pay less.
    const over = await credit({ lines: [{ line: 1, amountPaise: 1_000_011 }] });
    expect(issuesOf(over)).toEqual(['lines.0.amountPaise']);
    const part = await approve(await credit({ lines: [{ line: 1, amountPaise: 200_000 }] }));
    expect(part.document.docNo).toMatch(/^OC-\d{4}-\d{5}$/);
    expect(await doc('CREDIT_NOTE', part.id)).toMatchObject({
      section: 'CDNR',
      totalPaise: 210_000,
      openPaise: 0,
    });
    expect((await invoice()).openPaise).toBe(-(total - 210_000));

    const receive = (paise: number, no: string) =>
      invoice().then((d) =>
        post('/receipts', {
          partyId,
          receivedOn: today,
          utr: no,
          bills: [{ documentId: d.id, amountPaise: paise }],
        }),
      );
    const no = utr();
    const got = await approve(await receive(total - 210_000, no));
    expect(await booked(`voucher:${got.id}`)).toEqual({
      BANK: total - 210_000,
      OTHER_RECEIVABLES: -(total - 210_000),
    });
    expect((await invoice()).openPaise).toBe(0);
    expect(
      reasonOf(
        await post('/receipts', {
          partyId,
          receivedOn: today,
          utr: no.toLowerCase(),
          bills: [{ documentId: (await invoice()).id, amountPaise: 1 }],
        }),
      ),
    ).toBe('UTR_USED');

    const left = async () =>
      data<{ line: number; leftPaise: number }[]>(
        await call(app, 'GET', `/sales-invoices/${v.id}/lines`, { user: maker }),
      ).map((l) => [l.line, l.leftPaise]);
    expect(await left()).toEqual([[1, 800_010]]);

    // Everything else comes back after it was paid: we owe the buyer. The parts add up to the invoice.
    const twins = await Promise.all([credit({}), credit({})]);
    expect(twins.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(twins.map(reasonOf).filter(Boolean)).toEqual(['NOTHING_LEFT']);
    expect(await left()).toEqual([]);
    const rest = await approve(twins.find((r) => r.statusCode === 201) ?? expect.fail('none'));
    const note = await doc('CREDIT_NOTE', rest.id);
    expect([note.totalPaise, note.openPaise]).toEqual([total - 210_000, total - 210_000]);
    expect(await booked(`voucher:${v.id}`, `voucher:${part.id}`, `voucher:${rest.id}`)).toEqual({});
    const back = await settled(partyId, [[note, total - 210_000]]);
    expect(await booked(`pay:${back.id}`)).toEqual({
      OTHER_RECEIVABLES: total - 210_000,
      BANK: -(total - 210_000),
    });

    // Money that was entered wrongly is taken back: the invoice is as open as before.
    const other = await approve(await sale(partyId, [cartons]));
    const open = await doc('OTHER_INVOICE', other.id);
    const wrong = await approve(
      await post('/receipts', {
        partyId,
        receivedOn: today,
        utr: utr(),
        bills: [{ documentId: open.id, amountPaise: 50_000 }],
      }),
    );
    expect((await doc('OTHER_INVOICE', other.id)).openPaise).toBe(-1_000_000);
    await approve(await post(`/vouchers/${wrong.id}/reverse`, { reason: 'Other buyer' }));
    expect((await doc('OTHER_INVOICE', other.id)).openPaise).toBe(-1_050_000);
  });

  // ── ad wallets ──

  it('the ad wallets next to the books', async () => {
    const [vendorId, advertiserId] = [randomUUID(), randomUUID()];
    const vendor = data<{ id: string }>(
      await post('/parties', { type: 'VENDOR', name: 'Godavari Feeds', refId: vendorId }),
    ).id;
    const paidIn = await post('/vouchers', {
      kind: 'MANUAL',
      narration: 'Ad wallet top-up',
      lines: [
        { accountId: acc('GATEWAY_CLEARING'), debitPaise: 700_000 },
        { accountId: acc('AD_WALLET'), creditPaise: 700_000, partyId: vendor },
      ],
    });
    await approve(paidIn);
    owners.put(FEEDS.adWallets, {
      id: advertiserId,
      advertiserId,
      vendorId,
      name: 'Godavari Feeds',
      gstin: null,
      cashPaise: 690_000,
      taxPaidPaise: 90_000,
      bonusPaise: 20_000,
      refundsPaise: 60_000,
      payoutsPaise: 40_000,
    });
    const rows = data<Record<string, unknown>[]>(
      await call(app, 'GET', '/ad-wallets', { user: charteredAccountant() }),
    );
    expect(rows).toEqual([
      {
        id: advertiserId,
        vendorId,
        name: 'Godavari Feeds',
        gstin: null,
        walletPaise: 700_000,
        onTheWayPaise: 100_000,
        ledgerPaise: 700_000,
        differencePaise: 0,
        bonusPaise: 20_000,
      },
    ]);
  });

  it('the CA reads the names of our warehouses and staff here, never of customers', async () => {
    const { id, code, name, stateCode } = owners.warehouse;
    const [asha, farmer] = [randomUUID(), randomUUID()];
    // What the owner of the names refuses reaches the user as it is, not as a fault of ours.
    const unknown = await call(app, 'GET', `/staff?ids=${asha}`, { user: charteredAccountant() });
    expect(unknown.statusCode).toBe(404);
    owners.answer('/internal/users/contacts', () => ({
      contacts: [
        { id: asha, userType: 'INTERNAL', fullName: 'Asha Rao', phone: '+919900000001' },
        { id: farmer, userType: 'CUSTOMER', fullName: 'Ravi Kumar', phone: '+919900000002' },
      ],
    }));
    const people = await call(app, 'GET', `/staff?ids=${asha},${farmer}`, {
      user: charteredAccountant(),
    });
    expect(data(people)).toEqual([{ id: asha, fullName: 'Asha Rao' }]);
    expect(data(await call(app, 'GET', '/warehouses', { user: charteredAccountant() }))).toEqual([
      { id, code, name, gstin: owners.warehouse.gstin, stateCode },
    ]);
  });

  // ── the books again ──

  it('Rebuild posts bills, invoices and payments again, with the same balances', async () => {
    /** What people entered here; the records of other services follow by the feeds. */
    const books = () => db().$queryRaw`
      SELECT l."accountId", SUM(l."debitPaise" - l."creditPaise")::text AS "net", COUNT(*)::int AS "lines"
      FROM "acc_journal_lines" l JOIN "acc_journals" j ON j."id" = l."journalId"
      WHERE split_part(j."sourceKey", ':', 1) IN ('voucher', 'pay', 'payret')
      GROUP BY l."accountId" ORDER BY l."accountId"`;
    const open = () =>
      db().accDocument.findMany({
        select: { id: true, duePaise: true, paidPaise: true, status: true },
        where: { NOT: { duePaise: 0n } },
        orderBy: { id: 'asc' },
      });
    const [before, bills] = [await books(), await open()];
    const res = await call(app, 'POST', '/rebuild', {
      user: superAdmin(),
      payload: { reason: 'Test run' },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await books()).toEqual(before);
    expect(await open()).toEqual(bills);
  });
});
