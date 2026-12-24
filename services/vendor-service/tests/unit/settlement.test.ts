import { describe, expect, it } from 'vitest';

import { istAt, istDay } from '../../src/adapters/clock.js';
import { runCron } from '../../src/adapters/jobs.js';
import { PayeeCipher } from '../../src/adapters/payee-cipher.js';
import {
  divRound,
  fyStart,
  gstBpsOf,
  price,
  reverse,
  split,
  tdsOn,
} from '../../src/features/settlement/settlement.pricing.js';

const term = (over: object) => ({
  id: 't',
  version: 0,
  termNo: 'VT-2612-0001',
  basis: 'RATE',
  ratePaise: null,
  commissionBps: null,
  minFeePaise: null,
  gstRateBps: null,
  ...over,
});

describe('settlement pricing (paise)', () => {
  it('rounds half up and reads SKU GST %', () => {
    expect([divRound(5n, 10n), divRound(4n, 10n), divRound(15n, 10n)]).toEqual([1n, 0n, 2n]);
    expect([gstBpsOf('5.00'), gstBpsOf('12'), gstBpsOf(null)]).toEqual([500, 1200, null]);
  });

  it('RATE: rate × qty, GST at the SKU rate unless the term sets one', () => {
    expect(
      price({ qty: 10, unitPricePaise: 10000n, skuGstBps: 500 }, term({ ratePaise: 8000n })),
    ).toMatchObject({
      ok: true,
      grossPaise: 80000n,
      commissionPaise: 0n,
      gstPaise: 4000n,
      amountPaise: 84000n,
    });
    expect(
      price(
        { qty: 1, unitPricePaise: null, skuGstBps: 500 },
        term({ ratePaise: 999n, gstRateBps: 1800 }),
      ),
    ).toMatchObject({ gstPaise: 180n, amountPaise: 1179n });
    expect(price({ qty: 1, unitPricePaise: null, skuGstBps: 500 }, term({}))).toEqual({
      ok: false,
      reason: 'NO_RATE',
    });
  });

  it('D-84 offers: the vendor pays its own, never FarmX’s; nothing goes below zero', () => {
    const lot = { qty: 10, unitPricePaise: 85000n, skuGstBps: 500 };
    const off = { vendorDiscountPaise: 100000n, farmxDiscountPaise: 50000n };
    expect(price({ ...lot, ...off }, term({ ratePaise: 90000n }))).toMatchObject({
      grossPaise: 800000n,
      gstPaise: 40000n,
    });
    const share = term({ basis: 'COMMISSION', commissionBps: 1000 });
    expect(price({ ...lot, ...off }, share)).toMatchObject({
      grossPaise: 800000n,
      commissionPaise: 80000n,
    });
    expect(
      price({ ...lot, vendorDiscountPaise: 10_000_000n }, term({ ratePaise: 90000n })),
    ).toMatchObject({ grossPaise: 0n, amountPaise: 0n });
  });

  it('D-84 TDS: only what goes above the limit of the financial year, taken back on returns', () => {
    expect([fyStart('2027-03-31'), fyStart('2027-04-01')]).toEqual(['2026-04-01', '2027-04-01']);
    const rule = { bps: 10, limitPaise: 500_000_000 };
    expect(tdsOn(0n, 500_000_000n, rule)).toBe(0n);
    expect(tdsOn(490_000_000n, 20_000_000n, rule)).toBe(10_000n);
    expect(tdsOn(600_000_000n, 20_000_000n, rule)).toBe(20_000n);
    expect(tdsOn(510_000_000n, -20_000_000n, rule)).toBe(-10_000n);
  });

  it('COMMISSION: the larger of % and min fee × qty, never above gross; no price → NO_PRICE; no term → NO_TERM', () => {
    const c = term({ basis: 'COMMISSION', commissionBps: 1000, minFeePaise: 500n });
    expect(price({ qty: 10, unitPricePaise: 10000n, skuGstBps: 500 }, c)).toMatchObject({
      commissionPaise: 10000n,
      gstPaise: 4500n,
      amountPaise: 94500n,
    });
    expect(price({ qty: 10, unitPricePaise: 3000n, skuGstBps: 0 }, c)).toMatchObject({
      commissionPaise: 5000n,
      amountPaise: 25000n,
    });
    expect(
      price(
        { qty: 1, unitPricePaise: 100n, skuGstBps: 0 },
        term({ basis: 'COMMISSION', commissionBps: 0, minFeePaise: 500n }),
      ),
    ).toMatchObject({ commissionPaise: 100n, amountPaise: 0n });
    expect(price({ qty: 1, unitPricePaise: null, skuGstBps: 0 }, c)).toEqual({
      ok: false,
      reason: 'NO_PRICE',
    });
    expect(price({ qty: 1, unitPricePaise: 1n, skuGstBps: 0 }, null)).toEqual({
      ok: false,
      reason: 'NO_TERM',
    });
  });

  it('a part delivery splits the money without losing a paisa', () => {
    const p = { qty: 7, grossPaise: 233331n, commissionPaise: 23333n, gstPaise: 10500n };
    for (let qty = 1; qty < 7; qty += 1) {
      const { part, rest } = split(p, qty);
      expect(part.grossPaise + rest.grossPaise).toBe(p.grossPaise);
      expect(part.amountPaise + rest.amountPaise).toBe(
        p.grossPaise - p.commissionPaise + p.gstPaise,
      );
    }
    expect(split(p, 3).part.grossPaise).toBe(99999n);
  });

  it('REVERSAL takes back pro rata, negative', () => {
    const r = reverse(
      { qty: 10, unitPaise: 10000n, grossPaise: 100000n, commissionPaise: 10000n, gstPaise: 4500n },
      4,
    );
    expect([r.grossPaise, r.commissionPaise, r.gstPaise, r.amountPaise]).toEqual([
      -40000n,
      -4000n,
      -1800n,
      -37800n,
    ]);
  });
});

describe('vendor-service adapters', () => {
  it('runs the daily job a minute after the IST cut-off', () => {
    expect([runCron('17:00'), runCron('23:59'), runCron('09:30')]).toEqual([
      '1 17 * * *',
      '0 0 * * *',
      '31 9 * * *',
    ]);
  });

  it('IST days and cut-offs', () => {
    expect(istDay(new Date('2026-12-10T19:00:00Z'))).toBe('2026-12-11');
    expect(istAt('2026-12-11', '17:00').toISOString()).toBe('2026-12-11T11:30:00.000Z');
  });

  it('payee cipher: round trip, random IV, old keys still decrypt, tampering fails', () => {
    const k1 = Buffer.alloc(32, 1).toString('base64');
    const k2 = Buffer.alloc(32, 2).toString('base64');
    const old = new PayeeCipher(`a:${k1}`, 'a');
    const sealed = old.encrypt('123456789012');
    expect(Buffer.from(sealed.cipher).toString('latin1')).not.toContain('123456789012');
    expect(Buffer.from(old.encrypt('123456789012').cipher).equals(Buffer.from(sealed.cipher))).toBe(
      false,
    );
    const rotated = new PayeeCipher(`a:${k1},b:${k2}`, 'b');
    expect(rotated.decrypt(sealed.cipher, sealed.kid)).toBe('123456789012');
    expect(rotated.encrypt('1').kid).toBe('b');
    const bad = new Uint8Array(sealed.cipher);
    bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 1;
    expect(() => rotated.decrypt(bad, 'a')).toThrow();
    expect(() => new PayeeCipher(`a:${k1}`, 'b')).toThrow();
  });
});
