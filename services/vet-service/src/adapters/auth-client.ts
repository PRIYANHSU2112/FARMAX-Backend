import { ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { VetConfig } from '../config/index.js';

/** The fields of auth-service's internal user contact that vet-service uses. */
export interface UserContact {
  id: string;
  userType: 'INTERNAL' | 'CUSTOMER' | 'VENDOR' | 'LOGISTICS_PARTNER' | 'VET';
  status: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  phoneVerified: boolean;
}

/** The account that owns a phone (`/internal/users/by-phone`): ids and type only. */
export interface PhoneOwner {
  id: string;
  userType: UserContact['userType'];
  status: string;
}

/**
 * auth-service internal reads (`/internal/users/:id/contact`, `/internal/users/by-phone`). Called
 * only BEFORE a transaction: linking a vet profile to an account, an applicant's verified phone,
 * an invite's phone. 404 → null; any other failure → 503 (never guessed).
 */
export class AuthClient {
  constructor(private readonly deps: { config: Readonly<VetConfig>; logger: Logger }) {}

  contact(userId: string): Promise<UserContact | null> {
    return this.call<UserContact>(`/internal/users/${encodeURIComponent(userId)}/contact`);
  }

  /** D-81 invites: a phone of another account type can never sign in to the vet app. */
  byPhone(phone: string): Promise<PhoneOwner | null> {
    return this.call<PhoneOwner>('/internal/users/by-phone', { phone });
  }

  private async call<T>(path: string, body?: object): Promise<T | null> {
    const { config, logger } = this.deps;
    const token = config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined)
      throw new ServiceUnavailableError('auth-service is not configured (INTERNAL_SERVICE_TOKEN)');
    const url = `${config.AUTH_SERVICE_URL}${path}`;
    for (let attempt = 1; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(url, {
          ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
          headers: {
            [INTERNAL_TOKEN_HEADER]: token,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          signal: AbortSignal.timeout(2_000),
        });
      } catch (err) {
        if (attempt < 2) continue;
        logger.warn({ err, path }, 'auth-service lookup failed');
        throw new ServiceUnavailableError('auth-service is unavailable; try again', { cause: err });
      }
      if (res.status === 404 || res.status === 400) return null;
      const json = (await res.json().catch(() => ({}))) as { data?: T };
      if (res.ok) return json.data ?? null;
      if (res.status >= 500 && attempt < 2) continue;
      throw new ServiceUnavailableError('auth-service is unavailable; try again');
    }
  }
}
