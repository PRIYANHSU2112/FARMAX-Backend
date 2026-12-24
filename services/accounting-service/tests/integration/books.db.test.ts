import { randomUUID } from 'node:crypto';

import { gstinCheckChar } from '@farmx/common/gst';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ACCOUNT_GROUPS } from '../../src/features/accounts/accounts.service.js';
import { fyLabel, istDay } from '../../src/shared/clock.js';
import {
  DB_URL,
  buildTestApp,
  call,
  charteredAccountant,
  data,
  finance,
  managingDirector,
  reasonOf,
  staff,
  superAdmin,
} from './harness.js';

interface Account {
  id: string;
  code: string;
  type: keyof typeof ACCOUNT_GROUPS;
  groupName: string;
  systemKey: string | null;
  balancePaise: number;
  version: number;
}
interface Voucher {
  id: string;
  voucherNo: string;
  status: string;
  version: number;
  journalId: string | null;
  journalNo: string | null;
  lines: { debitPaise: number; creditPaise: number }[];
}
interface Month {
  period: string;
  status: string;
  version: number;
  pendingVouchers: number;
  canReopen: boolean;
}
interface Summary {
  balanced: boolean;
  debitPaise: number;
  lockedThrough: string | null;
}

const GSTIN = `37AABCG1234F1Z${gstinCheckChar('37AABCG1234F1Z')}`;

