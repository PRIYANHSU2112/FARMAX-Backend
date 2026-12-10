import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { WarehouseConfig } from '../config/index.js';

/** notification-service `GET /internal/notifications/by-entity` row (text already masked there). */
export interface EntityNotification {
  id: string;
  templateKey: string;
  title: string;
  body: string;
  createdAt: string;
  data: Record<string, unknown>;
  sms: string | null;
  deliveries: {
    channel: string;
    status: string;
    attempts: number;
    sentAt: string | null;
    lastError: string | null;
  }[];
}

/** D-75 W11.13: messages sent about an order. `null` = notification-service unavailable. */
export class NotificationClient {
  constructor(private readonly deps: { config: WarehouseConfig; logger: Logger }) {}

  async byEntity(entityType: string, entityId: string): Promise<EntityNotification[] | null> {
    const { config, logger } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined) return null;
    try {
      const qs = new URLSearchParams({ entityType, entityId });
      const res = await fetch(
        `${config.NOTIFICATION_SERVICE_URL}/internal/notifications/by-entity?${qs.toString()}`,
        {
          headers: { [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN },
          signal: AbortSignal.timeout(2_000),
        },
      );
      if (!res.ok) {
        logger.warn({ status: res.status }, 'notification log call failed');
        return null;
      }
      return ((await res.json()) as { data: EntityNotification[] }).data;
    } catch (err) {
      logger.warn({ err }, 'notification-service unavailable');
      return null;
    }
  }
}
