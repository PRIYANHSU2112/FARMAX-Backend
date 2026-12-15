import type { EventEnvelope } from '@farmx/infra/events';
import { describe, expect, it } from 'vitest';

import { EVENT_BINDINGS, RULES } from '../../src/features/events/events.rules.js';

const envelope = (data: object): EventEnvelope => ({
  id: 'e-1',
  type: 'vendor.notice.v1',
  version: 1,
  occurredAt: new Date().toISOString(),
  source: 'vendor-service',
  correlationId: 'c',
  data,
});

describe('D-79 vendor.notice.v1', () => {
  it('is bound and reaches only the vendor users holding the permission', () => {
    expect(EVENT_BINDINGS).toContain('vendor.notice.v1');
    const [draft] =
      RULES['vendor.notice.v1']?.build(
        envelope({
          vendorId: 'v1',
          kind: 'tax_invoice',
          permission: 'vendor_finance.view',
          ref: 'inv-1',
          key: 'invoice:inv-1:MISMATCH',
          vars: {
            title: 'Invoice INV-9 does not match',
            body: 'x'.repeat(900),
            link: '/settlements',
            high: 1,
          },
        }),
        null,
      ) ?? [];
    expect(draft?.app).toBe('VENDOR');
    expect(draft?.audience).toEqual({
      kind: 'permission',
      permission: 'vendor_finance.view',
      vendorId: 'v1',
    });
    expect(draft?.priority).toBe('HIGH');
    expect(draft?.channels).toEqual(['PUSH', 'EMAIL']);
    expect(String(draft?.vars.body).length).toBe(500);
    expect(draft?.dedupeKey).toBe('vendor.notice:invoice:inv-1:MISMATCH');
  });

  it('P9: userIds narrows the audience to those users (the assigned rep, digest subscribers)', () => {
    const [draft] =
      RULES['vendor.notice.v1']?.build(
        envelope({
          vendorId: 'v1',
          kind: 'lead',
          permission: 'vendor_leads.view',
          ref: 'b1',
          key: 'lead:b1:assigned',
          vars: { title: 'New lead' },
          userIds: ['u1', 'u1', 'u2'],
        }),
        null,
      ) ?? [];
    expect(draft?.audience).toEqual({ kind: 'users', userIds: ['u1', 'u2'] });
  });
});
