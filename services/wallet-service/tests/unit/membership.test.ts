import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  type AccountState,
  type BenefitRule,
  type FactInput,
  MEMBERSHIP_TRANSITIONS,
  type ProgramRule,
  LIVE_BENEFITS,
  addMonthsIST,
  benefitsAtRisk,
  changeKey,
  counted,
  daysLeftIST,
  decide,
  eodIST,
  istDay,
  joinKey,
  periodOf,
  programProblems,
  retainShortfall,
  spendInWindow,
} from '../../src/features/membership/membership.rules.js';
import { createProgramSchema } from '../../src/features/membership/membership.validation.js';

const L = (n: number) => BigInt(n) * 100_000n; // ₹ lakh → paise
const at = (s: string) => new Date(s);

const PROGRAM: ProgramRule = {
  validityMonths: 12,
  graceDays: 30,
  tiers: [
    { code: 'MEMBER', name: 'Member', rank: 0, thresholdPaise: 0n },
    { code: 'GOLD', name: 'Gold', rank: 1, thresholdPaise: L(5) },
    { code: 'PLATINUM', name: 'Platinum', rank: 2, thresholdPaise: L(20) },
  ],
};
const H = 7;

const fact = (delivered: string, paise: bigint, o: Partial<FactInput> = {}): FactInput => {
  const deliveredAt = at(delivered);
  return {
    deliveredAt,
    settlesAt: new Date(deliveredAt.getTime() + H * 86_400_000),
    netPaidPaise: paise,
    refundedAtDeliveryPaise: 0n,
    refundsPaise: 0n,
    ...o,
  };
};

const gold = (validUntil: string, o: Partial<AccountState> = {}): AccountState => ({
  tierCode: 'GOLD',
  status: 'ACTIVE',
  validUntil: at(validUntil),
  graceUntil: null,
  ...o,
});

describe('counted (order-independent refunds, R2/R18)', () => {
  it('ignores refunds already inside netPaid and subtracts later ones', () => {
    expect(counted({ netPaidPaise: 900n, refundedAtDeliveryPaise: 100n, refundsPaise: 100n })).toBe(
      900n,
    );
    expect(counted({ netPaidPaise: 900n, refundedAtDeliveryPaise: 100n, refundsPaise: 300n })).toBe(
      700n,
    );
    // A pre-delivery refund never seen as an event still counts once.
    expect(counted({ netPaidPaise: 900n, refundedAtDeliveryPaise: 100n, refundsPaise: 0n })).toBe(
      900n,
    );
    expect(counted({ netPaidPaise: 900n, refundedAtDeliveryPaise: 0n, refundsPaise: 5_000n })).toBe(
      0n,
    );
  });
});

describe('IST dates', () => {
  it('end of day IST', () => {
    expect(eodIST(at('2026-03-31T10:00:00Z')).toISOString()).toBe('2026-03-31T18:29:59.999Z');
    // 20:00 UTC on 31 Mar is already 1 Apr in IST.
    expect(eodIST(at('2026-03-31T20:00:00Z')).toISOString()).toBe('2026-04-01T18:29:59.999Z');
  });

  it('adds months on the IST calendar with a month-end clamp', () => {
    expect(istDay(addMonthsIST(at('2027-01-31T06:00:00Z'), 1))).toBe('2027-02-28');
    expect(istDay(addMonthsIST(at('2028-01-31T06:00:00Z'), 1))).toBe('2028-02-29');
    expect(istDay(addMonthsIST(at('2028-02-29T06:00:00Z'), 12))).toBe('2029-02-28');
    expect(istDay(addMonthsIST(at('2026-03-31T06:00:00Z'), -12))).toBe('2025-03-31');
    // 23:30 IST on 31 Jan (18:00 UTC) stays on the IST calendar.
    expect(istDay(addMonthsIST(at('2027-01-31T18:00:00Z'), 1))).toBe('2027-02-28');
  });

  it('days left counts IST calendar days', () => {
    const d = eodIST(at('2026-10-14T06:00:00Z'));
    expect(daysLeftIST(d, at('2026-10-07T03:00:00Z'))).toBe(7);
    expect(daysLeftIST(d, at('2026-10-14T18:00:00Z'))).toBe(0);
  });
});

