import type {
  EventEnvelope,
  MembershipLapseWarningV1,
  MembershipTierChangedV1,
  ReferralStatusChangedV1,
} from '@farmx/infra/events';

import type { NotificationDraft } from '../notifications/index.js';
import type { Rule } from './events.rules.js';

const day = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });
/** '2027-05-31' (an IST day) or an instant → '31 May 2027'. */
const dayText = (value: string) =>
  day.format(new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00+05:30` : value));
/** GOLD → Gold (tier codes are A–Z / _ only). */
const tierName = (code: string) =>
  code
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

const TIER_TEMPLATES: Readonly<Record<string, string>> = {
  UPGRADED: 'membership.upgraded',
  RENEWED: 'membership.renewed',
  GRACE_STARTED: 'membership.grace_started',
  DOWNGRADED: 'membership.downgraded',
};

const toUser = (
  event: EventEnvelope,
  userId: string,
  d: Pick<NotificationDraft, 'dedupeKey' | 'category' | 'templateKey' | 'vars'>,
  entity: { type: string; id: string },
): NotificationDraft => ({
  source: 'event',
  sourceEventId: event.id,
  priority: 'NORMAL',
  ...d,
  app: 'CUSTOMER',
  audience: { kind: 'users', userIds: [userId] },
  channels: ['PUSH'],
  entityType: entity.type,
  entityId: entity.id,
  data: { entityType: entity.type, entityId: entity.id },
});

/**
 * wallet-service D-71 events → customer notifications. Membership = PROMO (opt-out respected),
 * referral rewards = ACCOUNT. `silent` tier changes (backfill, before launch) and JOINED / CLOSED
 * never notify. Texts list no benefits (none is LIVE until each one's owner builds it).
 * Dedupe on business keys: the tier history key, the deadline, the referral × status.
 */
export const MEMBERSHIP_RULES: Readonly<Record<string, Rule>> = {
  'membership.tier_changed.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as MembershipTierChangedV1;
      const templateKey = TIER_TEMPLATES[d.kind];
      if (d.silent || templateKey === undefined) return [];
      return [
        toUser(
          event,
          d.userId,
          {
            dedupeKey: `membership.tier:${d.changeKey}`,
            category: 'PROMO',
            templateKey,
            vars: {
              tier: tierName(d.toTier),
              fromTier: d.fromTier === null ? '' : tierName(d.fromTier),
              validUntil: d.validUntil === null ? '' : dayText(d.validUntil),
            },
          },
          { type: 'membership', id: d.userId },
        ),
      ];
    },
  },
  'membership.lapse_warning.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as MembershipLapseWarningV1;
      return [
        toUser(
          event,
          d.userId,
          {
            dedupeKey: `membership.lapse:${d.userId}:${d.tierCode}:${d.expiresOn}:${d.reason}`,
            category: 'PROMO',
            templateKey: 'membership.lapse_warning',
            vars: {
              tier: tierName(d.tierCode),
              expiresOn: dayText(d.expiresOn),
              shortfall: d.retainShortfallPaise / 100,
            },
          },
          { type: 'membership', id: d.userId },
        ),
      ];
    },
  },
  'referral.status_changed.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as ReferralStatusChangedV1;
      const entity = { type: 'referral', id: d.referralId };
      if (d.to === 'REWARDED' && d.points !== null)
        return [
          toUser(
            event,
            d.referrerUserId,
            {
              dedupeKey: `referral:${d.referralId}:REWARDED`,
              category: 'ACCOUNT',
              templateKey: 'referral.rewarded',
              vars: {
                points: d.points,
                amount: (d.valuePaise ?? 0) / 100,
                matureOn: d.matureAt === null ? '' : dayText(d.matureAt),
              },
            },
            entity,
          ),
        ];
      if (d.to === 'REVERSED')
        return [
          toUser(
            event,
            d.referrerUserId,
            {
              dedupeKey: `referral:${d.referralId}:REVERSED`,
              category: 'ACCOUNT',
              templateKey: 'referral.reversed',
              vars: {},
            },
            entity,
          ),
        ];
      return [];
    },
  },
};
