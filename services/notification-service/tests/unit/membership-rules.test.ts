import { readFileSync } from 'node:fs';

import type { EventEnvelope } from '@farmx/infra/events';
import { describe, expect, it } from 'vitest';

import { EVENT_BINDINGS, RULES } from '../../src/features/events/events.rules.js';
import {
  formatVariables,
  placeholdersOf,
} from '../../src/features/templates/templates.renderer.js';
import type { VariableDef } from '../../src/features/templates/templates.types.js';

const envelope = (type: string, data: object): EventEnvelope => ({
  id: `e-${type}`,
  type,
  version: 1,
  occurredAt: new Date().toISOString(),
  source: 'wallet-service',
  correlationId: 'c',
  data,
});
const build = (type: string, data: object) => RULES[type]?.build(envelope(type, data), null) ?? [];

const tier = (kind: string, o: object = {}) => ({
  userId: 'u',
  kind,
  fromTier: 'MEMBER',
  toTier: 'GOLD',
  validUntil: '2027-05-31T18:29:59.999Z',
  silent: false,
  changeKey: 'u:v3',
  ...o,
});
const referral = (to: string, o: object = {}) => ({
  referralId: 'r',
  referrerUserId: 'ref',
  refereeUserId: 'new',
  from: 'ATTACHED',
  to,
  points: null,
  valuePaise: null,
  matureAt: null,
  ...o,
});

/** key → { text, defs } from the D-71 template migration. */
const templates = (() => {
  const sql = readFileSync(
    new URL(
      '../../../../packages/database/prisma/migrations/20261231200400_notification_membership/migration.sql',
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

describe('membership + referral notification rules (D-71 M5)', () => {
  const drafts = [
    ...['UPGRADED', 'RENEWED', 'GRACE_STARTED'].flatMap((k) =>
      build('membership.tier_changed.v1', tier(k)),
    ),
    ...build(
      'membership.tier_changed.v1',
      tier('DOWNGRADED', { fromTier: 'GOLD', toTier: 'MEMBER', validUntil: null }),
    ),
    ...build('membership.lapse_warning.v1', {
      userId: 'u',
      tierCode: 'GOLD',
      expiresOn: '2027-05-31',
      retainShortfallPaise: 1_250_000,
      reason: 'NOTICE',
    }),
    ...build(
      'referral.status_changed.v1',
      referral('REWARDED', {
        points: 2_000,
        valuePaise: 20_000,
        matureAt: '2026-12-12T10:00:00.000Z',
      }),
    ),
    ...build('referral.status_changed.v1', referral('REVERSED', { from: 'REWARDED' })),
  ];

  it('binds the three events; every draft renders against its seeded template', () => {
    for (const t of [
      'membership.tier_changed.v1',
      'membership.lapse_warning.v1',
      'referral.status_changed.v1',
    ])
      expect(EVENT_BINDINGS).toContain(t);
    expect(drafts).toHaveLength(7);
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

  it('tier: PROMO to the customer, IST dates, deduped on the history key', () => {
    expect(drafts[0]).toMatchObject({
      category: 'PROMO',
      app: 'CUSTOMER',
      audience: { kind: 'users', userIds: ['u'] },
      templateKey: 'membership.upgraded',
      dedupeKey: 'membership.tier:u:v3',
      vars: { tier: 'Gold', validUntil: '31 May 2027' },
    });
    expect(drafts[4]).toMatchObject({
      templateKey: 'membership.lapse_warning',
      dedupeKey: 'membership.lapse:u:GOLD:2027-05-31:NOTICE',
      vars: { expiresOn: '31 May 2027', shortfall: 12_500 },
    });
  });

  it('silent changes, JOINED and CLOSED never notify', () => {
    expect(build('membership.tier_changed.v1', tier('UPGRADED', { silent: true }))).toEqual([]);
    expect(build('membership.tier_changed.v1', tier('JOINED'))).toEqual([]);
    expect(build('membership.tier_changed.v1', tier('CLOSED'))).toEqual([]);
  });

  it('referral: ACCOUNT to the referrer on REWARDED / REVERSED only', () => {
    expect(drafts[5]).toMatchObject({
      category: 'ACCOUNT',
      audience: { kind: 'users', userIds: ['ref'] },
      dedupeKey: 'referral:r:REWARDED',
      vars: { points: 2_000, amount: 200, matureOn: '12 Dec 2026' },
    });
    for (const to of ['ATTACHED', 'ON_HOLD', 'EXPIRED', 'REJECTED', 'CANCELLED'])
      expect(build('referral.status_changed.v1', referral(to))).toEqual([]);
  });
});
