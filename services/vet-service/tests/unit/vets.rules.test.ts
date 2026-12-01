import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { receiptProblem, verifyReceipt } from '../../src/adapters/media-client.js';
import { modeViews } from '../../src/adapters/modes.js';
import { resolveSettings, validateSetting } from '../../src/features/settings/settings.registry.js';
import {
  badgeOf,
  canAccessVet,
  experienceYears,
  ratingOf,
  verifiedUntilYear,
} from '../../src/features/vets/vets.rules.js';
import { Access } from '../../src/middleware/access.js';

describe('vet rules', () => {
  it('rates, badges and dates', () => {
    expect(ratingOf(0, 0)).toBeNull();
    expect(ratingOf(43, 9)).toBe(4.8);
    const rule = { topRatedMinRating: 4.7, topRatedMinConsults: 100 };
    expect(badgeOf(4.8, 100, rule)).toBe('TOP_RATED');
    expect(badgeOf(4.8, 99, rule)).toBeNull();
    expect(badgeOf(null, 500, rule)).toBeNull();
    expect(experienceYears(2014, '2026-11-29')).toBe(12);
    expect(verifiedUntilYear(true, '2028-03-31', '2026-11-29')).toBe(2028);
    expect(verifiedUntilYear(false, '2028-03-31', '2026-11-29')).toBeNull();
    expect(verifiedUntilYear(true, '2026-11-28', '2026-11-29')).toBeNull();
  });

  it('scopes vets: GLOBAL sees all, a warehouse grant only its WAREHOUSE vets', () => {
    const global = new Access({ permissions: ['vets.view'], warehouses: {} });
    const scoped = new Access({ permissions: [], warehouses: { W1: ['vets.view'] } });
    const w1 = { kind: 'WAREHOUSE', nodeId: 'W1' };
    const w2 = { kind: 'WAREHOUSE', nodeId: 'W2' };
    const free = { kind: 'FREELANCE', nodeId: null };
    expect([w1, w2, free].map((v) => canAccessVet(global, v, 'vets.view'))).toEqual([
      true,
      true,
      true,
    ]);
    expect([w1, w2, free].map((v) => canAccessVet(scoped, v, 'vets.view'))).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('never sells a mode that cannot connect (VIDEO Future, VOICE needs a vendor)', () => {
    expect(modeViews({ TELEPHONY_PROVIDER: 'mock' }).map((m) => m.available)).toEqual([
      true,
      true,
      false,
    ]);
    expect(modeViews({ TELEPHONY_PROVIDER: 'none' })[0]).toEqual({
      mode: 'VOICE',
      available: false,
      reason: 'NO_TELEPHONY_VENDOR',
    });
  });
});

describe('settings registry', () => {
  it('validates per key and falls back to the default for a bad stored row', () => {
    expect(validateSetting('topRatedMinRating', 4.5).ok).toBe(true);
    expect(validateSetting('topRatedMinRating', 9).ok).toBe(false);
    expect(validateSetting('defaultFee', '299').ok).toBe(false);
    const s = resolveSettings([
      { key: 'minLeadMinutes', value: 30 },
      { key: 'bookingHorizonDays', value: 'nope' },
      { key: 'unknown', value: 1 },
    ]);
    expect(s.minLeadMinutes).toBe(30);
    expect(s.bookingHorizonDays).toBe(14);
  });
});

describe('vet_document receipts', () => {
  const secret = 'it-internal-token-0123456789abcdef0123456789';
  const sign = (payload: object) => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
  };
  const base = {
    purpose: 'vet_document',
    key: 'vet/x.pdf',
    uploaderId: 'u1',
    kind: 'document',
    mime: 'application/pdf',
    size: 100,
    fileName: 'reg.pdf',
    scanStatus: 'CLEAN',
    exp: 2_000_000_000,
  };

  it("accepts only the uploader's own, unexpired, scanned vet_document", () => {
    const now = 1_900_000_000;
    expect(receiptProblem(verifyReceipt(sign(base), secret), 'u1', now, true)).toBeNull();
    expect(receiptProblem(verifyReceipt(sign(base), secret), 'u2', now, true)).toMatch(
      /uploaded by you/,
    );
    expect(
      receiptProblem(verifyReceipt(sign({ ...base, purpose: 'support' }), secret), 'u1', now, true),
    ).toMatch(/vet document/);
    expect(
      receiptProblem(verifyReceipt(sign({ ...base, exp: 1 }), secret), 'u1', now, true),
    ).toMatch(/expired/);
    expect(
      receiptProblem(
        verifyReceipt(sign({ ...base, scanStatus: 'UNSCANNED' }), secret),
        'u1',
        now,
        true,
      ),
    ).toMatch(/virus/);
    expect(verifyReceipt(`${sign(base)}x`, secret)).toBeNull();
  });
});
