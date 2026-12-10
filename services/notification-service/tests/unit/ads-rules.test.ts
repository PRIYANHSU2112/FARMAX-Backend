import { readFileSync } from 'node:fs';

import type { EventEnvelope } from '@farmx/infra/events';
import { describe, expect, it } from 'vitest';

import { EVENT_BINDINGS, RULES } from '../../src/features/events/events.rules.js';
import {
  formatVariables,
  placeholdersOf,
} from '../../src/features/templates/templates.renderer.js';
import type { VariableDef } from '../../src/features/templates/templates.types.js';

let seq = 0;
const envelope = (type: string, data: object): EventEnvelope => ({
  id: `e-${String(++seq)}`,
  type,
  version: 1,
  occurredAt: new Date().toISOString(),
  source: 'ads-service',
  correlationId: 'c',
  data,
});
const build = (type: string, data: object) => RULES[type]?.build(envelope(type, data), null) ?? [];
const status = (
  from: string | null,
  to: string,
  codes: string[] = [],
  gate: string | null = null,
) =>
  build('ads.booking_status_changed.v1', {
    bookingId: 'b',
    bookingNo: 'AD-26-0318',
    advertiserId: 'adv',
    placementCode: 'P1_HOME_HERO',
    from,
    to,
    codes,
    gate,
  });
const adjustment = (kind: string, from: string | null, to: string) =>
  build('ads.adjustment_status_changed.v1', {
    adjustmentId: 'j',
    adjustmentNo: 'ADJ-26-0001',
    advertiserId: 'adv',
    kind,
    from,
    to,
    amountPaise: 150_000,
  });

