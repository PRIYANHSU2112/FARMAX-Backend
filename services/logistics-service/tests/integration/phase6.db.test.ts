import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Manifest } from '../../src/adapters/warehouse-client.js';
import {
  DB_URL,
  buildTestApp,
  call,
  data,
  deliver,
  driverLogin,
  driverSnapshot,
  payments,
  reasonOf,
  staff,
  warehouse,
} from './harness.js';

/** D-67 Phase 6: rate cards, daily statements (build → settle → approve), payouts, bank, TDS. */
describe.skipIf(DB_URL === undefined)('logistics-service Phase 6 against Postgres', () => {
  let app: FastifyInstance;
  const W = randomUUID();
  const MONEY = [
    'logistics.fare_rate_manage',
    'logistics.statements_view',
    'logistics.statements_approve',
    'logistics.bank_change_approve',
    'logistics.payout_release',
    'drivers.view',
  ];
  let finance: string;
  let approver: string;
  const rcpt = () => `r${randomUUID().replaceAll('-', '')}.sig`;
  const today = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  const yesterday = () =>
    new Date(Date.now() + 5.5 * 3_600_000 - 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    app = await buildTestApp();
    finance = staff(MONEY);
    approver = staff(MONEY);
  });
  afterAll(() => app.close());
  const db = () => app.diContainer.resolve('db');
  const svc = () => app.diContainer.resolve('statementsService');

  const card = (warehouseId: string, o: Record<string, unknown> = {}) =>
    call(app, 'POST', '/admin/logistics/rate-cards', finance, {
      name: 'IT partner card',
      warehouseId,
      basePerTripPaise: 25_000,
      perKmPaise: 1_400,
      perStopPaise: 3_000,
      perFailedStopPaise: 1_500,
      assetLossPaise: 150_000,
      effectiveFrom: yesterday(),
      ...o,
    });

  /**
   * One worked day of a new driver: shift (odometer 1000 → 1125), one trip of 42.37 GPS km with two
   * delivered stops (one after a failed first attempt), end of shift, trip COMPLETED.
   */
  const workDay = async (
    warehouseId = W,
    /** D-80 P8: arrival / end times per finished stop. */
    waited: (status: string) => object = () => ({}),
  ) => {
    const vehicleId = randomUUID();
    await deliver(app, 'dispatch.vehicle_changed.v1', {
      vehicleId,
      regNo: `AP39M${String(Math.floor(Math.random() * 90_000) + 10_000)}`,
      warehouseId,
      carrierId: null,
      vehicleClass: 'LCV',
      refrigerated: false,
      status: 'ACTIVE',
      version: 0,
    });
    await db().lgxVehicleCompliance.update({ where: { vehicleId }, data: { eligible: true } });
    const userId = driverLogin();
    const driverId = randomUUID();
    await deliver(app, 'dispatch.driver_changed.v1', {
      ...driverSnapshot({ driverId, userId, warehouseId }),
      defaultVehicleId: vehicleId,
    });
    await db().lgxDriverProfile.update({
      where: { driverId },
      data: {
        eligible: true,
        coldEligible: true,
        eligibilityReasons: [],
        locationConsentVersion: 1,
      },
    });
    const started = await call(app, 'POST', '/driver-app/shifts', userId, {
      vehicleId,
      odometerKm: 1000,
      odometerPhotoReceipt: rcpt(),
      answers: [
        ...['tyres', 'brakes', 'lights', 'documents', 'cargo_clean'].map((key) => ({
          key,
          ok: true,
        })),
        { key: 'fuel_pct', ok: true, value: 60 },
      ],
      lat: 16.75,
      lng: 81.68,
    });
    expect(started.statusCode, started.body).toBe(201);
    const tripId = randomUUID();
    const [s1, s2] = [randomUUID(), randomUUID()];
    const trip = {
      tripId,
      tripNo: `TRP-${tripId.slice(0, 6)}`,
      warehouseId,
      type: 'STANDARD',
      status: 'DEPARTED',
      driverId,
      vehicleId,
      assignmentVersion: 1,
      changes: ['STATUS'],
      shipmentIds: [s1, s2],
      plannedDepartAt: null,
      departedAt: new Date().toISOString(),
      completedAt: null,
      version: 1,
    };
    await deliver(app, 'dispatch.trip_changed.v1', trip);
    warehouse.manifests.set(tripId, manifestOf(tripId, warehouseId, [s1, s2]));
    warehouse.distances.set(tripId, { gpsKm: 42.37, largestGapMin: 4, points: 300 });
    for (const [shipmentId, attemptNo, status] of [
      [s1, 1, 'DELIVERED'],
      [s2, 1, 'FAILED'],
      [s2, 2, 'DELIVERED'],
    ] as const)
      await db().lgxStopVisit.create({
        data: {
          tripId,
          shipmentId,
          attemptNo,
          driverId,
          warehouseId,
          status,
          ...waited(status),
        },
      });
    const ended = await call(app, 'POST', '/driver-app/shifts/current/end', userId, {
      odometerKm: 1125,
      odometerPhotoReceipt: rcpt(),
      lat: 16.75,
      lng: 81.68,
    });
    expect(ended.statusCode, ended.body).toBe(200);
    await deliver(app, 'dispatch.trip_changed.v1', {
      ...trip,
      status: 'COMPLETED',
      completedAt: new Date().toISOString(),
      version: 2,
    });
    const st = await db().lgxEarningStatement.findFirstOrThrow({ where: { driverId } });
    return { userId, driverId, tripId, statementId: st.id };
  };

  /** Settle now (the 6 h window is moved into the past). */
  const settle = async (statementId: string) => {
    await db().lgxEarningStatement.update({
      where: { id: statementId },
      data: { settleAfter: new Date(Date.now() - 60_000) },
    });
    await svc().settleDue();
    return db().lgxEarningStatement.findUniqueOrThrow({ where: { id: statementId } });
  };

  const bank = (
    userId: string,
    accountName: string,
    accountNumber = '123456789012',
    passbook = true,
  ) =>
    call(app, 'PUT', '/driver-app/bank', userId, {
      accountType: 'BANK_ACCOUNT',
      accountName,
      ifsc: 'SBIN0001234',
      accountNumber,
      confirmAccountNumber: accountNumber,
      ...(passbook ? { passbookReceipt: rcpt() } : {}),
    });
  /** `earnings.payoutMode` (missing keys of a saved value fall back to the defaults). */
  const payoutMode = (mode: 'MANUAL' | 'RAZORPAYX') =>
    db().lgxSetting.upsert({
      where: { key: 'earnings' },
      create: { key: 'earnings', value: { payoutMode: mode } },
      update: { value: { payoutMode: mode } },
    });
  const approvedDay = async () => {
    const day = await workDay();
    await settle(day.statementId);
    await call(app, 'POST', '/admin/logistics/statements/approve', approver, {
      statementIds: [day.statementId],
    });
    return day;
  };

  it('D-80 P8: waiting over the free minutes is paid by the hour on the statement', async () => {
    const warehouseId = randomUUID();
    expect(
      (await card(warehouseId, { waitingFreeMin: 15, waitingPerHourPaise: 12_000 })).statusCode,
    ).toBe(201);
    const end = Date.now();
    const arrivedAt = new Date(end - 45 * 60_000);
    const day = await workDay(warehouseId, (status) =>
      status === 'DELIVERED'
        ? { arrivedAt, occurredAt: new Date(end) }
        : { arrivedAt: new Date(end - 10 * 60_000), failedAt: new Date(end) },
    );
    const st = await db().lgxEarningStatement.findUniqueOrThrow({ where: { id: day.statementId } });
    // Two delivered stops of 45 min (30 over), one failed of 10 min (free): 60 min × ₹120.
    expect(st.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'WAITING', qty: 60, amountPaise: 12_000 }),
      ]),
    );
    expect(st.grossPaise).toBe(91_860 + 12_000);
  });

  it('rate cards; a day becomes a DRAFT at shift end, settles, is adjusted, and approved once by another person (x10)', async () => {
    expect((await card(W)).statusCode).toBe(201);
    expect(reasonOf(await card(W))).toBe('RATE_CARD_OVERLAP');
    expect(reasonOf(await card(W, { effectiveFrom: today(), effectiveUntil: yesterday() }))).toBe(
      'INVALID_RANGE',
    );

    const day = await workDay();
    const wallet = data<{ today: { status: string; calculating: boolean; payablePaise: number } }>(
      await call(app, 'GET', '/driver-app/wallet', day.userId),
    );
    // 25,000 base + 42.4 km × 1,400 + 2 deliveries × 3,000 + 1 attempt × 1,500
    expect(wallet.today).toMatchObject({
      status: 'DRAFT',
      calculating: true,
      payablePaise: 91_860,
    });
    const draft = data<{ lines: { type: string; amountPaise: number }[]; km: { paid: number } }>(
      await call(app, 'GET', `/driver-app/wallet/statements/${day.statementId}`, day.userId),
    );
    expect(draft.lines.map((l) => [l.type, l.amountPaise])).toEqual([
      ['BASE', 25_000],
      ['KM', 59_360],
      ['STOPS', 6_000],
      ['FAILED', 1_500],
    ]);
    expect(draft.km.paid).toBe(42.4);

    const st = await settle(day.statementId);
    expect(st).toMatchObject({ status: 'AWAITING_APPROVAL', payablePaise: 91_860, tdsPaise: 0 });
    const url = `/admin/logistics/statements/${day.statementId}`;
    expect(
      data<{ payablePaise: number }>(
        await call(app, 'POST', `${url}/adjustments`, finance, {
          amountPaise: 20_000,
          reason: 'Night delivery incentive',
        }),
      ).payablePaise,
    ).toBe(111_860);
    const approve = (who: string) =>
      call(app, 'POST', '/admin/logistics/statements/approve', who, {
        statementIds: [day.statementId],
      });
    expect(reasonOf(await approve(finance))).toBe('SAME_PERSON');
    const res = await Promise.all(Array.from({ length: 10 }, () => approve(approver)));
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(res.filter((r) => reasonOf(r) === 'INVALID_STATE')).toHaveLength(9);
    expect(
      await db().lgxEarningStatement.findUniqueOrThrow({ where: { id: day.statementId } }),
    ).toMatchObject({
      status: 'APPROVED',
      approvedBy: approver,
      payablePaise: 111_860,
    });
    const panel = staff([], { [W]: ['logistics.statements_view', 'drivers.view'] });
    const list = await call(
      app,
      'GET',
      `/logistics/statements?warehouseId=${W}&from=${yesterday()}&to=${today()}`,
      panel,
    );
    expect(data<{ statementId: string }[]>(list).map((s) => s.statementId)).toContain(
      day.statementId,
    );
    expect(
      (await call(app, 'GET', `/logistics/statements?warehouseId=${W}`, panel)).statusCode,
    ).toBe(422);
    expect(
      (
        await call(
          app,
          'GET',
          `/logistics/statements?warehouseId=${randomUUID()}&from=${today()}&to=${today()}`,
          panel,
        )
      ).statusCode,
    ).toBe(403);
  });

  it('manual payouts: finance checks the passbook; the home warehouse pays and records it; never the approver; once (x10)', async () => {
    await payoutMode('MANUAL');
    const releaser = staff([], {
      [W]: ['logistics.payout_release', 'logistics.statements_view', 'drivers.view'],
    });
    const elsewhere = staff([], { [randomUUID()]: ['logistics.payout_release', 'drivers.view'] });
    const row = (id: string) => db().lgxEarningStatement.findUniqueOrThrow({ where: { id } });
    const a = await approvedDay();
    await svc().payoutDue();
    expect(await row(a.statementId)).toMatchObject({
      status: 'APPROVED',
      payoutHoldReason: 'BANK_NOT_VERIFIED',
    });

    // The driver adds the account with a passbook photo; the app never shows the full number.
    expect(reasonOf(await bank(a.userId, 'Sanaka Ramesh', '123456789012', false))).toBe(
      'PASSBOOK_REQUIRED',
    );
    const mine = data<{ change: { bankAccountId: string } }>(await bank(a.userId, 'Sanaka Ramesh'));
    expect(mine).toMatchObject({
      account: null,
      change: { status: 'VALIDATING', last4: '9012', passbookOnFile: true },
    });
    expect(JSON.stringify(mine)).not.toContain('123456789012');
    const pending = mine.change.bankAccountId;
    const stored = await db().lgxBankAccount.findUniqueOrThrow({ where: { id: pending } });
    expect(stored.fundAccountId).toBeNull();
    expect(Buffer.from(stored.payeeCipher ?? new Uint8Array()).toString('utf8')).not.toContain(
      '123456789012',
    );

    // Finance compares the passbook with the number (audited), then approves.
    const list = await call(
      app,
      'GET',
      '/admin/logistics/bank-accounts?status=VALIDATING',
      finance,
    );
    expect(list.body).not.toContain('123456789012');
    const checked = data<{ accountNumber: string | null; passbookUrl: string | null }>(
      await call(app, 'GET', `/admin/logistics/bank-accounts/${pending}`, finance),
    );
    expect(checked.accountNumber).toBe('123456789012');
    expect(checked.passbookUrl).toContain('https://signed.test/');
    expect(
      await db().lgxAuditLog.count({ where: { action: 'bank_account.viewed', targetId: pending } }),
    ).toBe(1);
    expect(
      data(
        await call(app, 'POST', `/admin/logistics/bank-accounts/${pending}/approve`, finance, {}),
      ),
    ).toMatchObject({ status: 'ACTIVE', accountNumber: null });

    // The home warehouse sees where to pay (audited); another warehouse does not.
    const payeeUrl = `/logistics/statements/${a.statementId}/payee`;
    expect((await call(app, 'GET', payeeUrl, elsewhere)).statusCode).toBe(404);
    expect(data(await call(app, 'GET', payeeUrl, releaser))).toMatchObject({
      payablePaise: 91_860,
      payee: { accountNumber: '123456789012', ifsc: 'SBIN0001234', accountName: 'Sanaka Ramesh' },
    });
    expect(
      await db().lgxAuditLog.count({
        where: { action: 'statement.payee_viewed', targetId: a.statementId },
      }),
    ).toBe(1);

    // Four eyes: the approver may not record the payment; then it is recorded once.
    const pay = {
      reference: 'sbin326120312345',
      method: 'BANK_TRANSFER',
      paidOn: today(),
      note: 'NEFT from the FarmX account',
    };
    const markPaid = (who: string, prefix = '/logistics') =>
      call(app, 'POST', `${prefix}/statements/${a.statementId}/mark-paid`, who, pay);
    expect(reasonOf(await markPaid(approver, '/admin/logistics'))).toBe('SAME_PERSON');
    const tomorrow = new Date(Date.now() + 5.5 * 3_600_000 + 86_400_000).toISOString().slice(0, 10);
    expect(
      (
        await call(app, 'POST', `/logistics/statements/${a.statementId}/mark-paid`, releaser, {
          ...pay,
          paidOn: tomorrow,
        })
      ).statusCode,
    ).toBe(422);
    const res = await Promise.all(Array.from({ length: 10 }, () => markPaid(releaser)));
    expect(res.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(res.filter((r) => reasonOf(r) === 'INVALID_STATE')).toHaveLength(9);
    expect(await row(a.statementId)).toMatchObject({
      status: 'PAID',
      utr: 'SBIN326120312345',
      releasedBy: releaser,
      payoutMethod: 'BANK_TRANSFER',
      payeeBankAccountId: pending,
      payoutHoldReason: null,
    });
    const txs = data<{ statementId: string; utr: string | null; status: string }[]>(
      await call(app, 'GET', '/driver-app/wallet/transactions', a.userId),
    );
    expect(txs.find((t) => t.statementId === a.statementId)).toMatchObject({
      status: 'PAID',
      utr: 'SBIN326120312345',
    });
    expect(payments.payouts.some((p) => p.sourceRef.includes(a.statementId))).toBe(false);

    // A pending bank change holds the release until finance approves it after 48 h.
    const b = await approvedDay();
    const first = data<{ change: { bankAccountId: string } }>(
      await bank(b.userId, 'Sanaka Ramesh'),
    );
    await call(
      app,
      'POST',
      `/admin/logistics/bank-accounts/${first.change.bankAccountId}/approve`,
      finance,
      {},
    );
    const change = data<{
      change: { bankAccountId: string; coolingUntil: string };
      payoutsHeld: string;
    }>(await bank(b.userId, 'Sanaka Ramesh', '999988887777'));
    expect(change).toMatchObject({
      change: { status: 'VALIDATING' },
      payoutsHeld: 'BANK_CHANGE_PENDING',
    });
    expect(change.change.coolingUntil).not.toBeNull();
    const payB = () =>
      call(app, 'POST', `/logistics/statements/${b.statementId}/mark-paid`, releaser, pay);
    expect(reasonOf(await payB())).toBe('BANK_CHANGE_PENDING');
    const approveChange = `/admin/logistics/bank-accounts/${change.change.bankAccountId}/approve`;
    expect(reasonOf(await call(app, 'POST', approveChange, finance, {}))).toBe('COOLING_PERIOD');
    await db().lgxBankAccount.update({
      where: { id: change.change.bankAccountId },
      data: { coolingUntil: new Date(Date.now() - 1000) },
    });
    await call(app, 'POST', approveChange, finance, {});
    expect((await payB()).statusCode).toBe(200);
    expect((await row(b.statementId)).payeeBankAccountId).toBe(change.change.bankAccountId);
  });

  it('D-84: the bank sends a payment back: reported with a proof, confirmed by someone else (Super Admin too), paid again under a new reference; the books read all of it', async () => {
    await payoutMode('MANUAL');
    const releaser = staff([], {
      [W]: ['logistics.payout_release', 'logistics.statements_view', 'drivers.view'],
    });
    const boss = staff([...MONEY], {}, ['super_admin']);
    const day = await approvedDay();
    const mine = data<{ change: { bankAccountId: string } }>(
      await bank(day.userId, 'Sanaka Ramesh'),
    );
    await call(
      app,
      'POST',
      `/admin/logistics/bank-accounts/${mine.change.bankAccountId}/approve`,
      finance,
      {},
    );
    const url = `/logistics/statements/${day.statementId}`;
    const pay = (reference: string, who = releaser) =>
      call(app, 'POST', `${url}/mark-paid`, who, {
        reference,
        method: 'BANK_TRANSFER',
        paidOn: today(),
      });
    const report = (over: object = {}, who = releaser) =>
      call(app, 'POST', `${url}/payment-returned`, who, {
        returnedOn: today(),
        reference: 'sbinr520261205',
        reason: 'Account closed, NEFT returned',
        proofReceipt: rcpt(),
        ...over,
      });
    expect(reasonOf(await report())).toBe('INVALID_STATE');
    expect((await pay('SBIN0001')).statusCode).toBe(200);

    expect((await report({ returnedOn: yesterday() })).statusCode).toBe(422);
    const sent = await Promise.all(Array.from({ length: 6 }, () => report()));
    expect(sent.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(sent.filter((r) => reasonOf(r) === 'RETURN_EXISTS')).toHaveLength(5);
    const queue = data<{ paymentId: string; statementId: string; status: string }[]>(
      await call(app, 'GET', '/admin/logistics/payment-returns?status=REQUESTED', finance),
    );
    const paymentId = queue.find((r) => r.statementId === day.statementId)?.paymentId ?? '';
    const back = `/admin/logistics/payment-returns/${paymentId}`;
    expect(data(await call(app, 'GET', back, finance))).toMatchObject({
      status: 'REQUESTED',
      utr: 'SBIN0001',
      returnReference: 'SBINR520261205',
      amountPaise: 91_860,
      proofUrl: expect.stringContaining('https://signed.test/') as string,
    });
    // Still paid until a second person confirms; the driver did get it → stays paid.
    expect(
      data(await call(app, 'POST', `${back}/reject`, finance, { reason: 'Credit seen by driver' })),
    ).toMatchObject({ status: 'REJECTED' });
    const row = () =>
      db().lgxEarningStatement.findUniqueOrThrow({ where: { id: day.statementId } });
    expect((await row()).status).toBe('PAID');

    // Reported again, by a Super Admin this time: they cannot confirm their own report.
    expect(
      (
        await call(app, 'POST', `/admin${url}/payment-returned`, boss, {
          returnedOn: today(),
          reason: 'The bank shows the money back',
          proofReceipt: rcpt(),
        })
      ).statusCode,
    ).toBe(200);
    expect(reasonOf(await call(app, 'POST', `${back}/approve`, boss, {}))).toBe('SAME_PERSON');
    const ok = await Promise.all(
      Array.from({ length: 6 }, () => call(app, 'POST', `${back}/approve`, finance, {})),
    );
    expect(ok.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await row()).toMatchObject({ status: 'APPROVED', utr: null, paidAt: null });
    const told = await db().outboxEvent.findMany({
      where: { type: 'logistics.statement_status_changed.v1' },
      orderBy: { createdAt: 'desc' },
      take: 5,
    });
    expect(told.map((e) => (e.payload as { data: { status: string } }).data.status)).toContain(
      'PAYMENT_RETURNED',
    );

    // What the books must agree with: owed again until it is paid again.
    const owed = async () =>
      data<{ driverId: string; duePaise: number }[]>(
        await app.inject({
          method: 'GET',
          url: '/internal/logistics/accounting/balances',
          headers: { 'x-internal-token': 'it-internal-token-0123456789abcdef0123456789' },
        }),
      ).find((d) => d.driverId === day.driverId)?.duePaise ?? 0;
    expect(await owed()).toBe(91_860);
    expect(reasonOf(await pay('SBIN0001'))).toBe('REFERENCE_USED');
    expect((await pay('SBIN0002')).statusCode).toBe(200);
    expect(await owed()).toBe(0);
    const detail = data<{ payments: { attempt: number; utr: string; returnStatus: string }[] }>(
      await call(app, 'GET', url, releaser),
    );
    expect(detail.payments.map((p) => [p.attempt, p.utr, p.returnStatus])).toEqual([
      [1, 'SBIN0001', 'RETURNED'],
      [2, 'SBIN0002', null],
    ]);

    // What accounting-service reads.
    const feed = (token?: string) =>
      app.inject({
        method: 'GET',
        url: `/internal/logistics/accounting/statements?limit=500&after=${new Date(
          Date.now() - 600_000,
        ).toISOString()}_00000000-0000-0000-0000-000000000000`,
        headers: token === undefined ? {} : { 'x-internal-token': token },
      });
    expect((await feed()).statusCode).toBe(401);
    const { items } = data<{ items: { id: string }[] }>(
      await feed('it-internal-token-0123456789abcdef0123456789'),
    );
    expect(items.find((s) => s.id === day.statementId)).toMatchObject({
      status: 'PAID',
      driverId: day.driverId,
      warehouseId: W,
      earnedPaise: 91_860,
      tdsPaise: 0,
      payablePaise: 91_860,
      payments: [
        { attempt: 1, utr: 'SBIN0001', amountPaise: 91_860, returnedOn: today() },
        { attempt: 2, utr: 'SBIN0002', amountPaise: 91_860, returnedOn: null },
      ],
    });
  });

  it('D-84: nobody approves or pays their own statement, Super Admin included', async () => {
    const boss = staff([...MONEY], {}, ['super_admin']);
    const day = await workDay();
    await settle(day.statementId);
    const url = `/admin/logistics/statements/${day.statementId}`;
    await call(app, 'POST', `${url}/adjustments`, boss, {
      amountPaise: 5_000,
      reason: 'Night delivery incentive',
    });
    const approve = (who: string) =>
      call(app, 'POST', '/admin/logistics/statements/approve', who, {
        statementIds: [day.statementId],
      });
    expect(reasonOf(await approve(boss))).toBe('SAME_PERSON');
    expect((await approve(approver)).statusCode).toBe(200);
    expect(
      reasonOf(
        await call(app, 'POST', `${url}/mark-paid`, boss, {
          reference: 'SBIN0003',
          method: 'BANK_TRANSFER',
          paidOn: today(),
        }),
      ),
    ).toBe('SAME_PERSON');
  });

  it('RazorpayX payouts (setting): held without a verified bank; name mismatch fails; paid once verified; queued / failed / retried by attempt', async () => {
    await payoutMode('RAZORPAYX');
    try {
      await razorpayxFlow();
    } finally {
      await payoutMode('MANUAL');
    }
  });

  const razorpayxFlow = async () => {
    const approved = approvedDay;
    const row = (id: string) => db().lgxEarningStatement.findUniqueOrThrow({ where: { id } });
    const a = await approved();
    await svc().payoutDue();
    expect(await row(a.statementId)).toMatchObject({
      status: 'APPROVED',
      payoutHoldReason: 'BANK_NOT_VERIFIED',
    });

    expect(data(await bank(a.userId, 'Ramesh MISMATCH'))).toMatchObject({
      account: null,
      change: { status: 'FAILED', failureReason: 'NAME_MISMATCH' },
    });
    expect(data(await bank(a.userId, 'Sanaka Ramesh'))).toMatchObject({
      account: { status: 'ACTIVE', last4: '9012', bankName: 'State Bank of India' },
      payoutsHeld: null,
    });
    payments.mode = 'PROCESSED';
    await svc().payoutDue();
    expect(await row(a.statementId)).toMatchObject({
      status: 'PAID',
      utr: 'UTR0001',
      payoutAttempt: 1,
    });
    expect(
      payments.payouts.filter((p) => p.sourceRef === `lgx-stmt:${a.statementId}:1`),
    ).toHaveLength(1);

    const b = await approved();
    await bank(b.userId, 'Sanaka Ramesh');
    payments.mode = 'QUEUED';
    await svc().payoutDue();
    expect((await row(b.statementId)).status).toBe('PAYOUT_PROCESSING');
    const lowBalance = await db().lgxException.findMany({
      where: { type: 'PAYOUT_QUEUED_LOW_BALANCE', refId: b.statementId },
    });
    expect(lowBalance).toHaveLength(1);
    const payoutEvent = (attempt: number, status: string) =>
      deliver(app, 'payout.status_changed.v1', {
        payoutId: randomUUID(),
        sourceType: 'LOGISTICS_STATEMENT',
        sourceRef: `lgx-stmt:${b.statementId}:${String(attempt)}`,
        status,
        reason: 'Beneficiary bank down',
        utr: null,
        amountPaise: 91_860,
        at: new Date().toISOString(),
      });
    await payoutEvent(7, 'FAILED'); // another attempt: ignored
    expect((await row(b.statementId)).status).toBe('PAYOUT_PROCESSING');
    await payoutEvent(1, 'FAILED');
    expect(await row(b.statementId)).toMatchObject({
      status: 'PAYOUT_FAILED',
      payoutError: 'Beneficiary bank down',
    });
    expect(
      await db().lgxException.count({ where: { type: 'PAYOUT_FAILED', refId: b.statementId } }),
    ).toBe(1);
    expect(
      (
        await call(
          app,
          'POST',
          `/admin/logistics/statements/${b.statementId}/retry-payout`,
          approver,
          {},
        )
      ).statusCode,
    ).toBe(200);
    payments.mode = 'PROCESSED';
    await svc().payoutDue();
    expect(await row(b.statementId)).toMatchObject({ status: 'PAID', payoutAttempt: 2 });
    await payoutEvent(1, 'FAILED'); // late event of the first attempt
    expect((await row(b.statementId)).status).toBe('PAID');
    // The bank sends the second one back: that payment is marked, and it fails like any other.
    await payoutEvent(2, 'REVERSED');
    expect((await row(b.statementId)).status).toBe('PAYOUT_FAILED');
    expect(
      await db().lgxStatementPayment.findMany({ where: { statementId: b.statementId } }),
    ).toMatchObject([
      {
        attempt: 1,
        method: 'RAZORPAYX',
        returnStatus: 'RETURNED',
        returnReason: 'Beneficiary bank down',
      },
    ]);

    // Bank change: cooling + approval; payouts wait meanwhile.
    const change = data<{
      change: { bankAccountId: string; status: string; coolingUntil: string };
      payoutsHeld: string;
    }>(await bank(a.userId, 'Sanaka Ramesh', '999988887777'));
    expect(change).toMatchObject({
      change: { status: 'AWAITING_APPROVAL' },
      payoutsHeld: 'BANK_CHANGE_PENDING',
    });
    expect(reasonOf(await bank(a.userId, 'Sanaka Ramesh', '111122223333'))).toBe(
      'BANK_CHANGE_IN_PROGRESS',
    );
    const approveUrl = `/admin/logistics/bank-accounts/${change.change.bankAccountId}/approve`;
    expect(reasonOf(await call(app, 'POST', approveUrl, finance, {}))).toBe('COOLING_PERIOD');
    await db().lgxBankAccount.update({
      where: { id: change.change.bankAccountId },
      data: { coolingUntil: new Date(Date.now() - 1000) },
    });
    expect(data<{ status: string }>(await call(app, 'POST', approveUrl, finance, {})).status).toBe(
      'ACTIVE',
    );
    const rows = await db().lgxBankAccount.findMany({
      where: { driverId: a.driverId },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows.map((r) => r.status)).toEqual(['FAILED', 'REPLACED', 'ACTIVE']);
    expect(JSON.stringify(rows)).not.toContain('999988887777');
  };

  it('no rate card → system hold until one exists; lost shippers after settling → next statement; TDS CSV; chart', async () => {
    const W2 = randomUUID();
    const day = await workDay(W2);
    expect(await settle(day.statementId)).toMatchObject({ status: 'ON_HOLD' });
    const held = await db().lgxEarningStatement.findUniqueOrThrow({
      where: { id: day.statementId },
    });
    expect(held.holdReason).toMatch(/^NO_RATE_CARD: TRP-/);
    expect(
      reasonOf(
        await call(
          app,
          'POST',
          `/admin/logistics/statements/${day.statementId}/release`,
          finance,
          {},
        ),
      ),
    ).toBe('SYSTEM_HOLD');
    expect((await card(W2)).statusCode).toBe(201);
    await svc().settleDue();
    expect(
      (await db().lgxEarningStatement.findUniqueOrThrow({ where: { id: day.statementId } })).status,
    ).toBe('AWAITING_APPROVAL');

    await deliver(app, 'dispatch.trip_assets_reconciled.v1', {
      tripId: day.tripId,
      warehouseId: W2,
      driverId: day.driverId,
      returned: 1,
      lostAssetIds: [randomUUID()],
      confirmedAt: new Date().toISOString(),
    });
    const pending = await db().lgxStatementAdjustment.findMany({
      where: { driverId: day.driverId },
    });
    expect(pending.map((p) => [p.kind, p.amountPaise, p.statementId])).toEqual([
      ['ASSET_LOSS', -150_000, null],
    ]);
    expect(
      (await db().lgxTripView.findUniqueOrThrow({ where: { tripId: day.tripId } })).lostAssets,
    ).toBe(1);

    await call(app, 'POST', '/admin/logistics/statements/approve', approver, {
      statementIds: [day.statementId],
    });
    const csv = await call(
      app,
      'GET',
      `/admin/logistics/tds?month=${today().slice(0, 7)}`,
      finance,
    );
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body.split('\n')[0]).toContain('statementNo,date,driverId');
    expect(csv.body).toContain(held.statementNo);
    const chart = data<{ bars: unknown[] }>(
      await call(app, 'GET', '/driver-app/wallet/chart?period=WEEK', day.userId),
    );
    expect(chart.bars).toHaveLength(8);
  });
});

