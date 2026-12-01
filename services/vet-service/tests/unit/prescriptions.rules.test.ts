import { describe, expect, it } from 'vitest';

import type { ClinicalFacts } from '../../src/adapters/product-client.js';
import { RxSigner } from '../../src/adapters/signing.js';
import {
  ceil3,
  computeQuantity,
  dosingDaysOf,
  moleculeOf,
  safeDates,
  shortHash,
  signedPayloadOf,
  unacknowledged,
  warningsFor,
  withdrawalOf,
} from '../../src/features/prescriptions/prescriptions.rules.js';

const enro = {
  packUnit: 'KG',
  ingredients: [
    { name: 'Enrofloxacin', strength: '200.0000', unit: 'MG', perQuantity: '1.0000', perUnit: 'G' },
  ],
};

describe('quantity formulas (#13)', () => {
  it('Figma: 20 mg/kg × 1.6 kg × 15,200 birds × 5 days ÷ 200 mg/g = 12.160 kg', () => {
    const q = computeQuantity({
      doseUnit: 'MG_PER_KG_PER_DAY',
      dose: 20,
      frequency: 'DAILY',
      durationDays: 5,
      treatedBirds: 15_200,
      avgWeightKg: 1.6,
      waterLitresPerDay: null,
      feedKgPerDay: null,
      product: enro,
    });
    expect(q).toMatchObject({ ok: true, qty: '12.160' });
    if (q.ok) expect(q.formula).toContain('2,432,000 mg');
  });

  it('Figma: 1 ml / 4 L (0.25 ml/L) × 3,800 L/day × 5 days = 4.750 L', () => {
    const q = computeQuantity({
      doseUnit: 'ML_PER_L_WATER',
      dose: 0.25,
      frequency: 'DAILY',
      durationDays: 5,
      treatedBirds: 15_200,
      avgWeightKg: null,
      waterLitresPerDay: 3800,
      feedKgPerDay: null,
      product: { packUnit: 'L', ingredients: [] },
    });
    expect(q).toMatchObject({ ok: true, qty: '4.750' });
  });

  it('per dose multiplies by times per day; alternate days halve the dosing days', () => {
    const base = {
      dose: 10,
      durationDays: 4,
      treatedBirds: 1000,
      avgWeightKg: 2,
      waterLitresPerDay: null,
      feedKgPerDay: null,
      product: enro,
    };
    const day = computeQuantity({
      ...base,
      doseUnit: 'MG_PER_KG_PER_DAY',
      frequency: 'TWICE_DAILY',
    });
    const dose = computeQuantity({
      ...base,
      doseUnit: 'MG_PER_KG_PER_DOSE',
      frequency: 'TWICE_DAILY',
    });
    expect(day.ok && dose.ok && Number(dose.qty) / Number(day.qty)).toBe(2);
    expect(dosingDaysOf('ALTERNATE_DAYS', 5)).toBe(3);
    expect(dosingDaysOf('ONCE', 7)).toBe(1);
  });

  it('vaccines: 1 dose per bird × 15,200 birds once = 15,200 doses', () => {
    const q = computeQuantity({
      doseUnit: 'DOSE_PER_BIRD',
      dose: 1,
      frequency: 'ONCE',
      durationDays: 1,
      treatedBirds: 15_200,
      avgWeightKg: null,
      waterLitresPerDay: null,
      feedKgPerDay: null,
      product: { packUnit: 'DOSE', ingredients: [] },
    });
    expect(q).toMatchObject({ ok: true, qty: '15200.000' });
  });

  it('missing weight / water, or no convertible unit → the vet must give it', () => {
    const base = {
      dose: 20,
      frequency: 'DAILY' as const,
      durationDays: 5,
      treatedBirds: 100,
      waterLitresPerDay: null,
      feedKgPerDay: null,
    };
    expect(
      computeQuantity({ ...base, doseUnit: 'MG_PER_KG_PER_DAY', avgWeightKg: null, product: enro }),
    ).toMatchObject({ ok: false, field: 'avgWeightKg' });
    expect(
      computeQuantity({
        ...base,
        doseUnit: 'ML_PER_L_WATER',
        avgWeightKg: null,
        product: { packUnit: 'L', ingredients: [] },
      }),
    ).toMatchObject({ ok: false, field: 'waterLitresPerDay' });
    expect(
      computeQuantity({
        ...base,
        doseUnit: 'MG_PER_KG_PER_DAY',
        avgWeightKg: 2,
        product: { ...enro, packUnit: 'VIAL' },
      }),
    ).toMatchObject({ ok: false, field: 'quantityOverride' });
  });

  it('rounds UP to 3 decimals', () => {
    expect(ceil3(12.1601)).toBe('12.161');
    expect(ceil3(12.16)).toBe('12.160');
  });
});

describe('withdrawal (label or higher; null is never 0)', () => {
  it('label value by default; only raisable', () => {
    expect(withdrawalOf(5, undefined)).toEqual({ ok: true, days: 5 });
    expect(withdrawalOf(5, 7)).toEqual({ ok: true, days: 7 });
    expect(withdrawalOf(5, 3).ok).toBe(false);
  });
  it('not stated on the label → the vet must enter it (0 allowed only when stated)', () => {
    expect(withdrawalOf(null, undefined).ok).toBe(false);
    expect(withdrawalOf(null, 0)).toEqual({ ok: true, days: 0 });
  });
});

const product = (over: Partial<ClinicalFacts> = {}): ClinicalFacts => ({
  variantId: 'v1',
  productId: 'p1',
  productName: 'Enro 20',
  variantName: '1 kg',
  genericName: null,
  manufacturerName: null,
  packSize: '1.000',
  packUnit: 'KG',
  dosageForm: null,
  routes: ['WATER'],
  species: ['CHICKEN'],
  ingredients: [],
  withdrawalMeatDays: 8,
  withdrawalEggDays: 5,
  isAntimicrobial: true,
  isPrescriptionRequired: true,
  imageUrl: null,
  isActive: true,
  ...over,
});