describe.skipIf(DB_URL === undefined)('accounting books on real Postgres', () => {
  let app: FastifyInstance;
  let accounts: Map<string, Account>;
  const maker = finance();
  const checker = finance();
  const md = managingDirector();

  const load = async () => {
    accounts = new Map(
      data<Account[]>(await call(app, 'GET', '/accounts', { user: maker })).map((a) => [
        a.systemKey ?? a.code,
        a,
      ]),
    );
  };
  const acc = (key: string): string => accounts.get(key)?.id ?? 'missing';
  const balanceOf = async (key: string): Promise<number> => {
    await load();
    return accounts.get(key)?.balancePaise ?? NaN;
  };
  const make = (user: string, paise: number, over: object = {}, debit = 'RENT', credit = 'BANK') =>
    call(app, 'POST', '/vouchers', {
      user,
      payload: {
        kind: 'MANUAL',
        narration: 'Warehouse rent',
        lines: [
          { accountId: acc(debit), debitPaise: paise },
          { accountId: acc(credit), creditPaise: paise },
        ],
        ...over,
      },
    });
  const approve = (user: string, v: Pick<Voucher, 'id' | 'version'>, key?: string) =>
    call(app, 'POST', `/vouchers/${v.id}/approve`, {
      user,
      payload: { expectedVersion: v.version },
      key,
    });
  const posted = async (paise: number, over: object = {}, debit?: string, credit?: string) => {
    const made = await make(maker, paise, over, debit, credit);
    expect(made.statusCode, made.body).toBe(201);
    const done = await approve(checker, data<Voucher>(made));
    expect(done.statusCode, done.body).toBe(200);
    return data<Voucher>(done);
  };
  const sql = (text: string) => app.diContainer.cradle.db.$executeRawUnsafe(text);
  const rebuild = (user = maker) =>
    call(app, 'POST', '/rebuild', { user, payload: { reason: 'Test run' } });

  beforeAll(async () => {
    app = await buildTestApp();
    await load();
    // Earlier runs leave locked months behind; a rebuild opens them all.
    expect((await rebuild()).statusCode).toBe(200);
  });
  afterAll(() => app.close());

  it('seeds a chart whose headings the statements know', () => {
    const seeded = [...accounts.values()].filter((a) => a.systemKey !== null);
    expect(seeded).toHaveLength(55);
    for (const a of seeded)
      expect(
        (ACCOUNT_GROUPS[a.type] as readonly string[]).includes(a.groupName),
        `${a.code} ${a.groupName}`,
      ).toBe(true);
  });

  it('posts a manual journal only after a second person approves, Super Admin included', async () => {
    const before = await balanceOf('RENT');
    const boss = superAdmin();
    const own = data<Voucher>(await make(boss, 50_000));
    expect(own).toMatchObject({ status: 'PENDING_APPROVAL', journalId: null });
    expect(await balanceOf('RENT')).toBe(before);
    const self = await approve(boss, own);
    expect([self.statusCode, reasonOf(self)]).toEqual([403, 'SAME_PERSON']);
    // The database says the same if code ever forgets.
    await expect(
      sql(
        `UPDATE "acc_vouchers" SET "status" = 'APPROVED', "decidedBy" = "makerId" WHERE "id" = '${own.id}'`,
      ),
    ).rejects.toThrow(/acc_vouchers_chk/);

    const done = data<Voucher>(await approve(checker, own));
    expect(done.status).toBe('APPROVED');
    expect(done.journalNo).toMatch(new RegExp(`^JV-${fyLabel(istDay())}-\\d{6}$`));
    expect(await balanceOf('RENT')).toBe(before + 50_000);
    const again = await approve(checker, { id: own.id, version: done.version });
    expect([again.statusCode, reasonOf(again)]).toEqual([409, 'BAD_STATUS']);
  });

  it('refuses entries that do not balance, need a party or need a GSTIN', async () => {
    const lopsided = await call(app, 'POST', '/vouchers', {
      user: maker,
      payload: {
        kind: 'MANUAL',
        narration: 'Lopsided entry',
        lines: [
          { accountId: acc('RENT'), debitPaise: 100 },
          { accountId: acc('BANK'), creditPaise: 99 },
        ],
      },
    });
    expect(lopsided.statusCode).toBe(422);
    expect((await make(maker, 100, {}, 'VENDOR_DUE')).body).toContain(
      'needs a party of type VENDOR',
    );
    expect((await make(maker, 100, {}, 'OUTPUT_CGST')).body).toContain('needs the GSTIN');
    expect((await make(maker, 100, { entryDate: '2099-01-01' })).statusCode).toBe(422);
    const both = await call(app, 'POST', '/vouchers', {
      user: maker,
      payload: {
        kind: 'MANUAL',
        narration: 'Both sides',
        lines: [
          { accountId: acc('RENT'), debitPaise: 1, creditPaise: 1 },
          { accountId: acc('BANK'), creditPaise: 1 },
        ],
      },
    });
    expect(both.statusCode).toBe(422);
    expect((await make(maker, 100, { entryDate: '2026-02-30' })).body).toContain(
      'is not a calendar day',
    );
  });

  it('keeps party and GSTIN balances', async () => {
    const vendor = data<{ id: string }>(
      await call(app, 'POST', '/parties', {
        user: maker,
        payload: { type: 'VENDOR', name: 'Godavari Vet Supplies', refId: randomUUID() },
      }),
    ).id;
    await posted(94_500, {
      lines: [
        { accountId: acc('CONSIGNMENT_COST'), debitPaise: 90_000 },
        { accountId: acc('INPUT_GST_PENDING'), debitPaise: 4_500, gstin: GSTIN },
        { accountId: acc('VENDOR_DUE'), creditPaise: 94_500, partyId: vendor },
      ],
    });
    const party = data<{ balances: { balancePaise: number }[] }>(
      await call(app, 'GET', `/parties/${vendor}`, { user: maker }),
    );
    expect(party.balances.map((b) => b.balancePaise)).toEqual([-94_500]);
    const totals = data<{ closingPaise: number }>(
      await call(
        app,
        'GET',
        `/ledger/totals?accountId=${acc('INPUT_GST_PENDING')}&gstin=${GSTIN}`,
        { user: maker },
      ),
    );
    expect(totals.closingPaise).toBeGreaterThanOrEqual(4_500);
  });

  it('the database refuses unbalanced, changed, deleted and hand-made rows', async () => {
    const v = await posted(1_000);
    const id = v.journalId ?? '';
    await expect(
      sql(`UPDATE "acc_journals" SET "narration" = 'x' WHERE "id" = '${id}'`),
    ).rejects.toThrow(/cannot be changed/);
    await expect(
      sql(`DELETE FROM "acc_journal_lines" WHERE "journalId" = '${id}'`),
    ).rejects.toThrow(/cannot be changed/);
    await expect(sql(`TRUNCATE "acc_journals" CASCADE`)).rejects.toThrow(
      /cannot be changed|append-only/,
    );
    await expect(sql(`UPDATE "acc_balances" SET "debitPaise" = 0`)).rejects.toThrow(
      /written by the ledger only/,
    );
    await expect(sql(`DELETE FROM "acc_audit_log"`)).rejects.toThrow(/append-only/);
    await expect(
      sql(`INSERT INTO "acc_journal_lines" ("journalId", "lineNo", "accountId", "entryDate", "debitPaise")
           SELECT "journalId", 99, "accountId", "entryDate", 5 FROM "acc_journal_lines" WHERE "journalId" = '${id}' LIMIT 1`),
    ).rejects.toThrow(/does not balance/);
    await expect(
      sql(`UPDATE "acc_vouchers" SET "totalPaise" = 5 WHERE "id" = '${v.id}'`),
    ).rejects.toThrow(/cannot be edited/);
  });

  it('posts 10 parallel entries with continuous numbers and exact balances; a repeat posts nothing', async () => {
    const before = await balanceOf('POWER');
    const made: Voucher[] = [];
    for (let i = 1; i <= 10; i += 1)
      made.push(data<Voucher>(await make(maker, i * 100, {}, 'POWER')));
    const done = await Promise.all(made.map((v) => approve(checker, v)));
    expect(done.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
    const numbers = done
      .map((r) => Number(data<Voucher>(r).journalNo?.slice(-6)))
      .sort((a, b) => a - b);
    expect(numbers.at(-1)! - numbers[0]!).toBe(9);
    expect(await balanceOf('POWER')).toBe(before + 5_500);

    // One voucher, two approvers at the same moment: one entry.
    const v = data<Voucher>(await make(maker, 700, {}, 'POWER'));
    const race = await Promise.all([approve(checker, v), approve(finance(), v)]);
    expect(race.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(await balanceOf('POWER')).toBe(before + 6_200);
    expect(data<Summary>(await call(app, 'GET', '/summary', { user: maker })).balanced).toBe(true);
  });

  it('reverses a manual journal once, with its own approval', async () => {
    const before = await balanceOf('FUEL');
    const v = data<Voucher>(
      await approve(checker, data<Voucher>(await make(maker, 900, {}, 'FUEL'))),
    );
    const rev = await call(app, 'POST', `/vouchers/${v.id}/reverse`, {
      user: maker,
      payload: { reason: 'Wrong account' },
    });
    expect(rev.statusCode, rev.body).toBe(201);
    const twice = await call(app, 'POST', `/vouchers/${v.id}/reverse`, {
      user: maker,
      payload: { reason: 'Wrong account' },
    });
    expect([twice.statusCode, reasonOf(twice)]).toEqual([409, 'ALREADY_EXISTS']);
    expect(await balanceOf('FUEL')).toBe(before + 900);
    expect((await approve(checker, data<Voucher>(rev))).statusCode).toBe(200);
    expect(await balanceOf('FUEL')).toBe(before);
  });

  it('shows a running balance across pages that ends at the closing balance', async () => {
    const q = `accountId=${acc('POWER')}`;
    const rows: { id: string; debitPaise: number; creditPaise: number; balancePaise: number }[] =
      [];
    let cursor = '';
    do {
      const res = await call(
        app,
        'GET',
        `/ledger?${q}&limit=4${cursor === '' ? '' : `&cursor=${cursor}`}`,
        { user: maker },
      );
      const page = res.json<{ data: typeof rows; meta: { nextCursor: string | null } }>();
      rows.push(...page.data);
      cursor = page.meta.nextCursor ?? '';
    } while (cursor !== '');
    expect(rows.length).toBeGreaterThanOrEqual(11);
    let running =
      (rows[0]?.balancePaise ?? 0) - (rows[0]?.debitPaise ?? 0) + (rows[0]?.creditPaise ?? 0);
    for (const r of rows) {
      running += r.debitPaise - r.creditPaise;
      expect(r.balancePaise).toBe(running);
    }
    const totals = data<{
      openingPaise: number;
      debitPaise: number;
      creditPaise: number;
      closingPaise: number;
    }>(await call(app, 'GET', `/ledger/totals?${q}`, { user: maker }));
    expect(totals.closingPaise).toBe(running);
    expect(totals.openingPaise + totals.debitPaise - totals.creditPaise).toBe(totals.closingPaise);
  });

  it('locks months in order; only the Managing Director reopens the last one', async () => {
    await posted(100, { entryDate: '2026-08-31' });
    await posted(100, { entryDate: '2026-09-30' });
    const months = async () =>
      new Map(
        data<Month[]>(await call(app, 'GET', '/periods', { user: maker })).map((m) => [
          m.period,
          m,
        ]),
      );
    const lock = async (period: string, user = maker) =>
      call(app, 'POST', `/periods/${period}/lock`, {
        user,
        payload: { expectedVersion: (await months()).get(period)?.version ?? 0 },
      });

    const skipped = await lock('2026-09');
    expect([skipped.statusCode, reasonOf(skipped)]).toEqual([409, 'EARLIER_MONTH_OPEN']);
    const running = await lock(istDay().slice(0, 7));
    expect([running.statusCode, reasonOf(running)]).toEqual([409, 'MONTH_NOT_OVER']);
    const waiting = data<Voucher>(await make(maker, 100, { entryDate: '2026-08-15' }));
    expect(reasonOf(await lock('2026-08'))).toBe('PENDING_VOUCHERS');
    // Locking and posting at the same moment: the entry is either in the locked month or refused.
    const [a, l] = await Promise.all([approve(checker, waiting), lock('2026-08')]);
    if (l.statusCode !== 200) {
      expect(a.statusCode).toBe(200);
      expect((await lock('2026-08')).statusCode).toBe(200);
    }
    expect((await lock('2026-09')).statusCode).toBe(200);

    // Also a month that never had an entry, when a later one is locked.
    for (const entryDate of ['2026-09-10', '2026-07-10'])
      expect(reasonOf(await make(maker, 100, { entryDate }))).toBe('MONTH_LOCKED');
    const day = '2026-07-10';
    await expect(
      sql(`INSERT INTO "acc_journals" ("id", "journalNo", "entryDate", "period", "sourceType", "sourceKey", "narration", "totalPaise")
           VALUES (gen_random_uuid(), 'X-${randomUUID().slice(0, 8)}', '${day}', '2026-07', 'MANUAL', '${randomUUID()}', 'x', 1)`),
    ).rejects.toThrow(/is locked/);

    const ask = (period: string) =>
      call(app, 'POST', '/reopen-requests', {
        user: maker,
        payload: { period, reason: 'A supplier bill was missing' },
      });
    expect(reasonOf(await ask('2026-08'))).toBe('LATER_MONTH_LOCKED');
    const request = data<{ id: string; version: number }>(await ask('2026-09'));
    expect(reasonOf(await ask('2026-09'))).toBe('ALREADY_EXISTS');
    const decide = (user: string) =>
      call(app, 'POST', `/reopen-requests/${request.id}/approve`, {
        user,
        payload: { expectedVersion: request.version },
      });
    const boss = await decide(superAdmin());
    expect([boss.statusCode, reasonOf(boss)]).toEqual([403, 'MD_ONLY']);
    expect((await decide(checker)).statusCode).toBe(403);
    expect((await decide(md)).statusCode).toBe(200);
    expect((await months()).get('2026-09')?.status).toBe('OPEN');
    expect((await months()).get('2026-08')?.canReopen).toBe(true);
  });

  it('opening balances: one set, at the start date, withdrawn by a second person', async () => {
    // Opens the months again that the test above locked.
    expect((await rebuild()).statusCode).toBe(200);
    const settings = async () =>
      data<{ version: number; booksStartDate: string | null }>(
        await call(app, 'GET', '/settings', { user: maker }),
      );
    const start = async (booksStartDate: string | null) =>
      call(app, 'PATCH', '/settings', {
        user: maker,
        payload: {
          expectedVersion: (await settings()).version,
          booksStartDate,
          reason: 'Start of the books',
        },
      });
    expect((await start('2027-04-02')).statusCode).toBe(422);

    const opening = (debit: string) =>
      make(
        maker,
        1_000_000,
        { kind: 'OPENING', narration: 'Opening balances' },
        debit,
        'SHARE_CAPITAL',
      );
    expect((await start('2099-04-01')).statusCode).toBe(200);
    expect(reasonOf(await opening('BANK'))).toBe('BOOKS_NOT_STARTED');
    const day = '2026-04-01';
    expect((await start(day)).statusCode).toBe(200);
    expect((await opening('RENT')).body).toContain('begin at zero');
    // The books start with these balances: what was in them before that day is gone, the rest stays.
    await posted(500, { entryDate: '2026-03-31' }, 'BANK', 'SHARE_CAPITAL');
    const bank = await balanceOf('BANK');
    const before = data<{ openingPaise: number }>(
      await call(app, 'GET', `/ledger/totals?accountId=${acc('BANK')}&from=${day}`, {
        user: maker,
      }),
    ).openingPaise;
    expect(before).not.toBe(0);
    const ob = data<Voucher>(await opening('BANK'));
    expect(reasonOf(await opening('BANK'))).toBe('ALREADY_EXISTS');
    expect(reasonOf(await start('2026-05-01'))).toBe('OPENING_EXISTS');
    const done = data<Voucher>(await approve(checker, ob));
    expect(done).toMatchObject({ status: 'APPROVED', lineCount: 2 });
    expect(await balanceOf('BANK')).toBe(bank - before + 1_000_000);
    expect(reasonOf(await make(maker, 100, { entryDate: '2026-03-31' }))).toBe(
      'BEFORE_BOOKS_START',
    );

    const withdraw = (user: string) =>
      call(app, 'POST', `/vouchers/${ob.id}/withdraw`, {
        user,
        payload: { expectedVersion: done.version, note: 'Wrong amounts' },
      });
    expect(reasonOf(await withdraw(maker))).toBe('SAME_PERSON');
    const out = await withdraw(checker);
    expect([out.statusCode, data<Voucher>(out).status]).toEqual([200, 'CANCELLED']);
    expect(await balanceOf('BANK')).toBe(bank);
    expect((await start(null)).statusCode).toBe(200);
  });

  it('a rebuild gives the same balances, twice, and is impossible in LIVE', async () => {
    const picture = async () => {
      await load();
      return [...accounts.values()].map((a) => [a.code, a.balancePaise]);
    };
    const before = await picture();
    for (let i = 0; i < 2; i += 1) {
      const res = await rebuild();
      expect(res.statusCode, res.body).toBe(200);
      expect(await picture()).toEqual(before);
    }
    expect(
      data<Summary>(await call(app, 'GET', '/summary', { user: maker })).lockedThrough,
    ).toBeNull();

    // LIVE is one-way, so it is only tried inside a transaction that is rolled back.
    const live = (then: string) =>
      app.diContainer.cradle.db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `UPDATE "acc_settings" SET "ledgerMode" = 'LIVE', "booksStartDate" = '2026-04-01'`,
        );
        await tx.$executeRawUnsafe(`SET LOCAL acc.rebuild = 'on'`);
        await tx.$executeRawUnsafe(then);
        throw new Error('ROLLBACK');
      });
    await expect(live(`DELETE FROM "acc_journal_lines"`)).rejects.toThrow(/cannot be changed/);
    await expect(live(`UPDATE "acc_settings" SET "ledgerMode" = 'TEST'`)).rejects.toThrow(
      /cannot go back/,
    );
    await expect(live(`SELECT 1`)).rejects.toThrow(/ROLLBACK/);
  });

  it('roles: the CA reads and never writes, others need the permission', async () => {
    const ca = charteredAccountant();
    for (const path of [
      '/accounts',
      '/parties',
      '/journals',
      '/vouchers',
      '/periods',
      '/reopen-requests',
      '/settings',
      '/summary',
      '/audit',
      `/ledger?accountId=${acc('BANK')}`,
    ])
      expect((await call(app, 'GET', path, { user: ca })).statusCode, path).toBe(200);
    const id = randomUUID();
    const writes: [string, object][] = [
      ['/accounts', { code: '6999', name: 'CA account', groupName: 'Operating expenses' }],
      ['/parties', { type: 'OTHER', name: 'CA party' }],
      [`/vouchers/${id}/approve`, { expectedVersion: 0 }],
      [`/vouchers/${id}/reject`, { expectedVersion: 0, note: 'not allowed' }],
      [`/vouchers/${id}/cancel`, { expectedVersion: 0 }],
      [`/vouchers/${id}/reverse`, { reason: 'not allowed' }],
      [`/vouchers/${id}/withdraw`, { expectedVersion: 0, note: 'not allowed' }],
      ['/go-live', { expectedVersion: 0, caConfirmed: true, note: 'not allowed' }],
      ['/periods/2026-08/lock', { expectedVersion: 0 }],
      ['/reopen-requests', { period: '2026-08', reason: 'not allowed' }],
      [`/reopen-requests/${id}/approve`, { expectedVersion: 0 }],
      [`/reopen-requests/${id}/reject`, { expectedVersion: 0, note: 'not allowed' }],
      ['/rebuild', { reason: 'not allowed' }],
    ];
    for (const [path, payload] of writes) {
      const res = await call(app, 'POST', path, { user: ca, payload });
      expect([res.statusCode, reasonOf(res)], path).toEqual([403, 'CA_READ_ONLY']);
    }
    expect(reasonOf(await make(ca, 100))).toBe('CA_READ_ONLY');
    expect(
      reasonOf(
        await call(app, 'PATCH', '/settings', {
          user: ca,
          payload: { expectedVersion: 0, booksStartDate: null, reason: 'not allowed' },
        }),
      ),
    ).toBe('CA_READ_ONLY');

    const warehouse = staff(['warehouse_manager'], ['inventory.view']);
    expect((await call(app, 'GET', '/accounts', { user: warehouse })).statusCode).toBe(403);
    expect((await make(md, 100)).statusCode).toBe(403);
    expect((await call(app, 'GET', '/accounts')).statusCode).toBe(401);
  });

  it('protects the accounts the system posts to, and audits every change', async () => {
    const rent = accounts.get('RENT');
    const patch = (id: string, payload: object) =>
      call(app, 'PATCH', `/accounts/${id}`, { user: maker, payload });
    expect(
      reasonOf(
        await patch(rent?.id ?? '', { expectedVersion: rent?.version, name: 'Office rent' }),
      ),
    ).toBe('SYSTEM_ACCOUNT');
    const wrong = await call(app, 'POST', '/accounts', {
      user: maker,
      payload: { code: '1999', name: 'Wrong heading', groupName: 'Revenue' },
    });
    expect(wrong.statusCode).toBe(422);

    const code = String(60_000 + Math.floor(Math.random() * 9_999));
    const name = `Office internet ${code}`;
    const made = data<Account>(
      await call(app, 'POST', '/accounts', {
        user: maker,
        payload: { code, name, groupName: 'Operating expenses' },
      }),
    );
    expect(made.type).toBe('EXPENSE');
    expect(
      reasonOf(
        await call(app, 'POST', '/accounts', {
          user: maker,
          payload: { code, name: 'Another', groupName: 'Operating expenses' },
        }),
      ),
    ).toBe('ACCOUNT_EXISTS');
    await load();
    const v = data<Voucher>(
      await approve(checker, data<Voucher>(await make(maker, 300, {}, code))),
    );
    expect(reasonOf(await patch(made.id, { expectedVersion: made.version, active: false }))).toBe(
      'ACCOUNT_HAS_BALANCE',
    );
    await approve(
      checker,
      data<Voucher>(
        await call(app, 'POST', `/vouchers/${v.id}/reverse`, {
          user: maker,
          payload: { reason: 'Test cleanup' },
        }),
      ),
    );
    expect(
      (await patch(made.id, { expectedVersion: made.version, active: false })).statusCode,
    ).toBe(200);
    expect((await make(maker, 300, {}, code)).body).toContain('is not in use');
    // A rebuild still posts old entries of an account that is no longer used.
    expect((await rebuild()).statusCode).toBe(200);
    const trail = data<{ action: string; actorUserId: string }[]>(
      await call(app, 'GET', `/audit?targetId=${made.id}`, { user: maker }),
    );
    expect(trail.map((r) => [r.action, r.actorUserId])).toEqual([
      ['account.update', maker],
      ['account.create', maker],
    ]);
  });

  it('answers the same Idempotency-Key with the first voucher', async () => {
    const key = randomUUID();
    const payload = {
      kind: 'MANUAL',
      narration: 'Sent twice',
      lines: [
        { accountId: acc('RENT'), debitPaise: 100 },
        { accountId: acc('BANK'), creditPaise: 100 },
      ],
    };
    const [a, b] = [
      await call(app, 'POST', '/vouchers', { user: maker, payload, key }),
      await call(app, 'POST', '/vouchers', { user: maker, payload, key }),
    ];
    expect(data<Voucher>(b).id).toBe(data<Voucher>(a).id);
    const v = data<Voucher>(a);
    expect(
      reasonOf(
        await call(app, 'POST', `/vouchers/${v.id}/cancel`, {
          user: checker,
          payload: { expectedVersion: v.version },
        }),
      ),
    ).toBe('NOT_MAKER');
    expect(
      (
        await call(app, 'POST', `/vouchers/${v.id}/cancel`, {
          user: maker,
          payload: { expectedVersion: v.version },
        })
      ).statusCode,
    ).toBe(200);
  });
});