describe('spendInWindow', () => {
  it('splits settled / pending in (end − 12 months, end]', () => {
    const facts = [
      fact('2025-05-01T06:00:00Z', L(1)), // outside
      fact('2025-08-01T06:00:00Z', L(2)),
      fact('2026-04-28T06:00:00Z', L(3)), // settles 5 May
    ];
    const end = at('2026-05-01T06:00:00Z');
    expect(spendInWindow(facts, end, end)).toEqual({ settled: L(2), pending: L(3) });
    expect(spendInWindow(facts, end, at('2026-05-06T00:00:00Z'))).toEqual({
      settled: L(5),
      pending: 0n,
    });
  });
});

describe('decide (plan §7)', () => {
  const now = at('2026-06-01T06:00:00Z');

  it('upgrades on the window ending now, valid for 12 months to end of day IST', () => {
    const d = decide(
      { tierCode: 'MEMBER', status: 'ACTIVE', validUntil: null, graceUntil: null },
      PROGRAM,
      [fact('2026-05-01T06:00:00Z', L(6))],
      now,
      H,
    );
    expect(d).toMatchObject({ kind: 'UPGRADED', toCode: 'GOLD', status: 'ACTIVE' });
    expect(d !== null && 'validUntil' in d && d.validUntil?.toISOString()).toBe(
      '2027-06-01T18:29:59.999Z',
    );
  });

  it('does nothing before an ACTIVE deadline (anniversary renewal only)', () => {
    expect(decide(gold('2026-12-31T18:29:59.999Z'), PROGRAM, [], now, H)).toBeNull();
  });

  it('renews from the anniversary when the window ending at D reaches the threshold', () => {
    const d = decide(
      gold('2026-05-31T18:29:59.999Z'),
      PROGRAM,
      [fact('2025-09-01T06:00:00Z', L(5))],
      now,
      H,
    );
    expect(d).toMatchObject({ kind: 'RENEWED', toCode: 'GOLD' });
    expect(d !== null && 'validUntil' in d && d.validUntil !== null && istDay(d.validUntil)).toBe(
      '2027-05-31',
    );
  });

  it('WAITs while enough spend is still in its hold at D, then renews (R21)', () => {
    const D = '2026-05-31T18:29:59.999Z';
    const facts = [fact('2025-09-01T06:00:00Z', L(4)), fact('2026-05-30T06:00:00Z', L(1))];
    expect(decide(gold(D), PROGRAM, facts, at('2026-06-02T06:00:00Z'), H)).toMatchObject({
      kind: 'WAIT',
    });
    expect(decide(gold(D), PROGRAM, facts, at('2026-06-07T06:00:00Z'), H)).toMatchObject({
      kind: 'RENEWED',
    });
  });

  it('starts GRACE below the threshold, then DOWNGRADES at graceUntil', () => {
    const D = '2026-05-31T18:29:59.999Z';
    const facts = [fact('2025-09-01T06:00:00Z', L(2))];
    const g = decide(gold(D), PROGRAM, facts, now, H);
    expect(g).toMatchObject({ kind: 'GRACE_STARTED', status: 'GRACE' });
    const grace = g !== null && 'graceUntil' in g ? g.graceUntil : null;
    expect(grace && istDay(grace)).toBe('2026-06-30');
    const down = decide(
      gold(D, { status: 'GRACE', graceUntil: grace }),
      PROGRAM,
      facts,
      at('2026-07-01T06:00:00Z'),
      H,
    );
    expect(down).toMatchObject({ kind: 'DOWNGRADED', toCode: 'MEMBER', validUntil: null });
  });

  it('GRACE requalifies before graceUntil on the window ending at graceUntil', () => {
    const facts = [fact('2025-09-01T06:00:00Z', L(2)), fact('2026-06-02T06:00:00Z', L(3))];
    const d = decide(
      gold('2026-05-31T18:29:59.999Z', {
        status: 'GRACE',
        graceUntil: at('2026-06-30T18:29:59.999Z'),
      }),
      PROGRAM,
      facts,
      at('2026-06-10T06:00:00Z'),
      H,
    );
    expect(d).toMatchObject({ kind: 'RENEWED', status: 'ACTIVE', graceUntil: null });
  });

  it('the shown shortfall uses the same window as the decision', () => {
    const a = gold('2026-06-20T18:29:59.999Z');
    const facts = [fact('2025-09-01T06:00:00Z', L(3)), fact('2026-05-30T06:00:00Z', L(1))];
    expect(retainShortfall(a, PROGRAM, facts, now)?.shortfall).toBe(L(1));
  });
});

