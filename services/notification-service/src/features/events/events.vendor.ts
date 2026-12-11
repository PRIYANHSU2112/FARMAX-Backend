import type { EventEnvelope, SettlementExposureAlertV1 } from '@farmx/infra/events';

import type { NotificationDraft } from '../notifications/index.js';
import type { Rule } from './events.rules.js';

const rupees = (paise: string) =>
  `₹${(Number(paise) / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

/** vendor-service events (D-77 settlement) → admin console push for finance. Amounts only. */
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
};
