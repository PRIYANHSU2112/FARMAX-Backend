import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { TitleFacts } from '../../src/adapters/warehouse-client.js';
import { type Row, S, fakeFiles, settlementFlow } from './flow.js';
import { DB_URL, FakeWarehouse, SERVICE_TOKEN, buildTestApp, call, data } from './harness.js';

/** D-84 step 4: who pays the vendor for units that came back, were lost or arrived damaged. */
describe.skipIf(DB_URL === undefined)(
  'D-84 vendor payables of returned and lost units (DB)',
  () => {
    let app: FastifyInstance;
    const wh = new FakeWarehouse();
    const { maker, cradle, term, deliver, runFor } = settlementFlow(() => app);

    beforeAll(async () => {
      app = await buildTestApp({ warehouseClient: wh, mediaFiles: fakeFiles });
    });
    afterAll(() => app.close());

    const parts = (t: TitleFacts) => cradle().settlementRepository.payableParts(t.id);
    /** The client's example: 100 units bought at ₹900 with 5% GST, on the road since dispatch. */
    const sale = async (over: Partial<TitleFacts> = {}) => {
      const vendorId = wh.newVendor();
      await term(vendorId, { basis: 'RATE', ratePaise: 90_000 });
      const t = wh.title(vendorId, {
        titleTrigger: 'DISPATCH',
        unitPricePaise: '100000',
        qty: 100,
        ...over,
      });
      return { t, whole: await deliver(t) };
    };
    /** A decision about units of a sale, as the warehouse sends it. */
    const about = (
      t: TitleFacts,
      kind: 'REVERSAL' | 'KEPT',
      qty: number,
      sourceType: string,
      borneBy: string | null = null,
    ) =>
      wh.title(t.vendorId, {
        kind,
        qty,
        sourceType,
        borneBy,
        reversesId: t.id,
        titleTrigger: t.titleTrigger,
        shipmentId: t.shipmentId,
        warehouseId: t.warehouseId,
      });
    const state = async (t: TitleFacts) =>
      (await parts(t)).map((p) => [p.part, p.qty, p.status, p.dueAt !== null]);
    const sums = async (t: TitleFacts) => {
      const rows = await parts(t);
      const sum = (k: 'grossPaise' | 'commissionPaise' | 'gstPaise' | 'amountPaise') =>
        rows.reduce((n, r) => n + r[k], 0n);
      return [
        rows.reduce((n, r) => n + r.qty, 0),
        sum('grossPaise'),
        sum('commissionPaise'),
        sum('gstPaise'),
        sum('amountPaise'),
      ];
    };
    const total = (p: {
      qty: number;
      grossPaise: bigint;
      commissionPaise: bigint;
      gstPaise: bigint;
      amountPaise: bigint;
    }) => [p.qty, p.grossPaise, p.commissionPaise, p.gstPaise, p.amountPaise];

    it('failed delivery: good and vendor-fault units close, only the units the carrier broke are paid', async () => {
      const { t, whole } = await sale();
      const good = await deliver(about(t, 'REVERSAL', 80, 'RTO'));
      const broken = await deliver(about(t, 'KEPT', 10, 'RTO', 'LOGISTICS'));
      const faulty = await deliver(about(t, 'REVERSAL', 10, 'RTO', 'VENDOR'));
      expect([good.status, good.amountPaise, faulty.status, faulty.amountPaise]).toEqual([
        'CLOSED',
        -7_560_000n,
        'CLOSED',
        -945_000n,
      ]);
      // The loss row moves no money; it tells the books what the 10 units cost.
      expect([
        broken.status,
        broken.amountPaise,
        broken.grossPaise,
        broken.gstPaise,
        broken.borneBy,
        broken.billId,
      ]).toEqual(['CLOSED', 0n, 900_000n, 45_000n, 'LOGISTICS', null]);
      expect(await state(t)).toEqual([
        [0, 80, 'CLOSED', false],
        [1, 10, 'ACCRUED', true],
        [2, 10, 'CLOSED', false],
      ]);
      expect(await sums(t)).toEqual(total(whole));
      const run = await runFor<{ netPaise: number; payableCount: number }>(t.vendorId);
      expect(run).toMatchObject({ netPaise: 900_000, payableCount: 1 });
    });

    it('short delivery: missing units wait, are paid once FarmX accepts the loss, and count as its loss', async () => {
      const { t, whole } = await sale();
      t.delivered = { qty: 90, at: new Date().toISOString() };
      // The decision is the first news of the delivery: the 90 are due first, then the 10.
      const at = new Date(Date.now() - 60_000).toISOString();
      const lost = about(t, 'KEPT', 10, 'LOSS_CASE', 'FARMX');
      lost.occurredAt = at;
      await deliver(lost);
      const rows = await parts(t);
      expect(rows.map((p) => [p.qty, p.status, p.dueAt?.toISOString()])).toEqual([
        [90, 'ACCRUED', t.delivered.at],
        [10, 'ACCRUED', at],
      ]);
      expect(await sums(t)).toEqual(total(whole));
      // Looking at the delivery again changes nothing.
      await cradle().settlementPayables.dueByTitle(t.id);
      expect(await state(t)).toEqual([
        [0, 90, 'ACCRUED', true],
        [1, 10, 'ACCRUED', true],
      ]);
      const res = await app.inject({
        method: 'GET',
        url: `/internal/settlements/loss-totals?from=${new Date(Date.now() - 3_600_000).toISOString()}&to=${new Date(Date.now() + 60_000).toISOString()}`,
        headers: { 'x-internal-token': SERVICE_TOKEN },
      });
      const totals = data<{ warehouseId: string; amountPaise: number; qty: number }[]>(res);
      expect(totals.find((x) => x.warehouseId === t.warehouseId)).toEqual({
        warehouseId: t.warehouseId,
        amountPaise: 945_000,
        qty: 10,
      });
      expect((await runFor<{ netPaise: number }>(t.vendorId)).netPaise).toBe(9_000_000);
    });

    it('"the buyer did get everything": the missing units are due, and are nobody’s loss', async () => {
      const { t } = await sale();
      t.delivered = { qty: 90, at: new Date().toISOString() };
      await cradle().settlementPayables.dueByTitle(t.id);
      await deliver(about(t, 'KEPT', 10, 'LOSS_CASE', 'BUYER'));
      expect(await state(t)).toEqual([
        [0, 90, 'ACCRUED', true],
        [1, 10, 'ACCRUED', true],
      ]);
      const { from, to } = {
        from: new Date(Date.now() - 3_600_000),
        to: new Date(Date.now() + 60_000),
      };
      const totals = await cradle().settlementPayables.lossTotals(from, to);
      expect(totals.find((x) => x.warehouseId === t.warehouseId)).toBeUndefined();
    });

    it('customer return: good units come off the next payout, damaged ones stay paid', async () => {
      const { t } = await sale();
      t.delivered = { qty: 100, at: new Date().toISOString() };
      await cradle().settlementPayables.dueByTitle(t.id);
      const good = await deliver(about(t, 'REVERSAL', 10, 'RETURN'));
      const broken = await deliver(about(t, 'KEPT', 5, 'RETURN', 'LOGISTICS'));
      expect([good.status, good.amountPaise, good.dueAt !== null]).toEqual([
        'ACCRUED',
        -945_000n,
        true,
      ]);
      expect([broken.status, broken.amountPaise, broken.grossPaise, broken.gstPaise]).toEqual([
        'CLOSED',
        0n,
        450_000n,
        22_500n,
      ]);
      expect(await state(t)).toEqual([[0, 100, 'ACCRUED', true]]);
      // 100 sold − 10 back; the 5 broken ones are not taken off, and the vendor's statement omits them.
      const run = await runFor<{ netPaise: number }>(t.vendorId);
      expect(run.netPaise).toBe(90 * 90_000);
      const ledger = await cradle().settlementRepository.ledger(
        t.vendorId,
        new Date(Date.now() - 3 * 86_400_000),
        new Date(Date.now() + 60_000),
      );
      expect(ledger.payables.map((p) => p.kind).sort()).toEqual(['REVERSAL', 'TRANSFER']);
      const list = await call(app, 'GET', `${S}/payables?vendorId=${t.vendorId}&kind=KEPT`, {
        user: maker,
      });
      expect(data<(Row & { borneBy: string })[]>(list)).toMatchObject([
        { id: broken.id, borneBy: 'LOGISTICS', status: 'CLOSED' },
      ]);
    });

    it('a decision before the sale has a price waits for it; the price then covers both', async () => {
      const vendorId = wh.newVendor();
      const t = wh.title(vendorId, {
        titleTrigger: 'DISPATCH',
        unitPricePaise: '100000',
        qty: 100,
      });
      expect((await deliver(t)).lastError).toBe('NO_TERM');
      const lost = about(t, 'KEPT', 100, 'LOSS_CASE', 'FARMX');
      expect(await deliver(lost)).toMatchObject({
        status: 'PENDING_PRICING',
        lastError: 'ORIGINAL_PENDING',
      });
      await term(vendorId, { basis: 'RATE', ratePaise: 90_000 });
      await cradle().settlementPayables.priceByTitle(t.id);
      expect(await deliver(lost)).toMatchObject({ status: 'CLOSED', grossPaise: 9_000_000n });
      expect(await state(t)).toEqual([[0, 100, 'ACCRUED', true]]);
    });

    it('more units back than are left undue: the rest is a deduction, to the paisa', async () => {
      const { t } = await sale();
      t.delivered = { qty: 90, at: new Date().toISOString() };
      await cradle().settlementPayables.dueByTitle(t.id);
      expect(await deliver(about(t, 'REVERSAL', 12, 'RTO'))).toMatchObject({
        status: 'ACCRUED',
        amountPaise: -1_134_000n,
      });
      expect((await runFor<{ netPaise: number }>(t.vendorId)).netPaise).toBe(88 * 90_000);
    });

    it('race: six decisions about one shipment at once; every unit is settled exactly once', async () => {
      for (let i = 0; i < 4; i += 1) {
        const vendorId = wh.newVendor();
        await term(vendorId, { basis: 'COMMISSION', commissionBps: 1000 });
        const t = wh.title(vendorId, {
          titleTrigger: 'DISPATCH',
          unitPricePaise: '33333',
          qty: 21,
        });
        const whole = await deliver(t);
        const decided = [
          about(t, 'REVERSAL', 1, 'RTO'),
          about(t, 'KEPT', 2, 'RTO', 'FARMX'),
          about(t, 'REVERSAL', 3, 'RTO', 'VENDOR'),
          about(t, 'KEPT', 4, 'LOSS_CASE', 'LOGISTICS'),
          about(t, 'REVERSAL', 5, 'RTO'),
          about(t, 'KEPT', 6, 'LOSS_CASE', 'FARMX'),
        ];
        // Each decision arrives twice, all at the same time.
        const rows = await Promise.all([...decided, ...decided].map((d) => deliver(d)));
        expect(new Set(rows.map((r) => r.status))).toEqual(new Set(['CLOSED']));
        const after = await parts(t);
        const units = (f: (p: (typeof after)[number]) => boolean) =>
          after.filter(f).reduce((n, p) => n + p.qty, 0);
        expect([
          units((p) => p.status === 'CLOSED'),
          units((p) => p.dueAt !== null),
          units(() => true),
        ]).toEqual([9, 12, 21]);
        expect(await sums(t)).toEqual(total(whole));
        // What closed on the sale is exactly what its reversals take back.
        const closed = after.filter((p) => p.status === 'CLOSED');
        const taken = await cradle().db.vndPayable.aggregate({
          where: { reversesTitleId: t.id, kind: 'REVERSAL' },
          _sum: { amountPaise: true, gstPaise: true },
        });
        expect(closed.reduce((n, p) => n + p.amountPaise, 0n)).toBe(
          -(taken._sum.amountPaise ?? 0n),
        );
        expect(closed.reduce((n, p) => n + p.gstPaise, 0n)).toBe(-(taken._sum.gstPaise ?? 0n));
      }
    }, 60_000);

    it('TDS taken at dispatch follows the units: closed with them, or paid with them', async () => {
      const { t } = await sale();
      await cradle().db.vndPayable.updateMany({
        where: { titleEventId: t.id },
        data: { tdsPaise: 9_001n },
      });
      const back = await deliver(about(t, 'REVERSAL', 40, 'RTO'));
      await deliver(about(t, 'KEPT', 60, 'LOSS_CASE', 'FARMX'));
      const rows = await parts(t);
      expect(rows.map((p) => [p.qty, p.tdsPaise])).toEqual([
        [40, 3_600n],
        [60, 5_401n],
      ]);
      expect(back.tdsPaise).toBe(-3_600n);
    });
  },
);
