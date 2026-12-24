import type { Logger } from '@farmx/common/logger';

import type { VendorConfig } from '../config/index.js';
import { type InternalTarget, callInternal } from './internal-http.js';

/** TDS on goods bought from a vendor: the CA's dated choice, kept in accounting-service. */
export interface TdsRule {
  bps: number;
  /** Purchases of a financial year (before GST) up to this much carry no TDS. */
  limitPaise: number;
  /** Deducted when the goods leave; otherwise when the vendor is paid. */
  atDispatch: boolean;
}
type Rules = Record<string, boolean | number>;

const FRESH_MS = 10 * 60_000;

/**
 * The rule of a day, remembered for 10 minutes. While accounting-service is down the last rule read
 * is used, also for another day (it changes a few times in a decade). Never read and not reachable =
 * 503: money is not paid out without knowing the TDS.
 */
export class AccountingClient {
  private readonly target: InternalTarget | null;
  private readonly known = new Map<string, { at: number; rule: TdsRule | null }>();
  private last: { rule: TdsRule | null } | null = null;

  constructor(deps: { config: VendorConfig; logger: Logger }) {
    const { config, logger } = deps;
    this.target =
      config.ACCOUNTING_SERVICE_URL === undefined
        ? null
        : {
            service: 'accounting-service',
            baseUrl: config.ACCOUNTING_SERVICE_URL,
            token: config.INTERNAL_SERVICE_TOKEN,
            logger,
            timeoutMs: 3_000,
          };
  }

  /** null = no TDS on goods that day. */
  async tds(day: string): Promise<TdsRule | null> {
    if (this.target === null) return null;
    const hit = this.known.get(day);
    if (hit !== undefined && Date.now() - hit.at < FRESH_MS) return hit.rule;
    let r: Rules;
    try {
      r = await callInternal<Rules>(this.target, 'GET', `/internal/accounting/rules?day=${day}`);
    } catch (err) {
      const old = hit ?? this.last;
      if (old !== null) return old.rule;
      throw err;
    }
    const rule =
      r['tds.vendor_enabled'] === true
        ? {
            bps: Number(r['tds.vendor_bps']),
            limitPaise: Number(r['tds.vendor_limit_paise']),
            atDispatch: r['tds.vendor_at_dispatch'] === true,
          }
        : null;
    if (this.known.size > 400) this.known.clear();
    this.known.set(day, { at: Date.now(), rule });
    this.last = { rule };
    return rule;
  }
}
