import type { DeliveryRates } from '@farmx/infra/delivery';
import { describe, expect, it } from 'vitest';

import {
  freightAfterCancel,
  type FreightBreakdown,
} from '../../../src/features/orders/orders.freight.js';
import { priceCart, type DeliveryContext } from '../../../src/features/pricing/index.js';
import { buyer, config, line, memberDelivery, promo } from './fixtures.js';

const W = '0193a5f2-7c1e-7b2a-9f00-0000000000w1';
/** Bike: base ₹40, ₹10/km full route, ₹30 per kg (nothing included); minimum ₹49; no fuel price. */
const rates: DeliveryRates = {
  version: 7,
  settings: {
    minFeePaise: 4_900,
    warehouseMinFeePaise: {},
    volumetricDivisor: 5_000_000,
    bulkKg: 5_000,
    defaultGrams: 1_000,
    defaultGramsByCategory: {},
    fuel: { basePaise: 9_000, stepPaise: 300, stepBp: 200, currentPaise: null },
    failedDeliveryBp: 6_000,
    handlingPaise: 3_000,
    latePenaltyPaise: 10_000,
    roadFactorBp: 13_000,
    baseDeliveryDays: 2,
    kmPerExtraDay: 100,
  },
  vehicleTypes: [
    {
      code: 'BIKE',
      name: 'Bike',
      maxGrams: 20_000,
      maxKm: 30,
      coldCapable: false,
      isCourier: false,
      warehouseIds: null,
    },
  ],
  cards: [
    {
      vehicleCode: 'BIKE',
      warehouseId: null,
      kind: 'NORMAL',
      basePaise: 4_000,
      includedGrams: 0,
      perKmPaise: 1_000,
      routeShareBp: 10_000,
      perExtraKgPaise: 3_000,
      distanceBands: [],
    },
  ],
  courier: [],
  bulk: [],
  costs: [
    {
      vehicleCode: 'BIKE',
      warehouseId: null,
      perKmPaise: 300,
      driverPaise: 60_000,
      helperPaise: 0,
      tollsPaise: 0,
      routeKm: 80,
      drops: 20,
    },
  ],
};
const ctx = (o: Partial<DeliveryContext> = {}): DeliveryContext => ({
  rates,
  warehouseId: W,
  stateCode: '37',
  km: 10,
  outOfRoutePaise: 0,
  deliveryDays: 2,
  estimated: false,
  bulkBuyer: false,
  ...o,
});
const run = (over: Partial<Parameters<typeof priceCart>[0]> = {}) =>
  priceCart({
    lines: [
      line({
        unitPrice: 10_000,
        qty: 2,
        gstRate: 0,
        shipping: { grams: 1_000, lengthMm: null, widthMm: null, heightMm: null },
      }),
    ],
    promotions: [],
    buyer: buyer(),
    config,
    couponCode: null,
    applyBundleIds: [],
    delivery: ctx(),
    ...over,
  });