const templates = (() => {
  const sql = readFileSync(
    new URL(
      '../../../../packages/database/prisma/migrations/20261231211000_notification_ads/migration.sql',
      import.meta.url,
    ),
    'utf8',
  );
  const rows = sql.matchAll(
    /'([a-z_.]+)', 'IN_APP', '((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*'(\[[^']*\])'/g,
  );
  return new Map(
    [...rows].map((m) => [
      m[1] ?? '',
      { text: `${m[2] ?? ''} ${m[3] ?? ''}`, defs: JSON.parse(m[4] ?? '[]') as VariableDef[] },
    ]),
  );
})();

describe('ads notification rules (D-73)', () => {
  const drafts = [
    ...status('HELD', 'PENDING_AUTHORIZATION'),
    ...status('PENDING_AUTHORIZATION', 'PENDING_VALIDATION', [], 'AUTHORIZATION'),
    ...status('PENDING_VALIDATION', 'PENDING_CLINICAL', [], 'VALIDATION'),
    ...status('PENDING_CLINICAL', 'SCHEDULED', [], 'CLINICAL'),
    ...status('PENDING_VALIDATION', 'RETURNED', ['CV-03', 'CV-06'], 'VALIDATION'),
    ...status('PENDING_AUTHORIZATION', 'REJECTED', ['AU-02'], 'AUTHORIZATION'),
    ...status('RETURNED', 'RELEASED'),
    ...status('SCHEDULED', 'LIVE'),
    ...status('LIVE', 'PAUSED', ['STOCK_OUT', 'ADMIN']),
    ...status('PAUSED', 'LIVE'),
    ...status('LIVE', 'COMPLETED'),
    ...status('SCHEDULED', 'CANCELLED'),
    ...build('ads.review_sla_breached.v1', {
      bookingId: 'b',
      bookingNo: 'AD-26-0318',
      gate: 'VALIDATION',
      slaDueAt: '2026-12-21T08:30:00.000Z',
    }),
    ...build('ads.hold_expiring.v1', {
      bookingId: 'b',
      bookingNo: 'AD-26-0318',
      advertiserId: 'adv',
      holdExpiresAt: '2026-12-21T08:30:00.000Z',
    }),
    ...[60, 0].flatMap((daysLeft) =>
      build('ads.licence_expiring.v1', {
        advertiserId: 'adv',
        licenceType: 'DRUG_LICENCE',
        expiresOn: '2027-02-19',
        daysLeft,
      }),
    ),
    ...adjustment('CREDIT', null, 'PENDING_APPROVAL'),
    ...adjustment('CREDIT', 'PENDING_APPROVAL', 'APPROVED'),
    ...adjustment('MAKE_GOOD', 'PENDING_APPROVAL', 'APPROVED'),
    ...adjustment('WALLET_REFUND', 'PENDING_APPROVAL', 'APPROVED'),
    ...adjustment('WALLET_REFUND', 'APPROVED', 'PAID'),
    ...build('ads.report_ready.v1', {
      scheduleId: 's',
      advertiserId: 'adv',
      userId: 'u',
      period: '2026-12-01..2026-12-07',
      format: 'xlsx',
    }),
  ];

  it('binds every ads event; each draft renders against its seeded template', () => {
    for (const t of [
      'ads.booking_status_changed.v1',
      'ads.review_sla_breached.v1',
      'ads.hold_expiring.v1',
      'ads.licence_expiring.v1',
      'ads.adjustment_status_changed.v1',
      'ads.report_ready.v1',
    ])
      expect(EVENT_BINDINGS).toContain(t);
    expect(EVENT_BINDINGS).not.toContain('ads.refund_requested.v1');
    expect(templates.size).toBe(23);
    expect(new Set(drafts.map((d) => d.templateKey))).toEqual(new Set(templates.keys()));
    for (const d of drafts) {
      const tpl = templates.get(d.templateKey);
      expect(tpl, d.templateKey).toBeDefined();
      if (tpl === undefined) continue;
      const names = tpl.defs.map((v) => v.name);
      for (const p of placeholdersOf(tpl.text))
        expect(names, `${d.templateKey}: {{${p}}}`).toContain(p);
      expect(() => formatVariables(tpl.defs, d.vars), d.templateKey).not.toThrow();
    }
  });

  it("vendor drafts reach only that advertiser's vendor users; staff get their gate", () => {
    const [vendor, staff] = status('HELD', 'PENDING_AUTHORIZATION');
    expect(vendor).toMatchObject({
      app: 'VENDOR',
      category: 'ORDER',
      audience: { kind: 'permission', permission: 'vendor_ads.view', vendorId: 'adv' },
      templateKey: 'ads.booking_paid',
      entityType: 'ad_booking',
      entityId: 'b',
    });
    expect(staff).toMatchObject({
      app: 'ADMIN',
      audience: { kind: 'permission', permission: 'ads.authorize' },
      templateKey: 'ads.review_waiting',
      vars: { gate: 'authorisation' },
    });
    expect(status('PENDING_VALIDATION', 'PENDING_CLINICAL')[1]).toMatchObject({
      audience: { permission: 'ads.clinical_review' },
    });
  });

  it('reasons in plain words; own steps and resubmits stay silent to the vendor', () => {
    const [returned] = status('PENDING_VALIDATION', 'RETURNED', ['CV-03', 'CV-06']);
    expect(returned).toMatchObject({
      priority: 'HIGH',
      vars: { reasons: 'too much text on the image (over 20%); a prohibited claim' },
    });
    expect(status('DRAFT', 'HELD')).toEqual([]);
    expect(status('HELD', 'DRAFT')).toEqual([]);
    // Resubmit: the vendor did it; only the content checker hears.
    const resubmit = status('RETURNED', 'PENDING_VALIDATION');
    expect(resubmit.map((d) => d.app)).toEqual(['ADMIN']);
    expect(status('PAUSED', 'LIVE')[0]?.templateKey).toBe('ads.booking_resumed');
  });

  it('money: staff approve, vendor hears approved / paid; rejections stay internal', () => {
    expect(adjustment('CREDIT', null, 'PENDING_APPROVAL')[0]).toMatchObject({
      app: 'ADMIN',
      audience: { kind: 'permission', permission: 'ads.adjust_approve' },
      vars: { amount: 1500, kind: 'credit' },
    });
    expect(adjustment('CREDIT', 'PENDING_APPROVAL', 'REJECTED')).toEqual([]);
    expect(adjustment('WALLET_REFUND', 'APPROVED', 'CANCELLED')).toEqual([]);
  });

  it('SLA breach dedupes per gate and due time; a licence step per days-left', () => {
    const e = {
      bookingId: 'b',
      bookingNo: 'AD-26-0318',
      gate: 'CLINICAL',
      slaDueAt: '2026-12-21T08:30:00.000Z',
    };
    expect(build('ads.review_sla_breached.v1', e)[0]?.dedupeKey).toBe(
      build('ads.review_sla_breached.v1', e)[0]?.dedupeKey,
    );
    const lic = (daysLeft: number) =>
      build('ads.licence_expiring.v1', {
        advertiserId: 'adv',
        licenceType: 'DRUG_LICENCE',
        expiresOn: '2027-02-19',
        daysLeft,
      })[0];
    expect(lic(30)?.vars).toEqual({
      licence: 'drug licence',
      expiresOn: '19 Feb 2027',
      daysLeft: 30,
    });
    expect(lic(-2)).toMatchObject({ templateKey: 'ads.licence_expired', priority: 'HIGH' });
  });
});
