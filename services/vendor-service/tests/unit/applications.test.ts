import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  type DocTypeLite,
  displayMobile,
  kycActors,
  maskEmail,
  maskPhone,
  missingTypes,
  requiredTypes,
  stagesOf,
  submitBlockers,
  toE164,
  trackStatus,
} from '../../src/features/applications/applications.rules.js';
import { readResume, readSession, resumeToken, sessionToken, uploadTicket } from '../../src/features/applications/applications.tokens.js';

const SECRET = 'a'.repeat(40);
const APP = '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e01';
const FEED = '0193a5f2-7c1e-7b2a-9f00-00000000feed';
const VAX = '0193a5f2-7c1e-7b2a-9f00-000000000vax'.replace('vax', 'abc');

describe('applicant tokens (D-79)', () => {
  it('a session token reads back only before it expires', () => {
    const t = sessionToken(SECRET, APP, 3, 1000);
    expect(readSession(SECRET, t, 1000)).toEqual({ applicationId: APP, sessionNo: 3 });
    expect(readSession(SECRET, t, 1000 + 30 * 60 + 1)).toBeNull();
    expect(readSession('b'.repeat(40), t, 1000)).toBeNull();
  });

  it('a resume link is never a session and the other way round', () => {
    const r = resumeToken(SECRET, APP, 'jti1', 5000);
    expect(readResume(SECRET, r, 1000)).toEqual({ applicationId: APP, jti: 'jti1' });
    expect(readSession(SECRET, r, 1000)).toBeNull();
    expect(readResume(SECRET, sessionToken(SECRET, APP, 0, 1000), 1000)).toBeNull();
    expect(readResume(SECRET, `${r}x`, 1000)).toBeNull();
    expect(readResume(SECRET, `${r}.extra`, 1000)).toBeNull();
  });

  it('the upload ticket is what media-service verifies (vendor_kyc, 5 min)', () => {
    const t = uploadTicket(SECRET, APP, 1000);
    const [body, mac] = t.split('.');
    expect(createHmac('sha256', SECRET).update(body ?? '').digest('base64url')).toBe(mac);
    expect(JSON.parse(Buffer.from(body ?? '', 'base64url').toString())).toEqual({ a: APP, p: 'vendor_kyc', exp: 1300 });
  });
});

