import type {
  EventEnvelope,
  WarehouseAlertRaisedV1,
  WarehouseBinsFrozenV1,
  WarehouseUserNoticeV1,
} from '@farmx/infra/events';

import type { NotificationDraft } from '../notifications/index.js';
import type { Rule } from './events.rules.js';

/** Bin codes shown in the frozen-bins text; the rest become "+N more". */
const MAX_BINS_SHOWN = 5;

/**
 * warehouse-service events → warehouse panel inbox (D-74). Ids, codes and staff-written titles only.
 * Every draft carries `data.warehouseId` (copied onto recipients for the warehouse filter) and
 * `data.deepLink`. Deduped per alert / count / notice, so a redelivered event never notifies twice.
 */
export const WAREHOUSE_RULES: Readonly<Record<string, Rule>> = {
  'warehouse.alert_raised.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as WarehouseAlertRaisedV1;
      if (d.severity !== 'HIGH' && d.severity !== 'CRITICAL') return [];
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `warehouse.alert:${d.alertId}`,
          category: 'SYSTEM',
          priority: d.severity,
          app: 'WAREHOUSE',
          audience: {
            kind: 'permission',
            permission: 'inventory.view',
            warehouseId: d.warehouseId,
          },
          channels: ['PUSH'],
          templateKey: 'warehouse.alert_raised',
          vars: { title: d.title, detail: d.detail },
          entityType: 'wms_alert',
          entityId: d.alertId,
          data: {
            entityType: 'wms_alert',
            entityId: d.alertId,
            warehouseId: d.warehouseId,
            deepLink: d.deepLink,
          },
          kind: 'ALERT',
          tags: [d.type],
          actionLabel: 'View alert',
          requiresAck: d.severity === 'CRITICAL',
        },
      ];
    },
  },
  'warehouse.user_notice.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as WarehouseUserNoticeV1;
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `warehouse.notice:${event.id}`,
          category: 'SYSTEM',
          priority: 'NORMAL',
          app: 'WAREHOUSE',
          audience: { kind: 'users', userIds: [d.userId] },
          channels: ['PUSH'],
          templateKey: 'warehouse.user_notice',
          vars: { title: d.title, body: d.body },
          data: {
            refNo: d.refNo,
            noticeKind: d.kind,
            warehouseId: d.warehouseId,
            deepLink: d.deepLink,
          },
          tags: [d.kind],
        },
      ];
    },
  },
  'warehouse.bins_frozen.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as WarehouseBinsFrozenV1;
      const more = d.binCodes.length - MAX_BINS_SHOWN;
      const bins =
        d.binCodes.slice(0, MAX_BINS_SHOWN).join(', ') + (more > 0 ? ` +${String(more)} more` : '');
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `warehouse.bins_frozen:${d.countId}:${d.frozenAt}`,
          category: 'SYSTEM',
          priority: 'HIGH',
          app: 'WAREHOUSE',
          audience: {
            kind: 'permission',
            permission: 'inventory.view',
            warehouseId: d.warehouseId,
          },
          channels: ['PUSH'],
          templateKey: 'warehouse.bins_frozen',
          vars: { countNo: d.countNo, bins },
          entityType: 'wms_count',
          entityId: d.countId,
          data: {
            entityType: 'wms_count',
            entityId: d.countId,
            warehouseId: d.warehouseId,
            deepLink: `/counts/${d.countId}`,
          },
          tags: ['CYCLE_COUNT'],
        },
      ];
    },
  },
};
