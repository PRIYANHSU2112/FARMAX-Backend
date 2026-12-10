import { type StatsRange, toCounts } from '@farmx/common/stats';

import { fromPaise, toPaise } from '../pricing/index.js';
import type { OrderStatus, SalesGroup, TopCustomerRow } from './orders.types.js';

interface Sales {
  orders: number;
  /** Rupees with paise. */
  gmv: string;
}

/**
 * GET /admin/orders/reports/sales. `orders` and `gmv` follow D-76: paid orders not closed without a
 * sale (REJECTED, CANCELLED, FAILED), GMV at published price ex-GST minus cancelled lines.
 * `cancelled`, `failed` and `byStatus` count every order placed.
 */
export interface SalesReport extends StatsRange {
  totals: Sales & { cancelled: number; failed: number };
  byDay: ({ date: string } & Sales)[];
  byStatus: Partial<Record<OrderStatus, number>>;
  byPaymentMethod: ({ method: string } & Sales)[];
  topCustomers: TopCustomerRow[];
}

const CANCELLED: readonly OrderStatus[] = ['REJECTED', 'CANCELLED'];
const DAY_MS = 86_400_000;

class Sum {
  orders = 0;
  private paise = 0;

  add(g: SalesGroup): void {
    this.orders += g.orders;
    this.paise += toPaise(g.gmv);
  }

  view(): Sales {
    return { orders: this.orders, gmv: fromPaise(this.paise) };
  }
}

const into = (map: Map<string, Sum>, key: string, g: SalesGroup): void => {
  const sum = map.get(key) ?? new Sum();
  sum.add(g);
  map.set(key, sum);
};

export const toSalesReport = (
  range: StatsRange,
  groups: readonly SalesGroup[],
  topCustomers: TopCustomerRow[],
): SalesReport => {
  const total = new Sum();
  const days = new Map<string, Sum>();
  const methods = new Map<string, Sum>();
  let cancelled = 0;
  let failed = 0;
  // Every day of the range, also the days without an order.
  for (let t = Date.parse(range.from); t <= Date.parse(range.to); t += DAY_MS)
    days.set(new Date(t).toISOString().slice(0, 10), new Sum());
  for (const g of groups) {
    if (g.status === 'FAILED') failed += g.orders;
    else if (CANCELLED.includes(g.status)) cancelled += g.orders;
    else if (g.paid) {
      total.add(g);
      into(days, g.date, g);
      into(methods, g.method, g);
    }
  }
  return {
    from: range.from,
    to: range.to,
    totals: { ...total.view(), cancelled, failed },
    byDay: [...days].map(([date, sum]) => ({ date, ...sum.view() })),
    byStatus: toCounts(groups.map((g) => ({ key: g.status, count: g.orders }))),
    byPaymentMethod: [...methods].map(([method, sum]) => ({ method, ...sum.view() })),
    topCustomers,
  };
};
