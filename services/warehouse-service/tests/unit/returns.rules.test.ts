import { describe, expect, it } from 'vitest';

import {
  bearerAfter,
  costBooked,
  missingLots,
  suggestedBearer,
  takeLots,
} from '../../src/features/returns/returns.rules.js';

describe('D-84 who pays for a returned or lost unit', () => {
  it('suggests by the customer’s reason; cold chain and expiry are decided at the inspection', () => {
    const of = (reasonCode: string | null, grade: string | null = 'DAMAGED') =>
      suggestedBearer({ type: 'CUSTOMER_RETURN', reasonCode, grade });
    expect(of('QUALITY_ISSUE')).toBe('VENDOR');
    expect(of('DAMAGED_IN_TRANSIT')).toBe('LOGISTICS');
    expect(of('WRONG_ITEM')).toBe('FARMX');
    expect(of('COLD_CHAIN_BREAK')).toBeNull();
    expect(of('EXPIRED')).toBeNull();
    expect(of(null)).toBeNull();
    // The grade wins over the reason.
    expect(of('QUALITY_ISSUE', 'RESELLABLE')).toBe('NOBODY');
    expect(of('QUALITY_ISSUE', 'NOT_ELIGIBLE')).toBe('CUSTOMER');
    // Goods the buyer never had were with the carrier.
    expect(suggestedBearer({ type: 'RTO', reasonCode: null, grade: 'DAMAGED' })).toBe('LOGISTICS');
  });

  it('the disposition settles it: restock = nobody, back to the vendor = vendor, hold = still open', () => {
    expect(bearerAfter('RESELLABLE', 'RESTOCK', undefined)).toEqual({ bearer: 'NOBODY' });
    expect(bearerAfter('DAMAGED', 'RTV', undefined)).toEqual({ bearer: 'VENDOR' });
    expect(bearerAfter('DAMAGED', 'HOLD', 'FARMX')).toEqual({ bearer: null });
    expect(bearerAfter('DAMAGED', 'DISPOSAL', 'LOGISTICS')).toEqual({ bearer: 'LOGISTICS' });
    expect(bearerAfter('DAMAGED', 'DISPOSAL', undefined)).toEqual({ error: 'BEARER_REQUIRED' });
    // The customer spoiled it: the sale stands, so the vendor has nothing to take back.
    expect(bearerAfter('NOT_ELIGIBLE', 'DISPOSAL', undefined)).toEqual({ bearer: 'CUSTOMER' });
    expect(bearerAfter('NOT_ELIGIBLE', 'RTV', undefined)).toEqual({
      error: 'NOT_ELIGIBLE_TO_VENDOR',
    });
  });

  it('a unit is worth ₹0 once its cost is a loss in the books, or its sale stands', () => {
    expect(costBooked('FARMX', true)).toBe(true);
    expect(costBooked('LOGISTICS', true)).toBe(true);
    expect(costBooked('CUSTOMER', true)).toBe(true);
    expect(costBooked('CUSTOMER', false)).toBe(true);
    // Still the vendor's, or FarmX's own stock whose loss is booked at its write-off.
    expect(costBooked('NOBODY', true)).toBe(false);
    expect(costBooked('VENDOR', true)).toBe(false);
    expect(costBooked('FARMX', false)).toBe(false);
  });

  it('short delivery: each line gives its delivered units to its first lots; the rest is missing', () => {
    const lots = [
      { id: 'a', lineNo: 1, qty: 4 },
      { id: 'b', lineNo: 1, qty: 3 },
      { id: 'c', lineNo: 2, qty: 5 },
      { id: 'd', lineNo: 3, qty: 2 },
    ];
    const missing = missingLots(
      lots,
      new Map([
        [1, 5],
        [2, 5],
      ]),
    ).map((l) => [l.id, l.missing]);
    expect(missing).toEqual([
      ['b', 2],
      ['d', 2],
    ]);
  });

  it('takes returned units from the lots in order, never more than they hold', () => {
    const lots = [
      { id: 'a', free: 2 },
      { id: 'b', free: 0 },
      { id: 'c', free: 3 },
    ];
    expect(takeLots(lots, 4)?.map((t) => [t.lot.id, t.qty])).toEqual([
      ['a', 2],
      ['c', 2],
    ]);
    expect(takeLots(lots, 6)).toBeNull();
    expect(takeLots(lots, 0)).toEqual([]);
  });
});