describe('keys + benefits + publish rules', () => {
  it('history keys come from the account version, never a date (R4)', () => {
    expect(changeKey('u', 3)).toBe('u:v3');
    expect(joinKey('u')).toBe('join:u');
  });

  it('benefits at risk = missing or worse in the fallback tier', () => {
    const b = (o: Partial<BenefitRule>): BenefitRule => ({
      type: 'PRICE_DISCOUNT_PCT',
      label: 'x',
      lapseLabel: null,
      percentBp: null,
      amountPaise: null,
      quantity: null,
      period: 'NONE',
      minOrderPaise: null,
      hoursEarly: null,
      deliveryMode: null,
      maxWeightGrams: null,
      maxDistanceKm: null,
      coldPercentBp: null,
      afterQuotaPercentBp: null,
      ...o,
    });
    const current = [
      b({ percentBp: 300 }),
      b({ type: 'FREE_TELE_CONSULT', quantity: 2, period: 'QUARTER' }),
      b({ type: 'PRIORITY_FULFILMENT' }),
    ];
    const fallback = [
      b({ percentBp: 200 }),
      b({ type: 'FREE_TELE_CONSULT', quantity: 8, period: 'TIER_YEAR' }),
    ];
    expect(benefitsAtRisk(current, fallback).map((x) => x.type)).toEqual([
      'PRICE_DISCOUNT_PCT',
      'PRIORITY_FULFILMENT',
    ]);
  });

  it('publish rules', () => {
    const draft = { ...PROGRAM, lapseNoticeDays: 7 };
    expect(programProblems(draft, { holdDays: 7, previousCodes: ['MEMBER', 'GOLD'] })).toEqual([]);
    const bad = programProblems(
      {
        ...draft,
        graceDays: 3,
        tiers: [
          PROGRAM.tiers[0],
          { ...PROGRAM.tiers[1], thresholdPaise: 0n },
        ] as ProgramRule['tiers'],
      },
      { holdDays: 7, previousCodes: ['PLATINUM'] },
    );
    expect(bad.join(' | ')).toMatch(/rise strictly.*PLATINUM.*points hold/);
  });
});

describe('status machine = DB trigger', () => {
  it('MEMBERSHIP_TRANSITIONS matches membership_account_transition_guard', () => {
    const sql = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../packages/database/prisma/migrations/20261231200200_membership/migration.sql',
          import.meta.url,
        ),
      ),
      'utf8',
    );
    const body =
      /membership_account_transition_guard[\s\S]*?NOT IN \(([\s\S]*?)\)/.exec(sql)?.[1] ?? '';
    const db = [...body.matchAll(/'(\w+)>(\w+)'/g)].map((m) => `${m[1]}>${m[2]}`).sort();
    const code = Object.entries(MEMBERSHIP_TRANSITIONS)
      .flatMap(([from, tos]) => tos.map((to) => `${from}>${to}`))
      .sort();
    expect(db).toEqual(code);
  });
});

