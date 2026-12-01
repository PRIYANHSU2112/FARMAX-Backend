import { describe, expect, it } from 'vitest';

import { toSalesReport } from '../../../src/features/orders/orders.report.js';
import type { SalesGroup } from '../../../src/features/orders/orders.types.js';

const group = (
  date: string,
  status: SalesGroup['status'],
  method: string,
  orders: number,
  gmv: string,
): SalesGroup => ({ date, status, method, orders, gmv });

describe('sales report', () => {
  const top = [{ userId: 'u', farmId: 'f', orders: 2, gmv: '300.30' }];
  const report = toSalesReport(
    { from: '2026-11-29', to: '2026-12-01' },
    [
      group('2026-11-29', 'DELIVERED', 'ONLINE', 2, '300.30'),
      group('2026-11-29', 'CONFIRMED', 'WALLET', 1, '0.10'),
      group('2026-11-29', 'CANCELLED', 'ONLINE', 1, '999.00'),
      group('2026-12-01', 'REJECTED', 'ONLINE', 1, '50.00'),
      group('2026-12-01', 'FAILED', 'ONLINE', 3, '70.00'),
    ],
    top,
  );

  it('leaves orders closed without a sale out of orders and gmv', () => {
    expect(report.totals).toEqual({ orders: 3, gmv: '300.40', cancelled: 2, failed: 3 });
    expect(report.byPaymentMethod).toEqual([
      { method: 'ONLINE', orders: 2, gmv: '300.30' },
      { method: 'WALLET', orders: 1, gmv: '0.10' },
    ]);
  });

  it('lists every day of the range, also the empty ones', () => {
    expect(report.byDay).toEqual([
      { date: '2026-11-29', orders: 3, gmv: '300.40' },
      { date: '2026-11-30', orders: 0, gmv: '0.00' },
      { date: '2026-12-01', orders: 0, gmv: '0.00' },
    ]);
  });

  it('counts every order per status', () => {
    expect(report.byStatus).toEqual({
      DELIVERED: 2,
      CONFIRMED: 1,
      CANCELLED: 1,
      REJECTED: 1,
      FAILED: 3,
    });
    expect(report.topCustomers).toEqual(top);
  });
});
