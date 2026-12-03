import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { receiptProblem, verifyReceipt } from '../../src/adapters/media-client.js';
import { PiiCrypto } from '../../src/adapters/pii-crypto.js';
import { indiaToday } from '../../src/middleware/http.js';
import {
  DOC_RULES,
  type StandingDoc,
  computeEligibility,
  maskNumber,
  normaliseNumber,
} from '../../src/features/documents/documents.rules.js';
import { SETTING_DEFAULTS, SETTING_SCHEMAS } from '../../src/features/settings/settings.rules.js';

const RULES = SETTING_DEFAULTS.eligibility;
const TODAY = '2026-12-02';
const d = (docType: string, status: 'VERIFIED' | 'EXPIRED', validUntil: string | null) =>
  ({
    docType,
    status,
    validUntil: validUntil === null ? null : new Date(`${validUntil}T00:00:00.000Z`),
  }) satisfies StandingDoc;
const LIVE = { refrigerated: false, deleted: false };

describe('computeEligibility (D-67 documents → trips)', () => {
  it('a new driver lacks every required document', () => {
    expect(computeEligibility('DRIVER', [], RULES, LIVE, TODAY)).toEqual({
      eligible: false,
      coldEligible: false,
      reasons: ['DRIVING_LICENCE_MISSING', 'AADHAAR_MISSING', 'COLD_CHAIN_TRAINING_MISSING'],
      validUntil: null,
    });
  });

  it('licence + Aadhaar = eligible; cold also needs the training; validUntil = first expiry', () => {
    const docs = [d('DRIVING_LICENCE', 'VERIFIED', '2031-05-14'), d('AADHAAR', 'VERIFIED', null)];
    expect(computeEligibility('DRIVER', docs, RULES, LIVE, TODAY)).toEqual({
      eligible: true,
      coldEligible: false,
      reasons: ['COLD_CHAIN_TRAINING_MISSING'],
      validUntil: new Date('2031-05-14T00:00:00.000Z'),
    });
    const cold = [...docs, d('COLD_CHAIN_TRAINING', 'VERIFIED', '2027-01-31')];
    expect(computeEligibility('DRIVER', cold, RULES, LIVE, TODAY)).toMatchObject({
      eligible: true,
      coldEligible: true,
      reasons: [],
      validUntil: new Date('2027-01-31T00:00:00.000Z'),
    });
  });

  it('valid through its last day; the day after it is EXPIRED (also before the expiry job ran)', () => {
    const docs = (until: string) => [
      d('DRIVING_LICENCE', 'VERIFIED', until),
      d('AADHAAR', 'VERIFIED', null),
    ];
    expect(computeEligibility('DRIVER', docs(TODAY), RULES, LIVE, TODAY).eligible).toBe(true);
    expect(computeEligibility('DRIVER', docs('2026-12-01'), RULES, LIVE, TODAY).reasons).toContain(
      'DRIVING_LICENCE_EXPIRED',
    );
    const expired = [d('DRIVING_LICENCE', 'EXPIRED', '2026-11-30'), d('AADHAAR', 'VERIFIED', null)];
    expect(computeEligibility('DRIVER', expired, RULES, LIVE, TODAY)).toMatchObject({
      eligible: false,
      reasons: ['DRIVING_LICENCE_EXPIRED', 'COLD_CHAIN_TRAINING_MISSING'],
    });
  });

  it('a renewed licence wins over the expired one', () => {
    const docs = [
      d('DRIVING_LICENCE', 'EXPIRED', '2026-11-30'),
      d('DRIVING_LICENCE', 'VERIFIED', '2036-11-30'),
      d('AADHAAR', 'VERIFIED', null),
    ];
    expect(computeEligibility('DRIVER', docs, RULES, LIVE, TODAY).eligible).toBe(true);
  });

  it('vehicles: four documents; cold needs a refrigerated body', () => {
    const docs = ['VEHICLE_INSURANCE', 'VEHICLE_PERMIT', 'PUC', 'VEHICLE_FITNESS'].map((t) =>
      d(t, 'VERIFIED', '2027-06-30'),
    );
    expect(computeEligibility('VEHICLE', docs, RULES, LIVE, TODAY)).toMatchObject({
      eligible: true,
      coldEligible: false,
      reasons: ['NOT_REFRIGERATED'],
    });
    expect(
      computeEligibility('VEHICLE', docs, RULES, { refrigerated: true, deleted: false }, TODAY),
    ).toMatchObject({ eligible: true, coldEligible: true, reasons: [] });
    expect(computeEligibility('VEHICLE', docs.slice(1), RULES, LIVE, TODAY).reasons).toEqual([
      'VEHICLE_INSURANCE_MISSING',
      'NOT_REFRIGERATED',
    ]);
  });

  it('a deleted account is never eligible', () => {
    const docs = [d('DRIVING_LICENCE', 'VERIFIED', '2031-05-14'), d('AADHAAR', 'VERIFIED', null)];
    expect(
      computeEligibility('DRIVER', docs, RULES, { refrigerated: false, deleted: true }, TODAY),
    ).toMatchObject({
      eligible: false,
      coldEligible: false,
      reasons: ['ACCOUNT_DELETED', 'COLD_CHAIN_TRAINING_MISSING'],
    });
  });
});