describe('D-80 fee engine in the waterfall', () => {
  it('prices freight from the lane + card, with 18 % GST on the fee', () => {
    const r = run();
    // ₹40 + 10 km × ₹10 + 2 kg × ₹30 = ₹200
    expect(r.invoice.freight).toBe(20_000);
    expect(r.invoice.freightGst).toBe(3_600);
    expect(r.invoice.delivery).toMatchObject({
      rateVersion: 7,
      status: 'OK',
      vehicleCode: 'BIKE',
      fullFeePaise: 20_000,
      payablePaise: 20_000,
      benefit: null,
    });
    expect(r.invoice.finalPayable).toBe(20_000 + 20_000 + 3_600);
    expect(JSON.stringify(r)).not.toMatch(/costPaise|driverPaise/);
  });

  it('no context → the env rule (unchanged behaviour)', () => {
    const r = run({ delivery: null });
    expect(r.invoice.freight).toBe(0);
    expect(r.invoice.delivery).toBeUndefined();
  });

  it('a partial benefit that leaves less than the minimum is raised to ₹49; free stays ₹0', () => {
    const flat = promo({
      kind: 'SHIPPING',
      benefitType: 'FLAT',
      flatAmount: 18_000,
      isAutoApply: true,
    });
    const r = run({ promotions: [flat] });
    expect(r.invoice.freightTaxable).toBe(4_900);
    expect(r.invoice.delivery?.benefit).toMatchObject({ source: 'PROMOTION', savingPaise: 15_100 });
    const free = promo({ kind: 'SHIPPING', benefitType: 'FREE_SHIPPING', isAutoApply: true });
    expect(run({ promotions: [free] }).invoice.freightTaxable).toBe(0);
  });

  it('member waiver vs promo: the larger saving wins, a tie goes to the admin promotion', () => {
    const membership = {
      tierCode: 'GOLD',
      programVersion: 1,
      discountBp: 0,
      freeFreight: memberDelivery(),
    };
    const member = run({ membership });
    expect(member.invoice.delivery?.benefit?.source).toBe('MEMBERSHIP');
    expect(member.invoice.membership?.freightDiscount).toBe(20_000);
    const free = promo({ kind: 'SHIPPING', benefitType: 'FREE_SHIPPING', isAutoApply: true });
    const tie = run({ membership, promotions: [free] });
    expect(tie.invoice.delivery?.benefit?.source).toBe('PROMOTION');
    expect(tie.invoice.freightTaxable).toBe(0);
  });

  // ── Phase 4: free-delivery controls ──
  /** Same card, but the vehicle takes 100 kg and 100 km, so only the offer's limits decide. */
  const wide = (o: Partial<DeliveryContext> = {}) =>
    ctx({
      rates: {
        ...rates,
        vehicleTypes: [
          { ...rates.vehicleTypes[0]!, maxGrams: 100_000, maxKm: 100, coldCapable: true },
        ],
        cards: [
          ...rates.cards,
          {
            ...rates.cards[0]!,
            kind: 'COLD',
            basePaise: 49_500,
            perKmPaise: 0,
            perExtraKgPaise: 0,
          },
        ],
      },
      ...o,
    });
  const goods = (rupees: number, kg: number, over: object = {}) =>
    line({
      unitPrice: rupees * 100,
      qty: 1,
      gstRate: 0,
      shipping: { grams: kg * 1_000, lengthMm: null, widthMm: null, heightMm: null },
      ...over,
    });
  const free = (over: object = {}) =>
    promo({
      kind: 'SHIPPING',
      benefitType: 'FREE_SHIPPING',
      isAutoApply: true,
      minOrderAmount: 299_900,
      shipMaxWeightGrams: 25_000,
      shipMaxDistanceKm: 50,
      shipIncludeCold: false,
      ...over,
    });
  const pays = (lines: ReturnType<typeof line>[], p = free(), d = wide()) =>
    run({ lines, promotions: [p], delivery: d }).invoice.freightTaxable;

  it('free delivery at ₹2,999, not at ₹2,998; up to 25 kg and 50 km; never with cold items', () => {
    expect(pays([goods(2_999, 5)])).toBe(0);
    expect(pays([goods(2_998, 5)])).toBeGreaterThan(0);
    expect(pays([goods(2_999, 25)])).toBe(0);
    expect(pays([goods(2_999, 25.001)])).toBeGreaterThan(0);
    expect(pays([goods(2_999, 5)], free(), wide({ km: 50 }))).toBe(0);
    expect(pays([goods(2_999, 5)], free(), wide({ km: 50.1 }))).toBeGreaterThan(0);
    const cold = goods(1_200, 0.3, { temperatureClass: 'CC_REF' });
    // PDF: normal part + cold part, both paid (the rule does not cover half an order).
    expect(pays([goods(2_999, 5), cold])).toBe(
      run({ lines: [goods(2_999, 5), cold], delivery: wide() }).invoice.freight,
    );
    expect(pays([goods(2_999, 5), cold], free({ shipIncludeCold: true }))).toBe(0);
  });

  it('with the engine off a km or kg limit cannot be checked, so the offer does not apply', () => {
    const cold = [goods(5_000, 1, { temperatureClass: 'CC_REF' })];
    const off = (p: ReturnType<typeof free>) =>
      run({ lines: cold, promotions: [p], delivery: null }).invoice.freightDiscount;
    expect(off(free({ shipIncludeCold: true }))).toBe(0);
    const noLimits = { shipIncludeCold: true, shipMaxWeightGrams: null, shipMaxDistanceKm: null };
    expect(off(free(noLimits))).toBe(49_500);
  });

  it('a percentage off delivery stops at its cap; the budget left must cover the saving', () => {
    const half = (over: object = {}) =>
      free({ benefitType: 'PERCENTAGE', percentage: 5_000, maxDiscountAmount: 50_000, ...over });
    const cart = [goods(3_000, 5)];
    const full = run({ lines: cart, delivery: wide() }).invoice.freight; // 40 + 100 + 150 = ₹290
    expect(full).toBe(29_000);
    expect(pays(cart, half())).toBe(14_500);
    expect(pays(cart, half({ maxDiscountAmount: 10_000 }))).toBe(19_000);
    expect(pays(cart, half({ deliveryBudgetLeft: 14_500 }))).toBe(14_500);
    expect(pays(cart, half({ deliveryBudgetLeft: 14_499 }))).toBe(29_000);
  });

  it('a coupon with free delivery respects its limits and says why', () => {
    const coupon = promo({
      kind: 'ORDER_COUPON',
      benefitType: 'FREE_SHIPPING',
      code: 'SHIPFREE',
      freeShipping: true,
      shipMaxWeightGrams: 25_000,
    });
    const on = (kg: number) =>
      run({
        lines: [goods(3_000, kg)],
        promotions: [coupon],
        couponCode: 'SHIPFREE',
        delivery: wide(),
      });
    expect(on(10).invoice.freightTaxable).toBe(0);
    expect(on(30).invoice.freightTaxable).toBeGreaterThan(0);
    expect(on(30).couponStatus).toMatchObject({
      applied: false,
      reasonCode: 'NOT_APPLICABLE',
      message: 'Valid for orders up to 25 kg.',
    });
  });

  it('freeDeliveryGap: "add ₹799 more", hidden when free, too heavy, cold or out of budget', () => {
    const gap = (lines: ReturnType<typeof line>[], p = free()) =>
      run({ lines, promotions: [p], delivery: wide() }).freeDeliveryGap;
    expect(gap([goods(2_200, 10)])).toBe(79_900);
    expect(gap([goods(2_999, 10)])).toBeNull();
    // 20 kg for ₹2,200 → about 27 kg at ₹2,999: over the 25 kg limit, so no promise.
    expect(gap([goods(2_200, 20)])).toBeNull();
    expect(gap([goods(2_200, 1, { temperatureClass: 'CC_REF' })])).toBeNull();
    expect(gap([goods(2_200, 10)], free({ deliveryBudgetLeft: 0 }))).toBeNull();
  });

  it('two benefits that end at the same minimum fee are a tie: the admin promotion wins', () => {
    const near = promo({
      kind: 'SHIPPING',
      benefitType: 'FLAT',
      flatAmount: 16_000,
      isAutoApply: true,
    });
    const r = run({
      promotions: [near],
      membership: { tierCode: 'GOLD', programVersion: 1, discountBp: 0, freeFreight: null },
    });
    expect(r.invoice.freightTaxable).toBe(4_900);
    expect(r.invoice.delivery?.benefit?.source).toBe('PROMOTION');
  });

  // ── Phase 6: membership delivery benefit (PDF p.12–13) ──
  const tier = (over: Parameters<typeof memberDelivery>[0]) => ({
    tierCode: 'PLUS',
    programVersion: 1,
    discountBp: 0,
    freeFreight: memberDelivery(over),
  });
  const saver = { mode: 'PERCENT', percentBp: 5_000, maxGrams: 50_000 } as const;
  const plus = {
    minOrder: 99_900,
    maxGrams: 50_000,
    coldBp: 2_500,
    left: 4,
    afterQuotaBp: 5_000,
  } as const;

  it('PDF split order bill: no plan 2,405.32 · 50 % tier 2,302.66 · free tier 2,200.00', () => {
    const truck = ctx({
      km: 25,
      rates: {
        ...rates,
        vehicleTypes: [{ ...rates.vehicleTypes[0]!, maxGrams: 100_000, maxKm: 100 }],
        cards: [
          {
            ...rates.cards[0]!,
            basePaise: 10_000,
            includedGrams: 10_000,
            perKmPaise: 200,
            perExtraKgPaise: 300,
          },
        ],
      },
    });
    const bill = (over?: Parameters<typeof memberDelivery>[0]) =>
      run({
        lines: [goods(2_200, 17.91)],
        delivery: truck,
        ...(over === undefined ? {} : { membership: tier(over) }),
      }).invoice;
    expect(bill()).toMatchObject({ freight: 17_400, freightGst: 3_132, finalPayable: 240_532 });
    expect(bill(saver)).toMatchObject({
      freightDiscount: 8_700,
      freightGst: 1_566,
      finalPayable: 230_266,
    });
    expect(bill(plus)).toMatchObject({
      freightDiscount: 17_400,
      freightGst: 0,
      finalPayable: 220_000,
    });
  });

  it('4th and 5th delivery of the month: the last free one counts, the next is 50 % and does not', () => {
    const order = (left: number) =>
      run({
        lines: [goods(1_000, 5)],
        delivery: wide(),
        membership: tier({ ...plus, left }),
      }).invoice;
    expect(order(1)).toMatchObject({ freightTaxable: 0, membership: { deliveriesLeft: 0 } });
    expect(order(0)).toMatchObject({
      freight: 29_000,
      freightTaxable: 14_500,
      membership: { deliveriesLeft: null },
    });
  });

  it('the admin rule and a member delivery both free: no member delivery is used', () => {
    const r = run({
      lines: [goods(3_000, 5)],
      delivery: wide(),
      promotions: [free()],
      membership: tier(plus),
    }).invoice;
    expect(r.freightTaxable).toBe(0);
    expect(r.delivery?.benefit?.source).toBe('PROMOTION');
    expect(r.membership).toBeNull();
  });

  it('limits: below the minimum order or over 50 kg the member pays in full', () => {
    const paid = (rupees: number, kg: number) =>
      run({ lines: [goods(rupees, kg)], delivery: wide(), membership: tier(plus) }).invoice
        .freightTaxable;
    expect(paid(999, 50)).toBe(0);
    expect(paid(998, 50)).toBeGreaterThan(0);
    expect(paid(999, 50.001)).toBeGreaterThan(0);
  });

  it('cold part: paid in full by default, 25 % off when the tier says so', () => {
    const cold = goods(1_200, 0.3, { temperatureClass: 'CC_REF' });
    const inv = (lines: ReturnType<typeof line>[], o: Parameters<typeof memberDelivery>[0]) =>
      run({ lines, delivery: wide(), membership: tier(o) }).invoice;
    // ₹290 normal + ₹495 cold.
    expect(inv([goods(1_000, 5), cold], {}).freightTaxable).toBe(49_500);
    expect(inv([goods(1_000, 5), cold], plus)).toMatchObject({
      freightTaxable: 37_125,
      membership: { deliveriesLeft: 3 },
    });
    // Cold only: nothing normal was given free, so no monthly delivery is used.
    expect(inv([cold], plus)).toMatchObject({
      freightTaxable: 37_125,
      membership: { deliveriesLeft: null },
    });
  });

  it('fixed member fee; 50 % of an ₹80 fee is charged at the ₹49 minimum', () => {
    const member = (km: number, o: Parameters<typeof memberDelivery>[0]) =>
      run({ lines: [goods(100, 1)], delivery: ctx({ km }), membership: tier(o) }).invoice
        .freightTaxable;
    expect(member(10, { mode: 'FIXED_FEE', feePaise: 6_000 })).toBe(6_000);
    expect(member(1, saver)).toBe(4_900); // 40 + 10 + 30 = ₹80
  });

  it('freeDeliveryGap also offers the member minimum, whichever is closer', () => {
    const gap = (rupees: number, left: number) =>
      run({
        lines: [goods(rupees, 5)],
        delivery: wide(),
        promotions: [free()],
        membership: tier({ ...plus, left }),
      }).freeDeliveryGap;
    expect(gap(800, 4)).toBe(19_900);
    expect(gap(2_500, 0)).toBe(49_900);
  });

  it('too heavy for every vehicle → QUOTE_REQUIRED, fee 0 (checkout refuses it)', () => {
    const r = run({
      lines: [
        line({
          unitPrice: 10_000,
          qty: 30,
          gstRate: 0,
          shipping: { grams: 1_000, lengthMm: null, widthMm: null, heightMm: null },
        }),
      ],
    });
    expect(r.invoice.delivery?.status).toBe('QUOTE_REQUIRED');
    expect(r.invoice.freight).toBe(0);
  });

  it('interState follows the delivery address state, not the farm', () => {
    const r = run({ buyer: buyer({ stateCode: '37', deliveryStateCode: 'TS' }) });
    expect(r.invoice.interState).toBe(true);
    expect(r.invoice.freightGst).toBe(3_600); // IGST = 2 × round(t × r ÷ 2): same total as CGST + SGST
  });

  it('P7: a fee warehouse in the buyer state → CGST + SGST, same total as from another state', () => {
    const to = { buyer: buyer({ stateCode: '37', deliveryStateCode: 'TS' }) };
    const depot = run({ ...to, delivery: ctx({ stateCode: '36' }) });
    const central = run({ ...to, delivery: ctx() });
    expect(depot.invoice.interState).toBe(false);
    expect(central.invoice.interState).toBe(true);
    expect(depot.invoice.finalPayable).toBe(central.invoice.finalPayable);
  });
});

