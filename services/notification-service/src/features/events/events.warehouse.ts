import type {
  EventEnvelope,
  WarehouseAlertRaisedV1,
  WarehouseBinsFrozenV1,
  WarehouseColdExcursionEscalatedV1,
  WarehouseExceptionEscalatedV1,
  WarehouseSorReturnDueV1,
  WarehouseUserNoticeV1,
} from '@farmx/infra/events';

import type { NotificationCategory } from '../../domain.js';
import type { NotificationDraft } from '../notifications/index.js';
import type { Rule } from './events.rules.js';

/** D-78 C55: warehouse alert type → preference category (unknown types stay SYSTEM). */
const ALERT_CATEGORY: Record<string, NotificationCategory> = {
  LOW_STOCK: 'STOCK',
  OUT_OF_STOCK: 'STOCK',
  EXPIRY: 'STOCK',
  BIN: 'STOCK',
  QUALITY: 'STOCK',
  PACK_MATERIAL: 'STOCK',
  EXCEPTION: 'DISPATCH',
  DELAYED: 'DISPATCH',
  GATE_BLOCKED: 'DISPATCH',
  INVOICE: 'DISPATCH',
  REDELIVERY: 'DISPATCH',
  COUNT_DUE: 'ADJUSTMENT',
};
export const alertCategory = (type: string): NotificationCategory =>
  ALERT_CATEGORY[type] ?? 'SYSTEM';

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
          category: alertCategory(d.type),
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
  // D-77 W15: reuses the alert template (title + detail); one push per exception and level.
  'warehouse.exception_escalated.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as WarehouseExceptionEscalatedV1;
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `warehouse.exception:${d.exceptionId}:${String(d.level)}`,
          category: 'DISPATCH',
          priority: d.severity === 'CRITICAL' ? 'CRITICAL' : 'HIGH',
          app: 'WAREHOUSE',
          audience: { kind: 'permission', permission: d.permission, warehouseId: d.warehouseId },
          channels: ['PUSH'],
          templateKey: 'warehouse.alert_raised',
          vars: {
            title: `${d.exNo} escalated (level ${String(d.level)})`,
            detail: `${d.auto ? 'SLA passed' : 'Escalated by staff'}: ${d.title}`,
          },
          entityType: 'wms_exception',
          entityId: d.exceptionId,
          data: {
            entityType: 'wms_exception',
            entityId: d.exceptionId,
            warehouseId: d.warehouseId,
            deepLink: `/exceptions/${d.exceptionId}`,
          },
          kind: 'ALERT',
          tags: [d.type],
          actionLabel: 'View exception',
          requiresAck: d.severity === 'CRITICAL',
        },
      ];
    },
  },
  // D-77 W19.06: SOR stock near / past its return window, per vendor × warehouse × step × day.
  'warehouse.sor_return_due.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as WarehouseSorReturnDueV1;
      const rtv = d.step === 'RTV';
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `warehouse.sor:${d.vendorId}:${d.warehouseId}:${d.step}:${event.occurredAt.slice(0, 10)}`,
          category: 'STOCK',
          priority: rtv ? 'HIGH' : 'NORMAL',
          app: 'WAREHOUSE',
          audience: {
            kind: 'permission',
            permission: 'receiving.debit_note_manage',
            warehouseId: d.warehouseId,
          },
          channels: ['PUSH'],
          templateKey: 'warehouse.alert_raised',
          vars: rtv
            ? {
                title: `Return to vendor drafted for ${String(d.rtvIds.length)} SOR batch(es)`,
                detail: `${String(d.units)} units passed the return window; approve and dispatch the drafts.`,
              }
            : {
                title: `${String(d.batches)} SOR batch(es) due for return`,
                detail: `${String(d.units)} units reach the return window from ${d.firstDueOn}.`,
              },
          entityType: 'wms_vendor',
          entityId: d.vendorId,
          data: {
            entityType: 'wms_vendor',
            entityId: d.vendorId,
            warehouseId: d.warehouseId,
            deepLink: `/vendors/sor-returns?vendorId=${d.vendorId}`,
          },
          kind: 'ALERT',
          tags: ['SOR_AGEING'],
          actionLabel: rtv ? 'View returns' : 'View SOR stock',
          requiresAck: false,
        },
      ];
    },
  },
  // D-77 W10: one push per cold excursion and level (alert template).
  'warehouse.cold_excursion_escalated.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as WarehouseColdExcursionEscalatedV1;
      const critical = d.level >= 2;
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `warehouse.cold:${d.excursionId}:${String(d.level)}`,
          category: 'STOCK',
          priority: critical ? 'CRITICAL' : 'HIGH',
          app: 'WAREHOUSE',
          audience: {
            kind: 'permission',
            permission: 'cold_chain.view',
            warehouseId: d.warehouseId,
          },
          channels: ['PUSH'],
          templateKey: 'warehouse.alert_raised',
          vars: { title: `${d.excNo}: ${d.title}`, detail: `Peak ${d.peakC} °C` },
          entityType: 'wms_cold_excursion',
          entityId: d.excursionId,
          data: {
            entityType: 'wms_cold_excursion',
            entityId: d.excursionId,
            warehouseId: d.warehouseId,
            deepLink: `/cold-chain/excursions/${d.excursionId}`,
          },
          kind: 'ALERT',
          tags: ['TEMPERATURE'],
          actionLabel: 'View excursion',
          requiresAck: critical,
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
          category: 'ADJUSTMENT',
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