describe('document numbers', () => {
  it('normalises, validates per type and masks all but the last 4', () => {
    expect(normaliseNumber(' ap39 2019 0004521 ')).toBe('AP3920190004521');
    expect(DOC_RULES.DRIVING_LICENCE.pattern.test('AP3920190004521')).toBe(true);
    expect(DOC_RULES.PAN.pattern.test('AKLPK7741Q')).toBe(true);
    expect(DOC_RULES.PAN.pattern.test('AKLPK774Q1')).toBe(false);
    expect(DOC_RULES.AADHAAR.pattern.test('123412341234')).toBe(false);
    expect(maskNumber('PAN', 'AKLPK7741Q')).toBe('XXXXXX741Q');
    expect(maskNumber('PAN', 'AKLPK7741Q')).toHaveLength(10);
    expect(maskNumber('PAN', 'AKLPK7741Q').endsWith('741Q')).toBe(true);
    expect(maskNumber('AADHAAR', '4521')).toBe('XXXX XXXX 4521');
    expect(maskNumber('VEHICLE_INSURANCE', 'A'.repeat(30))).toHaveLength(20);
  });

  it('owner and expiry per type', () => {
    expect(DOC_RULES.PUC).toMatchObject({ owner: 'VEHICLE', expires: true });
    expect(DOC_RULES.AADHAAR).toMatchObject({ owner: 'DRIVER', number: 'last4', expires: false });
  });

  it('today is the India calendar date', () => {
    expect(indiaToday(new Date('2026-12-01T18:29:59.000Z'))).toBe('2026-12-01');
    expect(indiaToday(new Date('2026-12-01T18:30:00.000Z'))).toBe('2026-12-02');
  });

  it('PII crypto round trip; the HMAC depends on the purpose', () => {
    const pii = PiiCrypto.ephemeral();
    expect(pii.decrypt(pii.encrypt('AKLPK7741Q'))).toBe('AKLPK7741Q');
    expect(pii.hash('PAN', 'AKLPK7741Q')).not.toBe(pii.hash('DRIVING_LICENCE', 'AKLPK7741Q'));
  });
});

describe('media receipts (driver documents)', () => {
  const secret = 'it-internal-token-0123456789abcdef0123456789';
  const sign = (payload: object) => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
  };
  const base = {
    purpose: 'driver_document',
    key: 'private/driver/1.jpg',
    uploaderId: 'u1',
    kind: 'image',
    mime: 'image/jpeg',
    size: 1000,
    fileName: 'dl.jpg',
    scanStatus: 'CLEAN',
    sha256: 'a'.repeat(64),
    storedSha256: 'b'.repeat(64),
    exp: 2_000_000_000,
  };
  const problem = (p: object, imageOnly = false, prod = false) =>
    receiptProblem(
      verifyReceipt(sign({ ...base, ...p }), secret),
      'u1',
      1_900_000_000,
      prod,
      'driver_document',
      imageOnly,
    );

  it('accepts own, in-date, scanned receipts and carries both hashes', () => {
    expect(problem({})).toBeNull();
    expect(verifyReceipt(sign(base), secret)).toMatchObject({
      sha256: base.sha256,
      storedSha256: base.storedSha256,
    });
  });

  it('refuses forged, foreign, expired, wrong-purpose and oversized files', () => {
    expect(
      receiptProblem(
        verifyReceipt(`${sign(base)}x`, secret),
        'u1',
        0,
        false,
        'driver_document',
        false,
      ),
    ).toBe('is not a valid upload receipt');
    expect(problem({ uploaderId: 'u2' })).toMatch(/not uploaded by you/);
    expect(problem({ purpose: 'support' })).toMatch(/not uploaded by you/);
    expect(problem({ exp: 1 })).toMatch(/expired/);
    expect(problem({ size: 11 * 1024 * 1024 })).toMatch(/10 MB/);
    expect(problem({ mime: 'application/pdf' }, true)).toMatch(/image/);
    expect(problem({ mime: 'application/zip' })).toMatch(/PDF/);
    expect(problem({ scanStatus: 'UNSCANNED' }, false, true)).toMatch(/virus/);
  });
});

describe('settings rules', () => {
  it('accepts the defaults and refuses unknown or misplaced document types', () => {
    for (const [key, schema] of Object.entries(SETTING_SCHEMAS))
      expect(
        schema.validate(SETTING_DEFAULTS[key as keyof typeof SETTING_DEFAULTS]).error,
      ).toBeUndefined();
    expect(
      SETTING_SCHEMAS.eligibility.validate({ ...RULES, vehicle: ['DRIVING_LICENCE'] }).error,
    ).toBeDefined();
    expect(SETTING_SCHEMAS.documents.validate({ dueSoonDays: [7, 7] }).error).toBeDefined();
  });
});
