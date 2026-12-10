import { describe, expect, it } from 'vitest';

import {
  invoiceLinesHash,
  invoiceLinesOf,
  invoiceLinesPlanned,
} from '../../src/features/fulfilment/fulfilment.rules.js';

describe('D-61 invoice lines hash (shared with order-service: same test vector there)', () => {
  it('matches the fixed vector, ignores order and qty 0', () => {
    expect(
      invoiceLinesHash([
        { lineNo: 2, qty: 5 },
        { lineNo: 1, qty: 3 },
        { lineNo: 7, qty: 0 },
      ]),
    ).toBe('44f745929bc6fe3b');
  });

  it('bills order line + packed qty; a packed line without an order line blocks the invoice', () => {
    expect(
      invoiceLinesOf([
        { orderLineNo: 1, packedQty: 3 },
        { orderLineNo: 2, packedQty: 0 },
      ]),
    ).toEqual([{ lineNo: 1, qty: 3 }]);
    expect(invoiceLinesOf([{ orderLineNo: null, packedQty: 1 }])).toBeNull();
    expect(invoiceLinesOf([{ orderLineNo: null, packedQty: 0 }])).toEqual([]);
  });

  it('D-75: planned (qty − cancelled) and packed lines give one hash when fully packed', () => {
    const lines = [
      { orderLineNo: 2, qty: 5, cancelledQty: 0, packedQty: 5 },
      { orderLineNo: 1, qty: 4, cancelledQty: 1, packedQty: 3 },
      { orderLineNo: 3, qty: 2, cancelledQty: 2, packedQty: 0 },
    ];
    const planned = invoiceLinesPlanned(lines);
    expect(planned).toEqual([
      { lineNo: 1, qty: 3 },
      { lineNo: 2, qty: 5 },
    ]);
    expect(invoiceLinesHash(planned ?? [])).toBe(invoiceLinesHash(invoiceLinesOf(lines) ?? []));
    // Short pack: gate-out re-issues (different hash).
    const short = lines.map((l) => (l.orderLineNo === 2 ? { ...l, packedQty: 4 } : l));
    expect(invoiceLinesHash(invoiceLinesOf(short) ?? [])).not.toBe(invoiceLinesHash(planned ?? []));
    expect(invoiceLinesPlanned([{ orderLineNo: null, qty: 1, cancelledQty: 0 }])).toBeNull();
  });
});