describe('D-80 partial cancel: the fee on the kept units', () => {
  const quoted = run().invoice.delivery!;
  const b: FreightBreakdown = {
    ...quoted,
    sac: '996511',
    gstRateBp: 1_800,
    interState: false,
    bulkBuyer: false,
    lines: [
      {
        lineNo: 1,
        variantId: 'v',
        qty: 2,
        grams: 1_000,
        lengthMm: null,
        widthMm: null,
        heightMm: null,
        cold: false,
        rootCategoryId: null,
      },
    ],
    shipments: [],
  };

  it("reprices with the order's own rates: 2 kg ₹200 → 1 kg ₹170, refund ₹30 + GST", () => {
    const cut = freightAfterCancel(rates, b, new Map([[1, 1]]));
    expect(cut).toMatchObject({
      fullFeePaise: 17_000,
      billed: { taxablePaise: 17_000, cgstPaise: 1_530, sgstPaise: 1_530, igstPaise: 0 },
    });
    expect(cut?.refundPaise).toBe(3_000 + 540);
    // A second cancel starts from what is billed now.
    const again = freightAfterCancel(rates, { ...b, billed: cut!.billed }, new Map([[1, 1]]));
    expect(again?.refundPaise).toBe(0);
  });

  it('free delivery stays free (nothing to refund); nothing kept → null', () => {
    const free = {
      ...b,
      benefit: { source: 'PROMOTION' as const, ref: 'p', savingPaise: 20_000 },
      payablePaise: 0,
    };
    expect(freightAfterCancel(rates, free, new Map([[1, 1]]))?.refundPaise).toBe(0);
    expect(freightAfterCancel(rates, b, new Map([[1, 0]]))).toBeNull();
  });
});
