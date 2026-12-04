import { ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type Redis, logisticsKeys } from '@farmx/infra/redis';

import type { LogisticsConfig } from '../config/index.js';

export interface Branch {
  bank: string;
  branch: string;
  city: string | null;
}

const KEEP_S = 30 * 86_400;

/**
 * Bank and branch of an IFSC (public lookup, no key; only the IFSC leaves FarmX). Answers are
 * cached 30 days, unknown codes too. Redis down → the lookup still works, uncached.
 */
export class IfscClient {
  constructor(
    private readonly deps: { config: LogisticsConfig; logger: Logger; redis: () => Redis },
  ) {}

  async lookup(code: string): Promise<Branch | null> {
    const key = logisticsKeys.ifsc(code);
    try {
      const raw = await this.deps.redis().get(key);
      if (raw !== null) return JSON.parse(raw) as Branch | null;
    } catch (err) {
      this.deps.logger.warn({ err }, 'ifsc cache unavailable');
    }
    let res: Response;
    try {
      res = await fetch(
        `${this.deps.config.IFSC_API_URL.replace(/\/$/, '')}/${encodeURIComponent(code)}`,
        {
          signal: AbortSignal.timeout(5_000),
        },
      );
    } catch (err) {
      throw new ServiceUnavailableError('IFSC lookup is not reachable; try again shortly', {
        cause: err,
      });
    }
    if (res.status !== 404 && !res.ok)
      throw new ServiceUnavailableError(
        `IFSC lookup answered ${String(res.status)}; try again shortly`,
      );
    const b =
      res.status === 404
        ? null
        : ((await res.json()) as { BANK?: string; BRANCH?: string; CITY?: string });
    const branch =
      b === null ? null : { bank: b.BANK ?? '', branch: b.BRANCH ?? '', city: b.CITY ?? null };
    try {
      await this.deps.redis().set(key, JSON.stringify(branch), 'EX', KEEP_S);
    } catch {
      // Cache is a convenience only.
    }
    return branch;
  }
}
