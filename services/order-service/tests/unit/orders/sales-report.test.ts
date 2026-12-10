import { describe, expect, it } from 'vitest';

import { toSalesReport } from '../../../src/features/orders/orders.report.js';
import type { SalesGroup } from '../../../src/features/orders/orders.types.js';

const group = (
  date: string,
  status: SalesGroup['status'],
  method: string,
  orders: number,
  gmv: string,
  paid = true,
): SalesGroup => ({ date, status, method, paid, orders, gmv });

describe('sales report', () => {
  const top = [{ userId: 'u', farmId: 'f', orders: 2, gmv: '300.30' }];
  const report = toSalesReport(
    { from: '2026-11-29', to: '2026-12-01' },
    [
      group('2026-11-29', 'DELIVERED', 'ONLINE', 2, '300.30'),
      group('2026-11-29', 'CONFIRMED', 'WALLET', 1, '0.10'),
      // Awaiting payment: not GMV yet (D-76), but still an order per status.
      group('2026-11-29', 'PENDING_ADMIN_CONFIRMATION', 'ONLINE', 4, '800.00', false),
      group('2026-11-29', 'CANCELLED', 'ONLINE', 1, '999.00'),
      group('2026-12-01', 'REJECTED', 'ONLINE', 1, '50.00'),
      group('2026-12-01', 'FAILED', 'ONLINE', 3, '70.00'),
    ],
    top,
  );

  it('counts only paid orders not closed without a sale in orders and gmv', () => {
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
      PENDING_ADMIN_CONFIRMATION: 4,
      DELIVERED: 2,
      CONFIRMED: 1,
      CANCELLED: 1,
      REJECTED: 1,
      FAILED: 3,
    });
    expect(report.topCustomers).toEqual(top);
  });
});
