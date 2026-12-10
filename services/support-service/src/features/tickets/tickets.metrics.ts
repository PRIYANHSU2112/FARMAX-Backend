import { type MetricValue, metric } from '@farmx/common/metrics';

/** Median of a list (null when empty), 1 decimal. */
export const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const m = s.length % 2 === 1 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
  return Math.round(m * 10) / 10;
};

export interface SupportMetrics {
  from: string;
  to: string;
  /**
   * tickets (all apps), perHundredOrders (customer tickets ÷ GMV orders × 100; null when
   * order-service did not answer), firstResponseHours and resolutionHours (medians, business hours
   * of each ticket's SLA calendar; resolution leaves out time waiting on the requester).
   */
  metrics: MetricValue[];
  asOf: string;
}

/** `minutes` per ticket are already in business minutes. */
export const toSupportMetrics = (
  range: { from: string; to: string },
  tickets: number,
  customerTickets: number,
  orders: number | null,
  firstResponseMins: readonly number[],
  resolutionMins: readonly number[],
  asOf: string,
): SupportMetrics => {
  const hours = (mins: readonly number[]) => {
    const m = median(mins);
    return m === null ? null : Math.round((m / 60) * 10) / 10;
  };
  return {
    from: range.from,
    to: range.to,
    metrics: [
      metric('tickets', 'COUNT', tickets),
      metric(
        'perHundredOrders',
        'COUNT',
        orders === null || orders === 0 ? null : Math.round((customerTickets * 1000) / orders) / 10,
      ),
      metric('firstResponseHours', 'HOURS', hours(firstResponseMins)),
      metric('resolutionHours', 'HOURS', hours(resolutionMins)),
    ],
    asOf,
  };
};
