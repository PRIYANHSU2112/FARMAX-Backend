import type { EventEnvelope, SettlementExposureAlertV1, VendorNoticeV1 } from '@farmx/infra/events';

import type { NotificationDraft } from '../notifications/index.js';
import type { Rule } from './events.rules.js';

const rupees = (paise: string) =>
  `₹${(Number(paise) / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

const text = (v: string | number | null | undefined, max: number) =>
  v === null || v === undefined ? '' : String(v).slice(0, max);

/**
 * vendor-service events: D-77 settlement → admin console push for finance (amounts only); D-79
 * `vendor.notice.v1` → the vendor portal users holding `permission` at that vendor (in-app + email).
 */
export const VENDOR_RULES: Readonly<Record<string, Rule>> = {
  'settlement.exposure_alert.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as SettlementExposureAlertV1;
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `settlement.exposure:${d.day}`,
          category: 'SYSTEM',
          priority: 'HIGH',
          app: 'ADMIN',
          audience: { kind: 'permission', permission: 'settlements.approve' },
          channels: ['PUSH'],
          templateKey: 'warehouse.alert_raised',
          vars: {
            title: `Vendor payouts owed ${rupees(d.exposurePaise)}, above the ${rupees(d.ceilingPaise)} limit`,
            detail: `${String(d.vendors)} vendor(s) are due. Approve and pay today's runs to bring it down.`,
          },
          entityType: 'settlement_exposure',
          entityId: d.day,
          data: { entityType: 'settlement_exposure', entityId: d.day, deepLink: '/finance/risk' },
          kind: 'ALERT',
          tags: ['SETTLEMENT'],
          actionLabel: 'View payout risk',
        },
      ];
    },
  },
  'vendor.notice.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as VendorNoticeV1;
      const link = text(d.vars.link, 200);
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `vendor.notice:${d.key}`.slice(0, 200),
          category: 'SYSTEM',
          priority: d.vars.high === 1 ? 'HIGH' : 'NORMAL',
          app: 'VENDOR',
          audience:
            d.userIds !== undefined && d.userIds.length > 0
              ? { kind: 'users', userIds: [...new Set(d.userIds)].slice(0, 100) }
              : { kind: 'permission', permission: d.permission, vendorId: d.vendorId },
          channels: ['PUSH', 'EMAIL'],
          templateKey: 'vendor.notice',
          vars: { title: text(d.vars.title, 160), body: text(d.vars.body, 500) },
          entityType: d.kind,
          entityId: d.ref ?? d.key,
          data: {
            entityType: d.kind,
            entityId: d.ref ?? d.key,
            ...(link === '' ? {} : { deepLink: link }),
          },
          tags: ['VENDOR'],
        },
      ];
    },
  },
};
