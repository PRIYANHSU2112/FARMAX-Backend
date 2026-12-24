import { randomUUID } from 'node:crypto';

import { asValue } from 'awilix';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GoLiveService } from '../../src/features/golive/golive.service.js';
import type { TieOut } from '../../src/features/golive/tieouts.service.js';
import { istDay, monthOf } from '../../src/shared/clock.js';
import { DB_URL, booksOf, buildTestApp, call, data, finance, reasonOf } from './harness.js';
import { FEEDS, Owners, TestOrder, gstin, next } from './owners.js';

interface Voucher {
  id: string;
  version: number;
  reference: string | null;
  lineCount: number;
  accounts: { code: string; debitPaise: number; creditPaise: number }[];
}
interface Issue {
  id: string;
  refKey: string;
  subject: string;
  ownerId: string | null;
  version: number;
}
interface Account {
  id: string;
  systemKey: string | null;
  code: string;
  balancePaise: number;
}

const DAY = 86_400_000;
const today = istDay();
const start = `${monthOf(today)}-01`;
/** Noon of a day around the start of the books. */
const at = (days: number) => new Date(Date.parse(`${start}T06:30:00Z`) + days * DAY).toISOString();

const LONG = { timeout: 40_000 };

describe.skipIf(DB_URL === undefined)(
  'Razorpay settlements, opening balances, go-live',
  LONG,
  () => {
    let app: FastifyInstance;
    const owners = new Owners();
    const maker = finance();
    const checker = finance();
    const vendorId = randomUUID();
    const driverId = randomUUID();
    const summary = {
      provider: 'RAZORPAY',
      lateAfterDays: 5,
      payments: {
        count: 0,
        amountPaise: 0,
        oldestAt: null as string | null,
        lateCount: 0,
        latePaise: 0,
      },
      refunds: { count: 0, amountPaise: 0, oldestAt: null, lateCount: 0, latePaise: 0 },
      onTheWay: { count: 0, amountPaise: 0, bookedPaise: 0 },
      refundsOwed: { count: 0, amountPaise: 0 },
    };
    const attention = { unmatched: [] as object[], failed: [] as object[] };
    const people = [
      {
        id: maker,
        fullName: 'Asha',
        email: 'a@farmx.test',
        status: 'ACTIVE',
        lastLoginAt: null,
        mfa: true,
      },
      {
        id: checker,
        fullName: 'Ravi',
        email: 'r@farmx.test',
        status: 'DISABLED',
        lastLoginAt: null,
        mfa: true,
      },
    ];

    const sync = () => app.diContainer.resolve('syncService');
    const run = () => sync().runAll();
    const books = () => booksOf(app);
    const post = (path: string, payload: object, user = maker) =>
      call(app, 'POST', path, { user, payload });
    const get = async <T>(path: string) => data<T>(await call(app, 'GET', path, { user: maker }));
    const setStart = async (booksStartDate: string | null) => {
      const { version } = await get<{ version: number }>('/settings');
      return call(app, 'PATCH', '/settings', {
        user: maker,
        payload: { expectedVersion: version, booksStartDate, reason: 'Start of the books' },
      });
    };
    const issues = (kind: string) => get<Issue[]>(`/issues?status=OPEN&kind=${kind}&limit=100`);
    const settlement = (o: {
      paise: number;
      at: string;
      fee?: number;
      status?: string;
      id?: string;
    }) => {
      const [feePaise, taxPaise] = [o.fee ?? 2_000, ((o.fee ?? 2_000) * 18) / 100];
      return {
        id: o.id ?? randomUUID(),
        provider: 'RAZORPAY',
        providerSettlementId: next('setl_'),
        status: o.status ?? 'PROCESSED',
        amountPaise: o.paise - feePaise - taxPaise,
        utr: next('UTR'),
        settledAt: o.at,
        paymentsPaise: o.paise,
        paymentsCount: 1,
        refundsPaise: 0,
        refundsCount: 0,
        otherPaise: 0,
        otherCount: 0,
        feePaise,
        taxPaise,
        source: 'API',
      };
    };
    const consultation = (feePaise: number, doneAt: string, providerId: string) => ({
      id: randomUUID(),
      no: next('VC-'),
      providerId,
      providerName: 'Dr Anil',
      inHouse: false,
      feePaise,
      done: true,
      closed: true,
      doneAt,
      paymentId: null,
      refundPaise: 0,
    });

    beforeAll(async () => {
      app = await buildTestApp();
      const config = app.diContainer.resolve('config');
      app.diContainer.register({ config: asValue({ ...config, SELLER_GSTIN: gstin('37') }) });
      owners.install(app);
      owners.put(FEEDS.vendors, {
        id: vendorId,
        code: 'V-7',
        name: 'Krishna Vaccines',
        gstin: null,
      });
      owners.answer('/internal/payments/settlements/summary', () => summary);
      owners.answer('/internal/payments/settlements/attention', () => attention);
      owners.answer('/internal/access/staff', () => people);
      // A run that stopped half way leaves its opening balances behind.
      const left = await app.diContainer.resolve('db').accVoucher.findFirst({
        where: { kind: 'OPENING', status: { in: ['PENDING_APPROVAL', 'APPROVED'] } },
      });
      if (left !== null)
        await post(
          `/vouchers/${left.id}/${left.status === 'APPROVED' ? 'withdraw' : 'reject'}`,
          { expectedVersion: left.version, note: 'Left by an earlier run' },
          checker,
        );
      expect((await setStart(null)).statusCode).toBe(200);
      expect((await post('/rebuild', { reason: 'Clean books' })).statusCode).toBe(200);
      await run();
    });
    afterAll(() => app.close());

    it('a settlement: bank, charges and their GST against Razorpay clearing; refused later = undone', async () => {
      const s = settlement({ paise: 500_000, at: at(0), fee: 10_000 });
      owners.put(FEEDS.settlements, s);
      await run();
      expect(await books().booked(`gw:${s.id}`)).toEqual({
        BANK: 488_200,
        GATEWAY_CHARGES: 10_000,
        INPUT_GST_PENDING: 1_800,
        GATEWAY_CLEARING: -500_000,
      });
      const doc = await get<{ taxablePaise: number; igstPaise: number; reference: string }>(
        `/documents/SETTLEMENT/${s.id}`,
      );
      expect(doc).toMatchObject({ taxablePaise: 10_000, igstPaise: 1_800, reference: s.utr });

      owners.put(FEEDS.settlements, { ...s, status: 'FAILED' });
      await run();
      expect(await books().booked(`gw:${s.id}`, `gwr:${s.id}`)).toEqual({});

      // Charges that do not add up are not guessed.
      const wrong = { ...settlement({ paise: 100_000, at: at(0) }), amountPaise: 1 };
      owners.put(FEEDS.settlements, wrong);
      await run();
      expect(await books().booked(`gw:${wrong.id}`)).toEqual({});
      const issue = (await issues('POSTING')).find((i) => i.refKey === `gateway:${wrong.id}`);
      expect(issue?.subject).toContain(wrong.providerSettlementId);
      owners.put(FEEDS.settlements, { ...settlement({ paise: 100_000, at: at(0) }), id: wrong.id });
      await run();
      expect((await issues('POSTING')).map((i) => i.refKey)).not.toContain(`gateway:${wrong.id}`);
    });

    it('late money and unknown lines are asked for every hour, and somebody takes care of them', async () => {
      Object.assign(summary.payments, {
        count: 2,
        amountPaise: 90_000,
        oldestAt: at(-9),
        lateCount: 2,
        latePaise: 90_000,
      });
      const entityId = next('pay_');
      attention.unmatched = [
        {
          id: randomUUID(),
          settlementNo: 'setl_9',
          settledAt: at(0),
          entityId,
          type: 'payment',
          grossPaise: 50_000,
          expectedPaise: null,
          description: null,
          disputeId: null,
        },
      ];
      await run();
      const open = await issues('GATEWAY');
      expect(open.map((i) => i.refKey).sort()).toEqual(['late:payments', `setl_9:${entityId}`]);
      const [issue] = open;
      if (issue === undefined) throw new Error('no issue');

      expect((await get<{ id: string }[]>('/issues/assignees')).map((p) => p.id)).toEqual([maker]);
      const assign = (ownerId: string | null, expectedVersion = issue.version) =>
        post(`/issues/${issue.id}/assign`, { ownerId, expectedVersion });
      expect((await assign(checker)).statusCode).toBe(422);
      const mine = await assign(maker);
      expect(data<Issue>(mine)).toMatchObject({ ownerId: maker });
      expect(reasonOf(await assign(null))).toBe('VERSION_CONFLICT');
      expect((await get<Issue[]>(`/issues?ownerId=${maker}&limit=100`)).map((i) => i.id)).toEqual([
        issue.id,
      ]);

      Object.assign(summary.payments, {
        count: 0,
        amountPaise: 0,
        oldestAt: null,
        lateCount: 0,
        latePaise: 0,
      });
      attention.unmatched = [];
      await run();
      expect(await issues('GATEWAY')).toEqual([]);
    });

    describe('opening balances from the test books', () => {
      const providerId = randomUUID();
      const buyer = new TestOrder(owners, vendorId);
      const settled = settlement({ paise: 300_000, at: at(-3) });
      let paymentId = '';

      const balances = async () =>
        new Map(
          (await get<Account[]>('/accounts')).map((a) => [a.systemKey ?? a.code, a.balancePaise]),
        );
      const take = (lines: object[] = []) =>
        post('/vouchers', {
          kind: 'OPENING',
          narration: 'Opening balances from the test books',
          fromBooks: true,
          lines,
        });
      const approve = (v: Voucher) =>
        post(`/vouchers/${v.id}/approve`, { expectedVersion: v.version }, checker);
      const provider = async () =>
        (
          await app.diContainer
            .resolve('db')
            .accParty.findFirstOrThrow({ where: { type: 'PROVIDER', refId: providerId } })
        ).id;

      beforeAll(async () => {
        // Before the start: a paid order that left, a vet's service, a settlement. After it: a delivery.
        paymentId = buyer.paid(at(-5), 10_500_000);
        const inv = buyer.putDocument({ issuedAt: at(-4) });
        buyer.leaves(at(-4), inv.docNo);
        buyer.payable({ at: at(-4), id: buyer.titleEventId });
        owners.put(FEEDS.consultations, consultation(50_000, at(-2), providerId));
        owners.put(FEEDS.settlements, settled);
        await run();
        buyer.payable({ at: at(-4), id: buyer.titleEventId, dueAt: at(0) });
        await run();
        expect((await setStart(start)).statusCode).toBe(200);
      });

      it('hands over every balance, and nothing posts twice; late records post on the first day', async () => {
        const before = await balances();
        const owed = await books().owes('VENDOR', vendorId, 'VENDOR_DUE');
        expect(owed).toBe(-9_450_000);

        const preview = await get<{
          started: boolean;
          entries: number;
          totalPaise: number;
          accounts: { code: string; debitPaise: number; creditPaise: number }[];
        }>('/opening');
        const sum = (side: 'debitPaise' | 'creditPaise') =>
          preview.accounts.reduce((n, a) => n + a[side], 0);
        expect(preview.started).toBe(true);
        expect(preview.entries).toBeGreaterThan(3);
        expect([sum('debitPaise'), sum('creditPaise')]).toEqual([
          preview.totalPaise,
          preview.totalPaise,
        ]);

        const first = data<Voucher>(await take());
        // Another record of last month arrives before the second person looks.
        const late = settlement({ paise: 200_000, at: at(-1) });
        owners.put(FEEDS.settlements, late);
        await run();
        expect(reasonOf(await approve(first))).toBe('OPENING_OUTDATED');
        expect(
          (
            await post(
              `/vouchers/${first.id}/reject`,
              { expectedVersion: first.version, note: 'Take them again' },
              checker,
            )
          ).statusCode,
        ).toBe(200);

        const whole = await balances();
        const v = data<Voucher>(await take());
        expect(v.accounts.length).toBeGreaterThan(4);
        const done = await approve(v);
        expect(done.statusCode, done.body).toBe(200);
        // Before the sources are read again the books hold what stood before the start.
        expect(await books().owes('VENDOR', vendorId, 'VENDOR_NOT_DUE')).toBe(-9_450_000);
        await run();
        const same = (a: Map<string, number>, b: Map<string, number>) => {
          for (const m of [a, b]) m.delete('RETAINED_EARNINGS');
          expect(b).toEqual(a);
        };
        same(whole, await balances());
        expect(await books().dayOf(`cap:${paymentId}`)).toBeUndefined();
        expect(await books().owes('VENDOR', vendorId, 'VENDOR_DUE')).toBe(owed);

        // The vet's service of last month is still there for a bill, and still paid once.
        const partyId = await provider();
        expect(await get<object[]>(`/providers/${partyId}/services`)).toHaveLength(1);
        const bill = await post('/provider-bills', { partyId, upTo: today });
        expect(bill.statusCode, bill.body).toBe(201);
        expect(data<{ document: object }>(bill).document).toMatchObject({ duePaise: 50_000 });
        const waiting = data<Voucher>(bill);
        await post(`/vouchers/${waiting.id}/cancel`, { expectedVersion: waiting.version });

        // Nobody knew of this one when the balances were taken: it belongs to the first day.
        const forgotten = settlement({ paise: 80_000, at: at(-6) });
        owners.put(FEEDS.settlements, forgotten);
        // A transfer inside the opening balances is refused by the bank after all.
        owners.put(FEEDS.settlements, { ...settled, status: 'FAILED' });
        await run();
        expect(await books().dayOf(`gw:${forgotten.id}`)).toBe(start);
        expect(await books().booked(`gwr:${settled.id}`)).toMatchObject({
          GATEWAY_CLEARING: 300_000,
        });

        const now = await balances();
        expect((await post('/rebuild', { reason: 'Once more' })).statusCode).toBe(200);
        await run();
        same(now, await balances());

        // Taken back: every entry is there again, with its own date.
        const { version } = await get<Voucher>(`/vouchers/${v.id}`);
        const out = await post(
          `/vouchers/${v.id}/withdraw`,
          { expectedVersion: version, note: 'Only a trial' },
          checker,
        );
        expect(out.statusCode, out.body).toBe(200);
        await run();
        expect(await books().dayOf(`cap:${paymentId}`)).toBe(istDay(new Date(at(-5))));
        expect(before.get('CUSTOMER_ADVANCES')).toBe((await balances()).get('CUSTOMER_ADVANCES'));
      });

      it('a figure somebody enters replaces the one of the books; the rest is retained earnings', async () => {
        const accounts = await get<Account[]>('/accounts');
        const id = (key: string) => accounts.find((a) => a.systemKey === key)?.id ?? '';
        const v = data<Voucher>(
          await take([
            { accountId: id('BANK'), debitPaise: 777 },
            { accountId: id('PROVIDER_PAYABLE'), creditPaise: 0 },
          ]),
        );
        const code = (key: string) => accounts.find((a) => a.systemKey === key)?.code;
        const of = (key: string) => v.accounts.find((a) => a.code === code(key));
        expect(of('BANK')).toMatchObject({ debitPaise: 777, creditPaise: 0 });
        expect(of('PROVIDER_PAYABLE')).toBeUndefined();
        expect(of('RETAINED_EARNINGS')).toBeDefined();
        const total = (side: 'debitPaise' | 'creditPaise') =>
          v.accounts.reduce((n, a) => n + a[side], 0);
        expect(total('debitPaise')).toBe(total('creditPaise'));
        await post(`/vouchers/${v.id}/cancel`, { expectedVersion: v.version });
        expect((await setStart(null)).statusCode).toBe(200);
        expect(reasonOf(await take())).toBe('BOOKS_START_NOT_SET');
      });
    });

    it('tie-outs: party by party, and a service that is down says so', async () => {
      owners.answer('/internal/settlements/accounting/balances', () => [
        { vendorId, notDuePaise: 0, duePaise: 9_000_000, gstHeldPaise: 0 },
      ]);
      owners.answer('/internal/logistics/accounting/balances', () => [
        { driverId, duePaise: 5_000 },
      ]);
      owners.answer('/internal/wallet/accounting/totals', () => ({
        walletsPaise: 0,
        pointsPaise: 0,
      }));
      owners.down.add('payment');
      const rows = new Map((await get<TieOut[]>('/tie-outs')).map((t) => [t.id, t]));
      owners.down.clear();
      const due = rows.get('vendors-due');
      expect(due).toMatchObject({ ok: false, ownerPaise: 9_000_000 });
      expect(due?.items).toContainEqual({
        name: 'Krishna Vaccines',
        booksPaise: 9_450_000,
        ownerPaise: 9_000_000,
        differencePaise: 450_000,
      });
      expect(rows.get('drivers')?.items).toContainEqual(
        expect.objectContaining({ booksPaise: 0, ownerPaise: 5_000, differencePaise: -5_000 }),
      );
      // The fee nobody billed yet is open on both sides.
      const provider = rows.get('providers')?.items.map((i) => i.name) ?? [];
      expect(provider).not.toContain('Dr Anil');
      expect(rows.get('razorpay')).toMatchObject({ ok: false, ownerPaise: null });
      expect(rows.get('razorpay')?.error).toContain('does not answer');
      expect(rows.get('branches')).toMatchObject({ ownerPaise: 0 });
    });

    it('go-live: a list of what is missing; the switch itself needs everything, and another person', async () => {
      const status = await get<{ ready: boolean; checks: { id: string; ok: boolean }[] }>(
        '/go-live',
      );
      const ok = Object.fromEntries(status.checks.map((c) => [c.id, c.ok]));
      expect(status.ready).toBe(false);
      expect(ok).toMatchObject({ start: false, proof: true, 'tie-outs': false, people: false });
      const { version } = await get<{ version: number }>('/settings');
      const body = { expectedVersion: version, note: 'The CA said yes on the phone' };
      expect((await post('/go-live', body)).statusCode).toBe(422);
      expect(reasonOf(await post('/go-live', { ...body, caConfirmed: true }))).toBe('NOT_READY');

      // LIVE is one-way, so the switch is only tried in a transaction that is rolled back.
      const cradle = app.diContainer.cradle;
      let mode = '';
      const go = async (makerId: string) => {
        const service = new GoLiveService({
          booksRepository: {
            settings: () => cradle.booksRepository.settings(),
            wholeProof: () => cradle.booksRepository.wholeProof(),
            lockSettings: (tx) => cradle.booksRepository.lockSettings(tx),
            updateSettings: async (tx, change) => {
              await tx.accSettings.update({
                where: { id: 1 },
                data: { booksStartDate: new Date(start) },
              });
              const row = await cradle.booksRepository.updateSettings(tx, change);
              mode = row.ledgerMode;
              return row;
            },
          } as typeof cradle.booksRepository,
          ledgerRepository: cradle.ledgerRepository,
          vouchersRepository: {
            activeOpening: () =>
              Promise.resolve({ id: 'x', voucherNo: 'OB-1', status: 'APPROVED' }),
            lock: () => Promise.resolve({ makerId }),
          } as never,
          rulesRepository: { all: () => Promise.resolve([]) } as never,
          tieOutsService: { all: () => Promise.resolve([]) } as never,
          syncService: {
            sources: () => Promise.resolve([]),
            openCounts: () => Promise.resolve({}),
          } as never,
          upstreams: { get: () => Promise.resolve([people[0], people[0]]) } as never,
          auditRepository: cradle.auditRepository,
          runInTransaction: (work) =>
            cradle.runInTransaction(async (tx) => {
              await work(tx);
              throw new Error('ROLLBACK');
            }),
        });
        // The start date is the only check left: it is set inside the transaction above.
        service.status = () => Promise.resolve({ checks: [] as object[] } as never);
        await service.goLive(
          { userId: maker, ip: null, requestId: 'r', roles: [] },
          { expectedVersion: version, note: 'The CA confirmed by letter' },
        );
      };
      await expect(go(maker)).rejects.toMatchObject({ details: { reason: 'SAME_PERSON' } });
      expect(mode).toBe('');
      await expect(go(checker)).rejects.toThrow('ROLLBACK');
      expect(mode).toBe('LIVE');
      expect(await get<{ ledgerMode: string }>('/settings')).toMatchObject({ ledgerMode: 'TEST' });
    });
  },
);
