import { ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { VetConfig } from '../config/index.js';

/** The fields of farm-service's FarmView that vet-service uses (never sent to clients raw). */
export interface FarmView {
  id: string;
  farmCode: string | null;
  name: string;
  status: string;
  /** LAYER, BROILER, BROILER_BREEDER, LAYER_BREEDER, HATCHERY, FEED_MILL, BACKYARD. */
  productionTypes?: string[];
  owner: { userId: string; fullName?: string };
  location?: {
    territoryCode: string | null;
    districtName: string | null;
    pinCode?: string | null;
    village?: string | null;
    mandalName?: string | null;
    primaryNodeId?: string | null;
  } | null;
}

/**
 * farm-service internal reads (`/internal/*`, shared token, never through the gateway).
 * Called ONLY before a DB transaction opens. Timeout 2 s, one retry on a network error / 5xx;
 * 404 (or 400 for a malformed id) → null. Any other failure → 503: a farm check never "allows"
 * on error.
 */
export class FarmClient {
  constructor(private readonly deps: { config: Readonly<VetConfig>; logger: Logger }) {}

  async view(farmId: string): Promise<FarmView | null> {
    const { config, logger } = this.deps;
    const token = config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError('farm-service is not configured (INTERNAL_SERVICE_TOKEN)');
    const url = `${config.FARM_SERVICE_URL}/internal/farms/${encodeURIComponent(farmId)}`;
    for (let attempt = 1; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(url, {
          headers: { [INTERNAL_TOKEN_HEADER]: token },
          signal: AbortSignal.timeout(2_000),
        });
      } catch (err) {
        if (attempt < 2) continue;
        logger.warn({ err, farmId }, 'farm-service call failed');
        throw new ServiceUnavailableError('farm-service is unavailable; try again', { cause: err });
      }
      if (res.status === 404 || res.status === 400) return null;
      const body = (await res.json().catch(() => ({}))) as { data?: FarmView };
      if (res.ok) return body.data ?? null;
      if (res.status >= 500 && attempt < 2) continue;
      logger.warn({ status: res.status, farmId }, 'farm-service refused the farm lookup');
      throw new ServiceUnavailableError('farm-service is unavailable; try again');
    }
  }

  /**
   * D-81 vet app: many farms in one call (farm-service caps a batch at 100). Missing farms are left
   * out. Same timeout / retry / 503 rules as `view`.
   */
  async batch(farmIds: readonly string[]): Promise<Map<string, FarmView>> {
    const ids = [...new Set(farmIds)];
    const out = new Map<string, FarmView>();
    if (ids.length === 0) return out;
    const { config, logger } = this.deps;
    const token = config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError('farm-service is not configured (INTERNAL_SERVICE_TOKEN)');
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      for (let attempt = 1; ; attempt += 1) {
        let res: Response;
        try {
          res = await fetch(`${config.FARM_SERVICE_URL}/internal/farms/batch`, {
            method: 'POST',
            headers: { [INTERNAL_TOKEN_HEADER]: token, 'content-type': 'application/json' },
            body: JSON.stringify({ ids: chunk }),
            signal: AbortSignal.timeout(2_000),
          });
        } catch (err) {
          if (attempt < 2) continue;
          logger.warn({ err }, 'farm-service batch failed');
          throw new ServiceUnavailableError('farm-service is unavailable; try again', {
            cause: err,
          });
        }
        const body = (await res.json().catch(() => ({}))) as { data?: FarmView[] };
        if (res.ok) {
          for (const f of body.data ?? []) out.set(f.id, f);
          break;
        }
        if (res.status >= 500 && attempt < 2) continue;
        logger.warn({ status: res.status }, 'farm-service refused the farm batch');
        throw new ServiceUnavailableError('farm-service is unavailable; try again');
      }
    }
    return out;
  }
}
