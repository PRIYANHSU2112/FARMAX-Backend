import { ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { VetConfig } from '../config/index.js';

/** The fields of auth-service's internal user contact that vet-service uses. */
export interface UserContact {
  id: string;
  userType: 'INTERNAL' | 'CUSTOMER' | 'VENDOR' | 'LOGISTICS_PARTNER';
  status: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  phoneVerified: boolean;
}

/**
 * auth-service internal reads (`/internal/users/:id/contact`). Called only BEFORE a transaction:
 * linking a vet profile to a staff account, an applicant's verified phone. 404 → null; any other
 * failure → 503 (never guessed).
 */
export class AuthClient {
  constructor(private readonly deps: { config: Readonly<VetConfig>; logger: Logger }) {}

  async contact(userId: string): Promise<UserContact | null> {
    const { config, logger } = this.deps;
    const token = config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError('auth-service is not configured (INTERNAL_SERVICE_TOKEN)');
    const url = `${config.AUTH_SERVICE_URL}/internal/users/${encodeURIComponent(userId)}/contact`;
    for (let attempt = 1; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(url, {
          headers: { [INTERNAL_TOKEN_HEADER]: token },
          signal: AbortSignal.timeout(2_000),
        });
      } catch (err) {
        if (attempt < 2) continue;
        logger.warn({ err }, 'auth-service contact lookup failed');
        throw new ServiceUnavailableError('auth-service is unavailable; try again', { cause: err });
      }
      if (res.status === 404 || res.status === 400) return null;
      const body = (await res.json().catch(() => ({}))) as { data?: UserContact };
      if (res.ok) return body.data ?? null;
      if (res.status >= 500 && attempt < 2) continue;
      throw new ServiceUnavailableError('auth-service is unavailable; try again');
    }
  }
}
