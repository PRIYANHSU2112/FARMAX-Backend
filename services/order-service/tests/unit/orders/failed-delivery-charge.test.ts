import { describe, expect, it } from 'vitest';

import { failedDeliveryCharge } from '../../../src/features/returns/returns.charge.js';

/** D-80 P8: 60 % of the fee before discounts + GST, never more than the refund. */
const order = (freight: number, o: Record<string, unknown> = {}) => ({
  freight: { toFixed: (d: number) => freight.toFixed(d) },
  freightBreakdown: {
    gstRateBp: 1_800,
    interState: false,
    sac: '996511',
    failedDeliveryBp: 6_000,
    ...o,
  },
});

describe('failedDeliveryCharge', () => {
  it('60 % of the full fee, also when delivery was free; GST on top', () => {
    expect(failedDeliveryCharge(order(200, { payablePaise: 0 }), 1_000_000)).toEqual({
      taxablePaise: 12_000,
      totalPaise: 14_160,
      sac: '996511',
      gstRateBp: 1_800,
    });
    const intra = failedDeliveryCharge(order(199.99), 1_000_000);
    const inter = failedDeliveryCharge(order(199.99, { interState: true }), 1_000_000);
    expect(intra?.totalPaise).toBe(inter?.totalPaise);
  });

  it('never above the refund, at any paisa', () => {
    for (let cap = 1; cap <= 14_200; cap += 7) {
      const c = failedDeliveryCharge(order(200), cap);
      if (c === null) expect(cap).toBeLessThan(3);
      else {
        expect(c.totalPaise).toBeLessThanOrEqual(cap);
        expect(c.totalPaise).toBeGreaterThan(Math.min(cap, 14_160) - 4);
      }
    }
  });

  it('nothing to charge: flat-rule order, 0 %, an order from before the rule, no refund', () => {
    expect(failedDeliveryCharge({ ...order(200), freightBreakdown: null }, 50_000)).toBeNull();
    expect(failedDeliveryCharge(order(200, { failedDeliveryBp: 0 }), 50_000)).toBeNull();
    expect(failedDeliveryCharge(order(200, { failedDeliveryBp: undefined }), 50_000)).toBeNull();
    expect(failedDeliveryCharge(order(200), 0)).toBeNull();
  });
});
