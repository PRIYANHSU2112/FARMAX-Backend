import type {
  AdsAdjustmentStatusChangedV1,
  AdsBookingStatusChangedV1,
  AdsHoldExpiringV1,
  AdsLicenceExpiringV1,
  AdsReportReadyV1,
  AdsReviewSlaBreachedV1,
  EventEnvelope,
} from '@farmx/infra/events';

import type { NotificationDraft } from '../notifications/index.js';
import type { Rule } from './events.rules.js';

/**
 * ads-service events (D-73) → the advertiser's own vendor users (permission `vendor_ads.view` at
 * its VENDOR scope) and the staff who must act. Deduped per event id, so a redelivered event never
 * notifies twice. Push + in-app; SMS / WhatsApp wait for DLT (Future).
 */

/** Return / reject codes and pause causes in plain words (codes are the published contract). */
const REASONS: Readonly<Record<string, string>> = {
  'CV-01': 'image size does not match the placement',
  'CV-02': 'file too large or motion too long',
  'CV-03': 'too much text on the image (over 20%)',
  'CV-04': 'a banned word',
  'CV-05': 'a typed price (the app shows the live price)',
  'CV-06': 'a prohibited claim',
  'CV-07': 'a claim beyond the approved label',
  'CV-08': 'product or pack does not match the booking',
  'CV-09': 'logo or brand kit misused',
  'CV-10': 'text unreadable or poor image quality',
  'CV-11': 'linked offer missing or expired',
  'CV-12': 'misleading or unsafe content',
  'AU-01': 'KYC not verified',
  'AU-02': 'licence missing or expired',
  'AU-03': 'product not allowed for your account',
  'AU-04': 'not allowed on FarmX',
  STOCK_OUT: 'out of stock',
  LICENCE: 'licence expired',
  RECALL: 'batch recall',
  CREATIVE: 'creative needs approval',
  PLACEMENT: 'placement closed for the day',
  AUDIENCE: 'audience below 25 farms',
  ADMIN: 'paused by FarmX',
};
const reasons = (codes: readonly string[]) =>
  codes.length === 0 ? 'see the booking' : codes.map((c) => REASONS[c] ?? c).join('; ');

const GATE_PERMISSION: Readonly<Record<string, string>> = {
  AUTHORIZATION: 'ads.authorize',
  VALIDATION: 'ads.validate',
  CLINICAL: 'ads.clinical_review',
};
const GATE_NAME: Readonly<Record<string, string>> = {
  AUTHORIZATION: 'authorisation',
  VALIDATION: 'content check',
  CLINICAL: 'clinical review',
};
const STATUS_GATE: Readonly<Record<string, string>> = {
  PENDING_AUTHORIZATION: 'AUTHORIZATION',
  PENDING_VALIDATION: 'VALIDATION',
  PENDING_CLINICAL: 'CLINICAL',
};

interface BookingTemplate {
  key: string;
  category: 'ORDER' | 'REFUND';
  high?: boolean;
}
/** Vendor-facing template per booking status; DRAFT / HELD are the vendor's own steps. */
const BOOKING_TEMPLATES: Readonly<Record<string, BookingTemplate>> = {
  PENDING_AUTHORIZATION: { key: 'ads.booking_paid', category: 'ORDER' },
  PENDING_CLINICAL: { key: 'ads.booking_clinical', category: 'ORDER' },
  SCHEDULED: { key: 'ads.booking_scheduled', category: 'ORDER' },
  RETURNED: { key: 'ads.booking_returned', category: 'ORDER', high: true },
  REJECTED: { key: 'ads.booking_rejected', category: 'REFUND', high: true },
  RELEASED: { key: 'ads.booking_released', category: 'REFUND', high: true },
  PAUSED: { key: 'ads.booking_paused', category: 'ORDER', high: true },
  COMPLETED: { key: 'ads.booking_completed', category: 'ORDER' },
  CANCELLED: { key: 'ads.booking_cancelled', category: 'REFUND' },
};
/** LIVE and PENDING_VALIDATION depend on where the booking came from. */
const templateOf = (d: AdsBookingStatusChangedV1): BookingTemplate | undefined => {
  if (d.to === 'LIVE')
    return {
      key: d.from === 'PAUSED' ? 'ads.booking_resumed' : 'ads.booking_live',
      category: 'ORDER',
    };
  // From RETURNED it is the vendor's own resubmit: nothing to tell them.
  if (d.to === 'PENDING_VALIDATION')
    return d.from === 'PENDING_AUTHORIZATION'
      ? { key: 'ads.booking_authorised', category: 'ORDER' }
      : undefined;
  return BOOKING_TEMPLATES[d.to];
};

const day = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' });
const time = new Intl.DateTimeFormat('en-IN', { timeStyle: 'short', timeZone: 'Asia/Kolkata' });
const dayText = (value: string) => day.format(new Date(`${value}T12:00:00+05:30`));

/** D-79: ads events carry vendorId (the advertiser's vendor; its own id while unlinked). */
const vendor = (d: { advertiserId: string; vendorId?: string }) => ({
  kind: 'permission' as const,
  permission: 'vendor_ads.view',
  vendorId: d.vendorId ?? d.advertiserId,
});
const bookingData = (bookingId: string, bookingNo: string) => ({
  entityType: 'ad_booking',
  entityId: bookingId,
  data: { entityType: 'ad_booking', entityId: bookingId, bookingNo },
});

