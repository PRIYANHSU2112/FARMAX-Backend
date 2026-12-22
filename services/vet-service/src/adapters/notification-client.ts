import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { VetConfig } from '../config/index.js';

export interface UrgentPush {
  userIds: string[];
  app: 'VET' | 'CUSTOMER';
  /** e.g. `vet.call.ring`, `vet.call.cancel`. */
  type: string;
  data: Record<string, string>;
  ttlSeconds: number;
  collapseKey: string;
  idempotencyKey: string;
}

/**
 * notification-service urgent lane (`POST /internal/notifications/push/urgent`, D-81): data-only,
 * high priority FCM for call rings and cancels. Best effort AFTER commit: the socket rings too,
 * so a failed push is logged, never thrown.
 */
export class NotificationClient {
  constructor(private readonly deps: { config: Readonly<VetConfig>; logger: Logger }) {}

  async urgent(push: UrgentPush): Promise<boolean> {
    const { config, logger } = this.deps;
    const token = config.INTERNAL_SERVICE_TOKEN;
    if (token === undefined) return false;
    try {
      const res = await fetch(
        `${config.NOTIFICATION_SERVICE_URL}/internal/notifications/push/urgent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: token },
          body: JSON.stringify(push),
          signal: AbortSignal.timeout(2_000),
        },
      );
      if (res.ok) return true;
      logger.warn({ status: res.status, type: push.type }, 'urgent push refused');
    } catch (err) {
      logger.warn({ err, type: push.type }, 'urgent push failed');
    }
    return false;
  }
}