describe('D-72 benefits: CUSTOM, LIVE set, periods', () => {
  const rule = (o: Partial<BenefitRule>): BenefitRule => ({
    type: 'CUSTOM',
    label: 'x',
    lapseLabel: null,
    percentBp: null,
    amountPaise: null,
    quantity: null,
    period: 'NONE',
    minOrderPaise: null,
    hoursEarly: null,
    deliveryMode: null,
    maxWeightGrams: null,
    maxDistanceKm: null,
    coldPercentBp: null,
    afterQuotaPercentBp: null,
    ...o,
  });

  it('CUSTOM benefits match by label in the lapse list', () => {
    const current = [rule({ label: 'Account manager' }), rule({ label: 'Farm visit' })];
    const fallback = [rule({ label: 'Account manager' })];
    expect(benefitsAtRisk(current, fallback).map((x) => x.label)).toEqual(['Farm visit']);
  });

  it('LIVE = the benefits an owner service applies, plus CUSTOM', () => {
    expect([...LIVE_BENEFITS].sort()).toEqual([
      'CUSTOM',
      'FREE_FREIGHT',
      'FREE_TELE_CONSULT',
      'PRICE_DISCOUNT_PCT',
      'PRIORITY_FULFILMENT',
    ]);
  });

  it('D-80 delivery benefit at risk: fewer a month, a lower weight or a minimum order', () => {
    const ff = (o: Partial<BenefitRule> = {}) =>
      rule({ type: 'FREE_FREIGHT', quantity: 4, period: 'MONTH', maxWeightGrams: 50_000, ...o });
    const worse = (o: Partial<BenefitRule>) => benefitsAtRisk([ff()], [ff(o)]).length === 1;
    expect(worse({})).toBe(false);
    expect(worse({ quantity: null, period: 'NONE' })).toBe(false); // every order is free
    expect(worse({ maxWeightGrams: null })).toBe(false);
    expect(worse({ quantity: 12, period: 'QUARTER' })).toBe(false);
    expect(worse({ quantity: 3 })).toBe(true);
    expect(worse({ maxWeightGrams: 25_000 })).toBe(true);
    expect(worse({ minOrderPaise: 99_900n })).toBe(true);
    expect(worse({ deliveryMode: 'PERCENT', percentBp: 5_000 })).toBe(true);
  });

  it('D-80 MONTH period is the IST calendar month', () => {
    // 31 Dec 2026 20:00 UTC = 1 Jan 2027 01:30 IST.
    expect(periodOf('MONTH', at('2026-12-31T20:00:00Z'), null)).toEqual({
      key: '2027-01',
      resetsOn: '2027-02-01',
    });
    expect(periodOf('MONTH', at('2026-12-31T10:00:00Z'), null)).toEqual({
      key: '2026-12',
      resetsOn: '2027-01-01',
    });
  });

  it('periods: IST quarter, tier year (validUntil day), none', () => {
    // 31 Dec 2026 20:00 UTC = 1 Jan 2027 01:30 IST → Q1 2027.
    expect(periodOf('QUARTER', at('2026-12-31T20:00:00Z'), null)).toEqual({
      key: '2027-Q1',
      resetsOn: '2027-04-01',
    });
    expect(periodOf('QUARTER', at('2026-12-05T10:00:00Z'), null)).toEqual({
      key: '2026-Q4',
      resetsOn: '2027-01-01',
    });
    const validUntil = eodIST(at('2027-03-31T06:00:00Z'));
    expect(periodOf('TIER_YEAR', at('2026-12-05T10:00:00Z'), validUntil)).toEqual({
      key: 'ty:2027-03-31',
      resetsOn: '2027-04-01',
    });
    expect(periodOf('NONE', at('2026-12-05T10:00:00Z'), null)).toEqual({
      key: 'all',
      resetsOn: null,
    });
  });

  it('Joi: CUSTOM carries no numbers and may repeat with different labels', () => {
    const body = (benefits: object[]) => ({
      reason: 'Launch tiers',
      tiers: [
        { code: 'MEMBER', name: 'Member', rank: 0, thresholdPaise: 0, benefits: [] },
        { code: 'GOLD', name: 'Gold', rank: 1, thresholdPaise: 100, benefits },
      ],
    });
    const check = (benefits: object[]) =>
      createProgramSchema.body.validate(body(benefits)).error?.message;
    expect(
      check([
        { type: 'CUSTOM', label: 'Account manager' },
        { type: 'CUSTOM', label: 'Farm visit' },
      ]),
    ).toBeUndefined();
    expect(check([{ type: 'CUSTOM', label: 'Account manager', percentBp: 100 }])).toMatch(
      /percentBp/,
    );
    expect(
      check([
        { type: 'CUSTOM', label: 'Same' },
        { type: 'CUSTOM', label: 'Same' },
      ]),
    ).toMatch(/duplicate/);
    expect(
      check([
        { type: 'PRICE_DISCOUNT_PCT', label: 'Two pc', percentBp: 100 },
        { type: 'PRICE_DISCOUNT_PCT', label: 'Three pc', percentBp: 200 },
      ]),
    ).toMatch(/duplicate/);
  });
});