describe('warnings', () => {
  const speciesFor = { LAYER: ['CHICKEN', 'POULTRY'] };
  it('duplicate therapy, off-label species / route, configured interactions', () => {
    const w = warningsFor({
      lines: [
        {
          lineNo: 1,
          molecules: ['enrofloxacin'],
          route: 'WATER',
          product: product(),
          birdTypes: ['LAYER'],
        },
        {
          lineNo: 2,
          molecules: ['tylosin'],
          route: 'INJECTION',
          product: product({ productName: 'Tylo', species: ['CATTLE'] }),
          birdTypes: ['LAYER'],
        },
      ],
      liveRx: [{ rxId: 'r1', rxNo: 'RX-26-0001', molecules: ['enrofloxacin'] }],
      interactions: [{ a: 'Enrofloxacin', b: 'tylosin', note: 'reduced effect' }],
      speciesFor,
    });
    expect(w.map((x) => `${x.type}:${String(x.lineNo)}`).sort()).toEqual([
      'DUPLICATE_THERAPY:1',
      'INTERACTION:1',
      'OFF_LABEL:2',
      'OFF_LABEL:2',
    ]);
    expect(
      unacknowledged(w, [
        { type: 'DUPLICATE_THERAPY', lineNo: 1, overrideReason: 'Escalated dose' },
      ]),
    ).toHaveLength(3);
    expect(
      unacknowledged(
        w,
        w.map((x) => ({
          type: x.type,
          ...(x.lineNo === null ? {} : { lineNo: x.lineNo }),
          overrideReason: 'short',
        })),
      ),
    ).toHaveLength(0);
    expect(
      unacknowledged(
        w,
        w.map((x) => ({
          type: x.type,
          ...(x.lineNo === null ? {} : { lineNo: x.lineNo }),
          overrideReason: 'no',
        })),
      ),
    ).toHaveLength(4);
  });
  it('molecule names ignore salts and case', () => {
    expect(moleculeOf('Enrofloxacin HCl')).toBe('enrofloxacin');
    expect(moleculeOf('Doxycycline Hydrochloride')).toBe('doxycycline');
  });
});

describe('signing (#52)', () => {
  const signer = new RxSigner({
    RX_SIGNING_KEYS:
      'a:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,b:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    RX_SIGNING_KID: 'b',
  });
  const input = {
    rxNo: 'RX-26-2296',
    farmId: 'f',
    vetId: 'v',
    vetRegistration: { council: 'APSVC', no: '4471' },
    consultationId: null,
    issuedAt: new Date('2026-11-28T05:30:00.000Z'),
    validTill: '2026-12-28',
    provisionalDiagnosis: 'CRD',
    isAntimicrobial: true,
    flocks: [
      {
        flockId: 'b',
        shedName: 'Shed 2',
        birdType: 'LAYER',
        strengthSnapshot: 9000,
        affectedCount: 9000,
      },
      {
        flockId: 'a',
        shedName: 'Shed 1',
        birdType: 'LAYER',
        strengthSnapshot: 6200,
        affectedCount: 6200,
      },
    ],
    items: [
      {
        lineNo: 1,
        variantId: 'x',
        productName: 'Enro',
        activeText: 'Enro 200mg/g',
        dose: '20.000',
        doseUnit: 'MG_PER_KG_PER_DAY',
        route: 'WATER',
        frequency: 'DAILY',
        durationDays: 5,
        prescribedQty: '12.160',
        packUnit: 'KG',
        withdrawalEggDays: 5,
        withdrawalMeatDays: 8,
      },
    ],
  };
  it('same hash whatever the key / array order; strings for decimals and dates', () => {
    const a = signedPayloadOf(input);
    const b = signedPayloadOf({ ...input, flocks: [...input.flocks].reverse() });
    expect(signer.sign(a).hash).toBe(signer.sign(b).hash);
    expect(JSON.stringify(a)).not.toMatch(/"dose":\d/);
    expect(a.issuedAt).toBe('2026-11-28T05:30:00.000Z');
  });
  it('verifies with old kids; any change breaks it', () => {
    const p = signedPayloadOf(input);
    const s = signer.sign(p);
    expect(s.kid).toBe('b');
    expect(signer.verify(p, s.kid, s.hash)).toBe(true);
    expect(signer.verify({ ...p, validTill: '2026-12-29' }, s.kid, s.hash)).toBe(false);
    expect(signer.verify(p, 'zz', s.hash)).toBe(false);
    expect(shortHash(s.hash)).toMatch(/^[0-9a-f]{6}…[0-9a-f]{4}$/);
  });
  it('share tokens: signed id, tamper → null', () => {
    const id = '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9001';
    const t = signer.token(id);
    expect(signer.tokenId(t)).toBe(id);
    expect(signer.tokenId(t.replace(/.$/, (c) => (c === '0' ? '1' : '0')))).toBeNull();
    expect(signer.tokenId('nope')).toBeNull();
  });
});

describe('safe dates', () => {
  it('last dose = start + longest course − 1; safe = last dose + days', () => {
    expect(
      safeDates('2026-11-28', [
        { durationDays: 5, withdrawalEggDays: 5, withdrawalMeatDays: 8 },
        { durationDays: 3, withdrawalEggDays: 0, withdrawalMeatDays: 10 },
      ]),
    ).toEqual({
      lastDoseOn: '2026-12-02',
      eggsSafeOn: '2026-12-07',
      meatSafeOn: '2026-12-12',
    });
  });
});