export const ADS_RULES: Readonly<Record<string, Rule>> = {
  'ads.booking_status_changed.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as AdsBookingStatusChangedV1;
      const drafts: NotificationDraft[] = [];
      const tpl = templateOf(d);
      if (tpl !== undefined)
        drafts.push({
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `ads.booking:${event.id}`,
          category: tpl.category,
          priority: tpl.high === true ? 'HIGH' : 'NORMAL',
          app: 'VENDOR',
          audience: vendor(d),
          channels: ['PUSH'],
          templateKey: tpl.key,
          vars: { bookingNo: d.bookingNo, reasons: reasons(d.codes) },
          ...bookingData(d.bookingId, d.bookingNo),
        });
      const gate = STATUS_GATE[d.to];
      if (gate !== undefined)
        drafts.push({
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `ads.review:${event.id}`,
          category: 'SYSTEM',
          priority: 'NORMAL',
          app: 'ADMIN',
          audience: { kind: 'permission', permission: GATE_PERMISSION[gate] ?? 'ads.authorize' },
          channels: ['PUSH'],
          templateKey: 'ads.review_waiting',
          vars: { bookingNo: d.bookingNo, gate: GATE_NAME[gate] ?? gate },
          ...bookingData(d.bookingId, d.bookingNo),
        });
      return drafts;
    },
  },
  'ads.review_sla_breached.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as AdsReviewSlaBreachedV1;
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `ads.sla:${d.bookingId}:${d.gate}:${d.slaDueAt}`,
          category: 'SYSTEM',
          priority: 'HIGH',
          app: 'ADMIN',
          audience: { kind: 'permission', permission: GATE_PERMISSION[d.gate] ?? 'ads.authorize' },
          channels: ['PUSH'],
          templateKey: 'ads.review_sla_breached',
          vars: { bookingNo: d.bookingNo, gate: GATE_NAME[d.gate] ?? d.gate },
          ...bookingData(d.bookingId, d.bookingNo),
        },
      ];
    },
  },
  'ads.hold_expiring.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as AdsHoldExpiringV1;
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `ads.hold:${d.bookingId}:${d.holdExpiresAt}`,
          category: 'ORDER',
          priority: 'HIGH',
          app: 'VENDOR',
          audience: vendor(d),
          channels: ['PUSH'],
          templateKey: 'ads.hold_expiring',
          vars: { bookingNo: d.bookingNo, time: time.format(new Date(d.holdExpiresAt)) },
          ...bookingData(d.bookingId, d.bookingNo),
        },
      ];
    },
  },
  'ads.licence_expiring.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as AdsLicenceExpiringV1;
      const expired = d.daysLeft <= 0;
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `ads.licence:${d.advertiserId}:${d.licenceType}:${d.expiresOn}:${expired ? 0 : d.daysLeft}`,
          category: 'ACCOUNT',
          priority: expired ? 'HIGH' : 'NORMAL',
          app: 'VENDOR',
          audience: vendor(d),
          channels: ['PUSH'],
          templateKey: expired ? 'ads.licence_expired' : 'ads.licence_expiring',
          vars: {
            licence: d.licenceType.toLowerCase().replaceAll('_', ' '),
            expiresOn: dayText(d.expiresOn),
            daysLeft: Math.max(d.daysLeft, 0),
          },
          entityType: 'ad_advertiser',
          entityId: d.advertiserId,
          data: { entityType: 'ad_advertiser', entityId: d.advertiserId },
        },
      ];
    },
  },
  'ads.adjustment_status_changed.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as AdsAdjustmentStatusChangedV1;
      const base = {
        source: 'event' as const,
        sourceEventId: event.id,
        dedupeKey: `ads.adjustment:${event.id}`,
        channels: ['PUSH' as const],
        vars: {
          adjustmentNo: d.adjustmentNo,
          kind: d.kind.toLowerCase().replaceAll('_', ' '),
          amount: d.amountPaise / 100,
        },
        entityType: 'ad_adjustment',
        entityId: d.adjustmentId,
        data: { entityType: 'ad_adjustment', entityId: d.adjustmentId },
      };
      // Staff: a second person (Finance / Super Admin) must approve every money move.
      if (d.to === 'PENDING_APPROVAL')
        return [
          {
            ...base,
            category: 'SYSTEM',
            priority: 'NORMAL',
            app: 'ADMIN',
            audience: { kind: 'permission', permission: 'ads.adjust_approve' },
            templateKey: 'ads.adjustment_waiting',
          },
        ];
      const key =
        d.to === 'PAID'
          ? 'ads.wallet_refund_paid'
          : d.to === 'APPROVED'
            ? `ads.${d.kind.toLowerCase()}_approved`
            : undefined;
      if (key === undefined) return [];
      return [
        {
          ...base,
          category: 'REFUND',
          priority: 'NORMAL',
          app: 'VENDOR',
          audience: vendor(d),
          templateKey: key,
        },
      ];
    },
  },
  'ads.report_ready.v1': {
    needsOrder: false,
    build: (event: EventEnvelope): NotificationDraft[] => {
      const d = event.data as AdsReportReadyV1;
      const [from = '', to = ''] = d.period.split('..');
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `ads.report:${d.scheduleId}:${d.period}`,
          category: 'SYSTEM',
          priority: 'LOW',
          app: 'VENDOR',
          audience: { kind: 'users', userIds: [d.userId] },
          channels: ['PUSH'],
          templateKey: 'ads.report_ready',
          vars: { from: dayText(from), to: dayText(to), format: d.format.toUpperCase() },
          entityType: 'ad_report_schedule',
          entityId: d.scheduleId,
          data: { entityType: 'ad_report_schedule', entityId: d.scheduleId, period: d.period },
        },
      ];
    },
  },
};