const manifestOf = (tripId: string, warehouseId: string, ids: string[]): Manifest => ({
  tripId,
  tripNo: 'TRP-1',
  type: 'STANDARD',
  status: 'DEPARTED',
  assignmentVersion: 1,
  driverResponse: 'ACCEPTED',
  plannedDepartAt: null,
  departedAt: new Date().toISOString(),
  etaAt: null,
  completedAt: null,
  warehouse: {
    id: warehouseId,
    code: 'TNK',
    name: 'Tanuku Depot',
    city: 'Tanuku',
    district: 'West Godavari',
    lat: 16.75,
    lng: 81.68,
  },
  vehicle: null,
  lastPosition: null,
  stops: ids.map((shipmentId, i) => ({
    seq: i + 1,
    shipmentId,
    shipmentNo: `SHP-${String(i + 1)}`,
    orderNo: null,
    status: 'DELIVERED',
    holdActive: false,
    cold: false,
    attemptNo: 1,
    units: 3,
    weightKg: 10,
    boxes: 1,
    packages: [],
    outForDeliveryAt: null,
    deliveredAt: null,
    customer: { name: 'Sita', farmName: `Farm ${String(i + 1)}` },
    address: {
      line1: null,
      village: 'Bhimadole',
      mandal: null,
      district: 'Eluru',
      pinCode: null,
      formatted: null,
      lat: 16.8 + i / 100,
      lng: 81.26,
    },
  })),
});
