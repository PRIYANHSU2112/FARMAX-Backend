import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { WarehouseConfig } from '../config/index.js';

/** FarmX-borne SOR / JIT loss of one node (vendor-service LOSS payables, integer paise). */
export interface NodeLoss {
  warehouseId: string | null;
  amountPaise: number;
  qty: number;
}

/** D-79 P6 three-way match line (vendor-service rule). */
export interface MatchLineIn {
  variantId: string;
  item: string;
  poQty: number;
  poRate: string | null;
  gstRate: number | null;
  grnQty: number | null;
}
export interface MatchResult {
  tolerancePct: number;
  amounts: Record<string, unknown>;
  lines: Record<string, unknown>[];
}

/** D-77 vendor-service reads. `null` = vendor-service unavailable (the caller shows NOT_AVAILABLE). */
export class VendorClient {
  constructor(private readonly deps: { config: WarehouseConfig; logger: Logger }) {}

  async lossTotals(from: Date, to: Date): Promise<NodeLoss[] | null> {
    const { config, logger } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined) return null;
    try {
      const qs = new URLSearchParams({ from: from.toISOString(), to: to.toISOString() });
      const res = await fetch(`${config.VENDOR_SERVICE_URL}/internal/settlements/loss-totals?${qs.toString()}`, {
        headers: { [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN },
        signal: AbortSignal.timeout(2_000),
      });
      if (!res.ok) {
        logger.warn({ status: res.status }, 'vendor loss totals call failed');
        return null;
      }
      return ((await res.json()) as { data: NodeLoss[] }).data;
    } catch (err) {
      logger.warn({ err }, 'vendor-service unavailable');
      return null;
    }
  }

  /** D-79 P6 #223: vendor-service merges the dispatch (invoice side) of this ASN into the lines. */
  async match(input: { vendorId: string; poId: string; asnId: string | null; lines: MatchLineIn[] }): Promise<MatchResult | null> {
    const { config, logger } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined) return null;
    try {
      const res = await fetch(`${config.VENDOR_SERVICE_URL}/internal/procurement/match`, {
        method: 'POST',
        headers: { [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(2_000),
      });
      if (!res.ok) {
        logger.warn({ status: res.status }, 'vendor three-way match call failed');
        return null;
      }
      return ((await res.json()) as { data: MatchResult }).data;
    } catch (err) {
      logger.warn({ err }, 'vendor-service unavailable');
      return null;
    }
  }

  /**
   * D-79 P7 consignments: units of these batches whose sale is settled (paid), per batch. null when
   * vendor-service does not answer within 800 ms (the view then shows every sold unit as unsettled).
   */
  async settledUnits(vendorId: string, batchIds: readonly string[]): Promise<Map<string, number> | null> {
    const { config, logger } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined || batchIds.length === 0) return batchIds.length === 0 ? new Map() : null;
    try {
      const res = await fetch(`${config.VENDOR_SERVICE_URL}/internal/settlements/settled-units`, {
        method: 'POST',
        headers: { [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ vendorId, batchIds: batchIds.slice(0, 100) }),
        signal: AbortSignal.timeout(800),
      });
      if (!res.ok) {
        logger.warn({ status: res.status }, 'vendor settled-units call failed');
        return null;
      }
      const { data } = (await res.json()) as { data: { batchId: string; settled: number }[] };
      return new Map(data.map((d) => [d.batchId, d.settled]));
    } catch (err) {
      logger.warn({ err }, 'vendor-service unavailable');
      return null;
    }
  }

  /**
   * D-79 P8: the vendor's expiry discount ladders in force (per category, else the defaults). null
   * when vendor-service does not answer within 800 ms (the expiry view then leaves the step blank).
   */
  async ladders(vendorId: string): Promise<{ defaults: LadderTier[]; byCategory: Map<string, LadderTier[]> } | null> {
    const { config, logger } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined) return null;
    try {
      const res = await fetch(`${config.VENDOR_SERVICE_URL}/internal/liquidation/ladders/${encodeURIComponent(vendorId)}`, {
        headers: { [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN },
        signal: AbortSignal.timeout(800),
      });
      if (!res.ok) {
        logger.warn({ status: res.status }, 'vendor ladders call failed');
        return null;
      }
      const { data } = (await res.json()) as { data: { defaults: LadderTier[]; ladders: { categoryId: string; tiers: LadderTier[] }[] } };
      return { defaults: data.defaults, byCategory: new Map(data.ladders.map((l) => [l.categoryId, l.tiers])) };
    } catch (err) {
      logger.warn({ err }, 'vendor-service unavailable');
      return null;
    }
  }
}

export interface LadderTier {
  tier: 1 | 2 | 3;
  daysToExpiry: number;
  discountPct: number;
}