describe('application rules (D-79)', () => {
  const types: DocTypeLite[] = [
    { key: 'GST_CERT', label: 'GST certificate', kind: 'DOCUMENT', categoryIds: [], mandatory: true, requiresExpiry: false, active: true },
    { key: 'PAN', label: 'PAN card', kind: 'DOCUMENT', categoryIds: [], mandatory: true, requiresExpiry: false, active: true },
    { key: 'DRUG_LIC', label: 'Drug licence', kind: 'LICENCE', categoryIds: [VAX], mandatory: true, requiresExpiry: true, active: true },
    { key: 'ISO', label: 'ISO 9001', kind: 'CERTIFICATION', categoryIds: [], mandatory: false, requiresExpiry: true, active: true },
    { key: 'OLD', label: 'Old form', kind: 'DOCUMENT', categoryIds: [], mandatory: true, requiresExpiry: false, active: false },
    { key: 'FSSAI', label: 'FSSAI licence', kind: 'LICENCE', categoryIds: [], mandatory: true, requiresExpiry: true, active: true },
  ];

  it('asks for category licences only when that category is chosen', () => {
    expect(requiredTypes(types, [FEED]).map((t) => t.key)).toEqual(['GST_CERT', 'PAN']);
    expect(requiredTypes(types, [FEED, VAX]).map((t) => t.key)).toEqual(['GST_CERT', 'PAN', 'DRUG_LIC']);
  });

  it('a returned or removed file still counts as missing', () => {
    const docs = [
      { type: 'GST_CERT', status: 'ACCEPTED' },
      { type: 'PAN', status: 'RETURNED' },
      { type: 'DRUG_LIC', status: 'REMOVED' },
    ];
    expect(missingTypes(types, [VAX], docs).map((t) => t.key)).toEqual(['PAN', 'DRUG_LIC']);
  });

  it('lists every submit blocker', () => {
    const app = { mobileVerifiedAt: null, signatoryName: null, signatoryAadhaarLast4: null, categoryIds: [] };
    expect(submitBlockers(app, [types[1]!], 2)).toEqual([
      'Verify the mobile number by OTP',
      'Authorised signatory name and Aadhaar last 4 digits',
      'At least one category',
      'Upload: PAN card',
      'Re-upload 2 returned document(s)',
    ]);
    expect(submitBlockers({ mobileVerifiedAt: new Date(), signatoryName: 'A', signatoryAadhaarLast4: '1234', categoryIds: [FEED] }, [], 0)).toEqual([]);
  });

  it('phones and emails', () => {
    expect(toE164('98765 43210')).toBe('+919876543210');
    expect(toE164('+919876543210')).toBe('+919876543210');
    expect(toE164('12345')).toBeNull();
    expect(toE164('5876543210')).toBeNull();
    expect(displayMobile('+919876543210')).toBe('9876543210');
    expect(maskPhone('+919876543210')).toBe('+91••••••3210');
    expect(maskEmail('ravi@acme.in')).toBe('r•••@acme.in');
  });

  it('tracker status and stages', () => {
    expect(trackStatus('RETURNED')).toBe('PAUSED');
    expect(trackStatus('APPROVING')).toBe('IN_REVIEW');
    expect(trackStatus('ABANDONED')).toBe('DRAFT');
    const base = {
      submittedAt: new Date('2026-12-01'),
      kycEnteredAt: new Date('2026-12-02'),
      identityConfirmedAt: new Date('2026-12-02'),
      decidedAt: null,
      returnedAt: null,
      returnNote: null,
      decisionReason: null,
      updatedAt: new Date('2026-12-03'),
    };
    const review = stagesOf({ ...base, status: 'IN_REVIEW' }, [{ signedOffAt: null }]);
    expect(review.map((s) => s.state)).toEqual(['done', 'done', 'current', 'todo', 'todo']);
    const ready = stagesOf({ ...base, status: 'IN_REVIEW' }, [{ signedOffAt: new Date('2026-12-03') }]);
    expect(ready.map((s) => s.state)).toEqual(['done', 'done', 'done', 'current', 'todo']);
    const returned = stagesOf({ ...base, status: 'RETURNED', returnNote: 'PAN page 2 missing' }, []);
    expect(returned[1]).toMatchObject({ state: 'paused', note: 'PAN page 2 missing' });
    expect(stagesOf({ ...base, status: 'REJECTED', decisionReason: 'Fake GST' }, [])[3]).toMatchObject({ state: 'failed', note: 'Fake GST' });
    expect(stagesOf({ ...base, status: 'APPROVED' }, [{ signedOffAt: new Date() }]).map((s) => s.state)).toEqual(['done', 'done', 'done', 'done', 'done']);
  });

  it('KYC actors (SoD) are the KYC typist and the identity confirmer', () => {
    expect(kycActors({ kycEnteredBy: 'a', identityConfirmedBy: 'b' })).toEqual(['a', 'b']);
    expect(kycActors({ kycEnteredBy: null, identityConfirmedBy: null })).toEqual([]);
  });
});

describe('master #17 categories (D-79)', async () => {
  const { flattenCategories } = await import('../../src/features/profiles/profiles.master.js');
  it('flattens the catalogue tree, parents first', () => {
    const tree = [
      { id: 'a', name: 'Vaccines', parentId: null, depth: 0, children: [{ id: 'a1', name: 'Live', parentId: 'a', depth: 1, children: [] }] },
      { id: 'b', name: 'Feed', parentId: null, depth: 0 },
    ];
    expect(flattenCategories(tree)).toEqual([
      { code: 'a', label: 'Vaccines', parent: null, depth: 0 },
      { code: 'a1', label: 'Live', parent: 'a', depth: 1 },
      { code: 'b', label: 'Feed', parent: null, depth: 0 },
    ]);
  });
});
