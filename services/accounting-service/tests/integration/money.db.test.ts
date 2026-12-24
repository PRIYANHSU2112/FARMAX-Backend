import { randomUUID } from 'node:crypto';

import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Advertiser } from '../../src/features/sync/sync.types.js';
import { firstOfNext, istDay, lastDayOf } from '../../src/shared/clock.js';
import { DB_URL, booksOf, buildTestApp, call, data, finance } from './harness.js';
import { FEEDS, Owners, gstin, next, paymentRow, refundRow } from './owners.js';

interface Doc {
  docNo: string;
  section: string | null;
  totalPaise: number;
  status: string;
  partyName: string | null;
  meta: Record<string, unknown>;
  journals: { journalNo: string }[];
}
interface Issue {
  refKey: string;
  subject: string;
  detail: string;
}

const NOW = new Date(Date.now() - 60_000).toISOString();
const today = istDay(new Date(NOW));

describe.skipIf(DB_URL === undefined)('ads, services, wallet, drivers and own stock', () => {
  let app: FastifyInstance;
  const owners = new Owners();
  const user = finance();
  const createdBy = randomUUID();
  const vendorId = randomUUID();

  const run = () => app.diContainer.resolve('syncService').runAll();
  const booked = (...keys: string[]) => booksOf(app).booked(...keys);
  const owes = (type: string, refId: string, account: string) =>
    booksOf(app).owes(type, refId, account);
  const doc = async (type: string, id: string) =>
    data<Doc>(await call(app, 'GET', `/documents/${type}/${id}`, { user }));
  const issues = async (kind: string) =>
    data<Issue[]>(await call(app, 'GET', `/issues?status=OPEN&kind=${kind}&limit=100`, { user }));
  /** A choice of the CA, from today on, for the length of one test. */
  const withRule = async (key: string, value: boolean | number, test: () => Promise<void>) => {
    const { accRule } = app.diContainer.resolve('db');
    await accRule.create({
      data: { key, value, validFrom: new Date(`${today}T00:00:00Z`), reason: 'test', createdBy },
    });
    try {
      await test();
    } finally {
      await accRule.deleteMany({ where: { createdBy } });
    }
  };

  beforeAll(async () => {
    app = await buildTestApp();
    const config = app.diContainer.resolve('config');
    app.diContainer.register({ config: asValue({ ...config, SELLER_GSTIN: gstin('37') }) });
    owners.install(app);
    owners.put(FEEDS.vendors, { id: vendorId, code: 'V-9', name: 'Godavari Feeds', gstin: null });
    await run();
  });
  afterAll(() => app.close());

  // ── ads ──

  const advertiser: Advertiser = {
    advertiserId: randomUUID(),
    vendorId,
    name: 'Godavari Feeds',
    gstin: null,
  };
  const adDoc = (o: {
    kind: string;
    taxable: number;
    advanceTax?: number;
    invoiceId?: string;
    afterEnd?: boolean;
    who?: Advertiser;
  }) => {
    const gst = (o.taxable * 18) / 100;
    return {
      id: randomUUID(),
      number: next('ADV/2627/'),
      kind: o.kind,
      placeOfSupply: '37',
      sac: '998365',
      lines: [{ label: 'Home banner', quantity: 1, amountPaise: o.taxable }],
      taxablePaise: o.taxable,
      cgstPaise: gst / 2,
      sgstPaise: gst / 2,
      igstPaise: 0,
      totalPaise: o.taxable + gst,
      advanceTaxPaise: o.advanceTax ?? 0,
      reason: null,
      bookingId: null,
      bookingNo: null,
      invoiceId: o.invoiceId ?? null,
      originalNo: null,
      afterEnd: o.afterEnd ?? false,
      ...(o.who ?? advertiser),
    };
  };
  const adPayment = (kind: 'TOPUP' | 'BOOKING', paise: number, who = advertiser) => {
    const pay = paymentRow({ userId: randomUUID(), paise, at: NOW, purpose: 'ADS' });
    return {
      pay,
      ad: {
        id: randomUUID(),
        gatewayPaymentId: pay.id,
        kind,
        amountPaise: paise,
        bookingNo: null,
        ...who,
      },
    };
  };

  it('the ad wallet example: ₹10,000 + GST in, ₹4,000 used, the rest paid back', async () => {
    const before = await owes('VENDOR', vendorId, 'AD_WALLET');
    const { pay, ad } = adPayment('TOPUP', 1_180_000);
    owners.put(FEEDS.payments, pay);
    owners.put(FEEDS.adPayments, ad);
    const receipt = adDoc({ kind: 'RECEIPT_VOUCHER', taxable: 1_000_000 });
    owners.put(FEEDS.adDocuments, receipt);
    await run();
    expect(await booked(`cap:${pay.id}`, `addoc:${receipt.id}`)).toEqual({
      GATEWAY_CLEARING: 1_180_000,
      AD_WALLET: -1_000_000,
      OUTPUT_CGST: -90_000,
      OUTPUT_SGST: -90_000,
    });
    // payment-service wrote the receipt, ads-service said whose money it is.
    expect((await doc('RECEIPT', pay.id)).partyName).toBe('Godavari Feeds');

    // ₹4,000 + 18 % from the wallet: its GST was paid with the top-up.
    const invoice = adDoc({ kind: 'INVOICE', taxable: 400_000, advanceTax: 72_000 });
    owners.put(FEEDS.adDocuments, invoice);
    const booking = {
      id: randomUUID(),
      bookingNo: next('ADB-'),
      endedAt: null as string | null,
      days: [{ day: today, paise: 150_000 }],
      restPaise: 0,
      ...advertiser,
    };
    owners.put(FEEDS.adBookings, booking);
    await run();
    expect(await booked(`addoc:${invoice.id}`)).toEqual({
      AD_WALLET: 400_000,
      AD_ADVANCES: -400_000,
    });
    owners.put(FEEDS.adBookings, { ...booking, endedAt: NOW, restPaise: 250_000 });
    await run();
    expect(await booked(`ad:${booking.id}:${today}`, `adend:${booking.id}`)).toEqual({
      AD_ADVANCES: 400_000,
      AD_INCOME: -400_000,
    });

    const refund = adDoc({ kind: 'REFUND_VOUCHER', taxable: 600_000 });
    const payout = {
      id: randomUUID(),
      adjustmentNo: next('ADJ-'),
      amountPaise: 708_000,
      taxPaise: 108_000,
      utr: 'UTR123',
      ...advertiser,
    };
    owners.put(FEEDS.adDocuments, refund);
    owners.put(FEEDS.adPayouts, payout);
    await run();
    expect(await booked(`adpay:${payout.id}`, `addoc:${refund.id}`)).toEqual({
      AD_WALLET: 600_000,
      OUTPUT_CGST: 54_000,
      OUTPUT_SGST: 54_000,
      BANK: -708_000,
    });
    // Wallet at zero; ₹4,000 is income and its GST is owed once.
    expect(await owes('VENDOR', vendorId, 'AD_WALLET')).toBe(before);
    expect((await doc('AD_INVOICE', invoice.id)).section).toBe('B2CS');
  });

  it('a credit note after the booking takes income back; an advertiser need not be a vendor', async () => {
    const who: Advertiser = {
      advertiserId: randomUUID(),
      vendorId: null,
      name: 'Egg Fair',
      gstin: gstin('37'),
    };
    const { pay, ad } = adPayment('BOOKING', 118_000, who);
    const invoice = adDoc({ kind: 'INVOICE', taxable: 100_000, who });
    const note = adDoc({
      kind: 'CREDIT_NOTE',
      taxable: 20_000,
      invoiceId: invoice.id,
      afterEnd: true,
      who,
    });
    owners.put(FEEDS.adPayments, ad);
    owners.put(FEEDS.adDocuments, invoice);
    owners.put(FEEDS.adDocuments, note);
    await run();
    // ads-service knew the payment first: it waits until payment-service has reported it.
    expect((await issues('POSTING')).map((i) => i.refKey)).toContain(`ad_payments:${ad.id}`);
    owners.put(FEEDS.payments, pay);
    await run();
    await app.diContainer.resolve('syncService').retryOpen();
    expect((await issues('POSTING')).map((i) => i.refKey)).not.toContain(`ad_payments:${ad.id}`);
    expect(await booked(`cap:${pay.id}`, `addoc:${invoice.id}`, `addoc:${note.id}`)).toEqual({
      GATEWAY_CLEARING: 118_000,
      AD_WALLET: -23_600,
      AD_ADVANCES: -100_000,
      AD_INCOME: 20_000,
      OUTPUT_CGST: -7_200,
      OUTPUT_SGST: -7_200,
    });
    expect(await owes('OTHER', who.advertiserId, 'AD_WALLET')).toBe(-23_600);
    expect((await doc('CREDIT_NOTE', note.id)).section).toBe('CDNR');

    const money = refundRow(pay, 23_600, NOW);
    owners.put(FEEDS.refunds, money);
    owners.put(FEEDS.adRefunds, {
      id: randomUUID(),
      gatewayRefundId: money.id,
      amountPaise: 23_600,
      reason: null,
      bookingNo: null,
      ...who,
    });
    await run();
    expect(await owes('OTHER', who.advertiserId, 'AD_WALLET')).toBe(0);
  });

  // ── vets and labs ──

  const service = (o: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    no: next('CON-'),
    farmerUserId: randomUUID(),
    paymentId: null as string | null,
    providerId: randomUUID(),
    providerName: 'Dr Lakshmi',
    inHouse: false,
    feePaise: 50_000,
    refundPaise: 0,
    status: 'COMPLETED',
    done: true,
    closed: true,
    doneAt: NOW,
    ...o,
  });

  it('a consultation: an advance when paid, income and the vet’s fee when done', async () => {
    const farmer = randomUUID();
    const pay = paymentRow({
      userId: farmer,
      paise: 50_000,
      at: NOW,
      purpose: 'VET_SERVICE',
      referenceType: 'CONSULTATION',
    });
    const c = service({ paymentId: pay.id, done: false, closed: false, status: 'BOOKED' });
    owners.put(FEEDS.payments, pay);
    owners.put(FEEDS.consultations, c);
    await run();
    expect(await booked(`cap:${pay.id}`, `svc:${c.id}`, `svcc:${c.id}`)).toEqual({
      GATEWAY_CLEARING: 50_000,
      CUSTOMER_ADVANCES: -50_000,
    });
    const done = { ...c, done: true, closed: true, status: 'COMPLETED' };
    owners.put(FEEDS.consultations, done);
    await run();
    expect(await booked(`cap:${pay.id}`, `svc:${c.id}`, `svcc:${c.id}`)).toEqual({
      GATEWAY_CLEARING: 50_000,
      SERVICE_INCOME: -50_000,
      SERVICE_COST: 50_000,
      PROVIDER_PAYABLE: -50_000,
    });
    const invoice = await doc('SERVICE_INVOICE', c.id);
    expect(invoice).toMatchObject({ section: 'EXEMPT', totalPaise: 50_000 });
    expect(invoice.docNo).toMatch(/^SV-\d{4}-\d{5}$/);
    expect(invoice.docNo.length).toBeLessThanOrEqual(16);

    // A complaint later: ₹100 back. The invoice stays, a credit note lowers it.
    owners.put(FEEDS.consultations, { ...done, refundPaise: 10_000 });
    owners.put(FEEDS.refunds, refundRow(pay, 10_000, NOW));
    await run();
    expect(await booked(`svc:${c.id}`, `svcr:${c.id}`)).toEqual({
      CUSTOMER_ADVANCES: 40_000,
      SERVICE_INCOME: -40_000,
    });
    expect(await owes('CUSTOMER', farmer, 'CUSTOMER_ADVANCES')).toBe(0);
    expect((await doc('SERVICE_INVOICE', c.id)).docNo).toBe(invoice.docNo);
    expect((await doc('CREDIT_NOTE', c.id)).totalPaise).toBe(10_000);
  });

  it('GST on a service is owed on receipt, comes back with a refund, and is not owed twice', () =>
    withRule('gst.lab_bps', 1_800, async () => {
      const farmer = randomUUID();
      const pay = paymentRow({
        userId: farmer,
        paise: 118_000,
        at: NOW,
        purpose: 'VET_SERVICE',
        referenceType: 'LAB_BOOKING',
      });
      owners.put(FEEDS.payments, pay);
      await run();
      expect(await booked(`cap:${pay.id}`)).toEqual({
        GATEWAY_CLEARING: 118_000,
        CUSTOMER_ADVANCES: -100_000,
        OUTPUT_CGST: -9_000,
        OUTPUT_SGST: -9_000,
      });
      // Cancelled late: half goes back, half is kept.
      const refund = refundRow(pay, 59_000, NOW);
      owners.put(FEEDS.refunds, refund);
      const b = service({
        paymentId: pay.id,
        done: false,
        status: 'CANCELLED',
        refundPaise: 59_000,
        feePaise: 118_000,
      });
      owners.put(FEEDS.labBookings, b);
      await run();
      expect(await booked(`ref:${refund.id}`)).toEqual({
        CUSTOMER_ADVANCES: 50_000,
        OUTPUT_CGST: 4_500,
        OUTPUT_SGST: 4_500,
        GATEWAY_CLEARING: -59_000,
      });
      expect(await booked(`svc:${b.id}`, `svcc:${b.id}`)).toEqual({
        CUSTOMER_ADVANCES: 50_000,
        SERVICE_INCOME: -50_000,
      });
      expect(await owes('CUSTOMER', farmer, 'CUSTOMER_ADVANCES')).toBe(0);
      expect(await doc('SERVICE_INVOICE', b.id)).toMatchObject({
        section: 'B2CS',
        totalPaise: 59_000,
        cgstPaise: 4_500,
        lines: [{ gstRateBp: 1_800, taxablePaise: 50_000 }],
      });
    }));

  it('free with the membership: only the vet’s fee; a FarmX vet: only the income', async () => {
    const free = service();
    owners.put(FEEDS.consultations, free);
    const pay = paymentRow({
      userId: randomUUID(),
      paise: 50_000,
      at: NOW,
      purpose: 'VET_SERVICE',
      referenceType: 'CONSULTATION',
    });
    owners.put(FEEDS.payments, pay);
    const own = service({ paymentId: pay.id, inHouse: true });
    owners.put(FEEDS.consultations, own);
    // Its payment ran out: nothing was ever paid.
    const unpaid = service({ paymentId: randomUUID(), done: false, status: 'EXPIRED' });
    owners.put(FEEDS.consultations, unpaid);
    await run();
    expect(await booked(`svcc:${free.id}`, `svc:${free.id}`)).toEqual({
      SERVICE_COST: 50_000,
      PROVIDER_PAYABLE: -50_000,
    });
    expect(await booked(`svcc:${own.id}`, `svc:${own.id}`)).toEqual({
      CUSTOMER_ADVANCES: 50_000,
      SERVICE_INCOME: -50_000,
    });
    expect(await booked(`svcc:${unpaid.id}`, `svc:${unpaid.id}`)).toEqual({});
    expect((await issues('POSTING')).filter((i) => i.refKey.includes(unpaid.id))).toEqual([]);
  });

  // ── wallet and points ──

  it('wallet: top-ups, converted points and corrections', async () => {
    const userId = randomUUID();
    const pay = paymentRow({ userId, paise: 200_000, at: NOW, purpose: 'WALLET_TOPUP' });
    owners.put(FEEDS.payments, pay);
    const entry = (kind: string, amountPaise: number) => {
      const row = {
        id: randomUUID(),
        journalNo: next('WJ-'),
        kind,
        userId,
        amountPaise,
        title: 'x',
      };
      owners.put(FEEDS.wallet, row);
      return `wal:${row.id}`;
    };
    const points = entry('POINTS_CONVERSION', 5_000);
    const plus = entry('ADJUSTMENT_CREDIT', 3_000);
    const minus = entry('ADJUSTMENT_DEBIT', 1_000);
    const odd = entry('REVERSAL', 700);
    await run();
    expect(await booked(`cap:${pay.id}`)).toEqual({
      GATEWAY_CLEARING: 200_000,
      CUSTOMER_WALLETS: -200_000,
    });
    expect(await booked(points, plus, minus)).toEqual({
      REWARDS_EXPENSE: 5_000,
      OTHER_EXPENSES: 2_000,
      CUSTOMER_WALLETS: -7_000,
    });
    expect((await issues('POSTING')).map((i) => i.refKey)).toContain(
      odd.replace('wal:', 'wallet_entries:'),
    );
  });

  it('points become a liability at month end when the CA wants it, and go back to zero after', async () => {
    const db = app.diContainer.resolve('db');
    const last = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, 0))
      .toISOString()
      .slice(0, 10);
    const month = last.slice(0, 7);
    if ((await db.accJournal.count({ where: { sourceKey: `points:${month}` } })) > 0) return;
    owners.answer('/internal/wallet/accounting/totals', (path) => {
      expect(path).toContain(`at=${last}T18:30:00.000Z`);
      return { walletsPaise: 0, pointsPaise: 12_300 };
    });
    const sync = app.diContainer.resolve('syncService');
    // Off: nobody is asked.
    expect(await sync.points(1)).toBe(0);
    await db.accRule.create({
      data: {
        key: 'points.liability',
        value: true,
        validFrom: new Date(`${month}-01T00:00:00Z`),
        reason: 'test',
        createdBy,
      },
    });
    try {
      expect(await sync.points(1)).toBe(1);
      expect(await booked(`points:${month}`)).toEqual({
        REWARDS_EXPENSE: 12_300,
        POINTS_LIABILITY: -12_300,
      });
      expect(await sync.points(1)).toBe(0);
    } finally {
      await db.accRule.deleteMany({ where: { createdBy } });
    }
  });

  // ── drivers ──

  const statement = (o: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    statementNo: next('ST-'),
    date: today,
    status: 'APPROVED',
    driverId: randomUUID(),
    driverName: 'Suresh',
    warehouseId: owners.warehouse.id,
    lines: [{ label: 'Trip pay', qty: 1, amountPaise: 100_000 }],
    adjustmentsPaise: 0,
    earnedPaise: 100_000,
    tdsPaise: 1_000,
    tdsSection: '194C',
    payablePaise: 99_000,
    payments: [] as object[],
    ...o,
  });

  it('a driver: owed when approved, paid, returned by the bank, paid again', async () => {
    const s = statement();
    owners.put(FEEDS.drivers, s);
    await run();
    expect(await booked(`drv:${s.id}`)).toEqual({
      DELIVERY_COST: 100_000,
      TDS_PAYABLE: -1_000,
      DRIVER_PAYABLE: -99_000,
    });
    const pay = (attempt: number, method: string, returnedOn: string | null) => ({
      attempt,
      amountPaise: 99_000,
      utr: `UTR${String(attempt)}`,
      method,
      paidAt: NOW,
      returnedOn,
      returnReference: null,
    });
    owners.put(FEEDS.drivers, { ...s, status: 'PAID', payments: [pay(1, 'MANUAL', today)] });
    await run();
    expect(await owes('DRIVER', s.driverId, 'DRIVER_PAYABLE')).toBe(-99_000);
    owners.put(FEEDS.drivers, {
      ...s,
      status: 'PAID',
      payments: [pay(1, 'MANUAL', today), pay(2, 'RAZORPAYX', null)],
    });
    await run();
    expect(await owes('DRIVER', s.driverId, 'DRIVER_PAYABLE')).toBe(0);
    expect(await booked(`drvp:${s.id}:2`)).toEqual({
      DRIVER_PAYABLE: 99_000,
      RAZORPAYX: -99_000,
    });
    const shown = await doc('STATEMENT', s.id);
    expect(shown.journals).toHaveLength(4);

    // Marked as paid, but nobody knows the payment: Finance must see it.
    const odd = statement({ status: 'PAID' });
    owners.put(FEEDS.drivers, odd);
    await run();
    expect((await issues('POSTING')).map((i) => i.refKey)).toContain(`driver_statements:${odd.id}`);
    expect(await booked(`drv:${odd.id}`)).toEqual({});
  });

  // ── own stock ──

  const line = (o: Record<string, unknown> = {}) => ({
    variantId: randomUUID(),
    sku: 'FEED-1',
    name: 'Starter feed',
    qty: 10,
    amountPaise: 100_000,
    owned: true,
    ...o,
  });

  it('goods FarmX buys: a purchase and what we owe; vendor goods on the same invoice are left out', async () => {
    const supplier = { vendorId: randomUUID(), vendorName: 'Feed Mill', vendorGstin: gstin('29') };
    const invoice = {
      id: randomUUID(),
      docNo: next('SI-'),
      ...supplier,
      warehouseId: owners.warehouse.id,
      invoiceNo: 'FM/77',
      invoiceDate: today,
      grnNos: ['GRN-1'],
      postedAt: NOW,
      taxablePaise: 400_000,
      taxPaise: 20_000,
      totalPaise: 420_000,
      lines: [line(), line({ amountPaise: 300_000, owned: false })],
    };
    owners.put(FEEDS.supplierInvoices, invoice);
    const consigned = { ...invoice, id: randomUUID(), lines: [line({ owned: false })] };
    owners.put(FEEDS.supplierInvoices, consigned);
    await run();
    expect(await booked(`sup:${invoice.id}`)).toEqual({
      PURCHASES: 100_000,
      INPUT_GST_PENDING: 5_000,
      SUPPLIER_PAYABLE: -105_000,
    });
    expect(await booked(`sup:${consigned.id}`)).toEqual({});
    expect(await doc('SUPPLIER_BILL', invoice.id)).toMatchObject({
      igstPaise: 5_000,
      duePaise: 105_000,
      paidPaise: 0,
      reference: 'FM/77',
    });

    const dn = {
      id: randomUUID(),
      dnNo: next('DN-'),
      ...supplier,
      warehouseId: owners.warehouse.id,
      reason: 'Short supply',
      decidedAt: NOW,
      lines: [
        {
          kind: 'ITEM',
          variantId: null,
          description: '2 bags',
          qty: 2,
          gstRateBp: 500,
          amountPaise: 20_000,
          taxPaise: 1_000,
          owned: true,
        },
        {
          kind: 'ITEM',
          variantId: null,
          description: 'vendor goods',
          qty: 1,
          gstRateBp: 500,
          amountPaise: 9_000,
          taxPaise: 450,
          owned: false,
        },
        {
          kind: 'HANDLING',
          variantId: null,
          description: 'Handling',
          qty: 1,
          gstRateBp: 0,
          amountPaise: 500,
          taxPaise: 0,
          owned: false,
        },
      ],
    };
    owners.put(FEEDS.debitNotes, dn);
    await run();
    expect(await booked(`dn:${dn.id}`)).toEqual({
      SUPPLIER_PAYABLE: 21_500,
      PURCHASES: -20_000,
      INPUT_GST_PENDING: -1_000,
      OTHER_INCOME: -500,
    });
    expect(await owes('SUPPLIER', supplier.vendorId, 'SUPPLIER_PAYABLE')).toBe(-83_500);
  });

  it('TDS on goods starts above the yearly limit, counting what was sold for the vendor too', async () => {
    const db = app.diContainer.resolve('db');
    const rule = (key: string, value: boolean | number) =>
      db.accRule.create({
        data: { key, value, validFrom: new Date(`${today}T00:00:00Z`), reason: 'test', createdBy },
      });
    await rule('tds.vendor_enabled', true);
    await rule('tds.vendor_limit_paise', 150_000);
    await rule('tds.vendor_bps', 100);
    try {
      const seller = { vendorId: randomUUID(), vendorName: 'Big Mill', vendorGstin: null };
      const put = (amountPaise: number) => {
        const id = randomUUID();
        owners.put(FEEDS.supplierInvoices, {
          id,
          docNo: next('SI-'),
          ...seller,
          warehouseId: owners.warehouse.id,
          invoiceNo: next('BM/'),
          invoiceDate: today,
          grnNos: [],
          taxPaise: 0,
          lines: [line({ amountPaise })],
        });
        return id;
      };
      const first = put(100_000);
      await run();
      const second = put(100_000);
      await run();
      expect((await booked(`sup:${first}`)).TDS_PAYABLE).toBeUndefined();
      // ₹2,000 bought, ₹1,500 is free: 1 % of ₹500.
      expect(await booked(`sup:${second}`)).toEqual({
        PURCHASES: 100_000,
        TDS_PAYABLE: -500,
        SUPPLIER_PAYABLE: -99_500,
      });
      expect(await doc('SUPPLIER_BILL', second)).toMatchObject({ duePaise: 99_500 });
    } finally {
      await db.accRule.deleteMany({ where: { createdBy } });
    }
  });

  it('closing stock goes to the balance sheet and comes back on the first of the next month', async () => {
    const period = '2025-06';
    owners.put(FEEDS.valuations, {
      id: randomUUID(),
      period,
      method: 'WAC',
      warehouses: [
        { warehouseId: owners.warehouse.id, units: 8, unitsWithoutCost: 1, valuePaise: 80_000 },
      ],
    });
    await run();
    expect(await booked(`val:${period}`)).toEqual({ CLOSING_STOCK: 80_000, COGS: -80_000 });
    expect(await booksOf(app).dayOf(`val:${period}`)).toBe(lastDayOf(period));
    expect(await booked(`val:${period}`, `valr:${period}`)).toEqual({});
    expect(await booksOf(app).dayOf(`valr:${period}`)).toBe(firstOfNext(period));
  });

  it('a transfer between two GSTINs: GST on both sides, no sale, branch transfer at zero', async () => {
    const t = {
      id: randomUUID(),
      docNo: next('STI-'),
      trNo: next('TR-'),
      sourceWarehouseId: owners.warehouse.id,
      destWarehouseId: randomUUID(),
      sourceGstin: gstin('37'),
      destGstin: gstin('29'),
      valuePaise: 100_000,
      taxPaise: 5_000,
      issuedAt: NOW,
      ewayNo: null,
      lines: [],
    };
    owners.put(FEEDS.transferInvoices, t);
    await run();
    expect(await booked(`tri:${t.id}`)).toEqual({ OUTPUT_IGST: -5_000, INPUT_GST_PENDING: 5_000 });
    const lines = await app.diContainer.resolve('db').accJournalLine.findMany({
      where: { journal: { sourceKey: `tri:${t.id}` }, account: { systemKey: 'BRANCH_TRANSFER' } },
    });
    expect(lines.map((l) => [l.gstin, Number(l.debitPaise) - Number(l.creditPaise)])).toEqual([
      [gstin('37'), 105_000],
      [gstin('29'), -105_000],
    ]);
  });

  it('own goods lost: cost and GST; the carrier pays when it was at fault; no price, no guess', async () => {
    const loss = (o: Record<string, unknown>) => {
      const row = {
        id: randomUUID(),
        kind: 'LOSS',
        no: next('WO-'),
        reason: null,
        warehouseId: owners.warehouse.id,
        costAt: owners.warehouse.id,
        borneBy: 'FARMX',
        lines: [
          { variantId: randomUUID(), sku: 'FEED-1', qty: 2, unitCostPaise: 10_000, gstRateBp: 500 },
        ],
        ...o,
      };
      owners.put(FEEDS.stockLosses, row);
      return row;
    };
    const ours = loss({});
    const theirs = loss({ kind: 'CLAIM', borneBy: 'LOGISTICS' });
    const unknown = loss({
      kind: 'CLAIM',
      borneBy: 'LOGISTICS',
      lines: [{ variantId: randomUUID(), sku: 'NEW-1', qty: 1, unitCostPaise: 0, gstRateBp: 500 }],
    });
    await run();
    expect(await booked(`wloss:LOSS:${ours.id}`)).toEqual({
      STOCK_LOSS: 21_000,
      COGS: -20_000,
      INPUT_GST_PENDING: -1_000,
    });
    expect(await booked(`wloss:CLAIM:${theirs.id}`)).toEqual({
      LOGISTICS_CLAIMS: 21_000,
      LOSS_RECOVERED: -21_000,
    });
    const asked = (await issues('CLAIM')).filter((i) => i.refKey === `CLAIM:${unknown.id}`);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.detail).toContain('NEW-1');
  });

  it('a rebuild gives the same balances', async () => {
    const db = app.diContainer.resolve('db');
    const balances = async () =>
      (
        await db.accBalance.groupBy({
          by: ['accountId'],
          _sum: { debitPaise: true, creditPaise: true },
        })
      )
        .map((b) => [b.accountId, Number(b._sum.debitPaise ?? 0) - Number(b._sum.creditPaise ?? 0)])
        .sort();
    // What other test files left behind has no source here: start from a rebuild.
    const caller = { userId: randomUUID(), ip: null, requestId: 'test', roles: ['finance'] };
    const rebuild = async () => {
      await app.diContainer.resolve('booksService').rebuild(caller, 'Test of the rebuild');
      await app.diContainer.resolve('syncService').readAll();
      return balances();
    };
    expect(await rebuild()).toEqual(await rebuild());
  }, 30_000);
});
