import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { verifyApplicantTicket } from '../../src/middleware/applicant-ticket.js';

const SECRET = 's'.repeat(40);
const APP = '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d5e01';
const sign = (payload: object, secret = SECRET) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
};

describe('applicant upload ticket (D-79)', () => {
  it('accepts a fresh vendor_kyc ticket and returns the application id', () => {
    expect(verifyApplicantTicket(sign({ a: APP, p: 'vendor_kyc', exp: 2000 }), SECRET, 1000)).toBe(
      APP,
    );
  });
  it('refuses expired, other-purpose, forged and malformed tickets', () => {
    expect(
      verifyApplicantTicket(sign({ a: APP, p: 'vendor_kyc', exp: 999 }), SECRET, 1000),
    ).toBeNull();
    expect(
      verifyApplicantTicket(sign({ a: APP, p: 'vendor_document', exp: 2000 }), SECRET, 1000),
    ).toBeNull();
    expect(
      verifyApplicantTicket(
        sign({ a: APP, p: 'vendor_kyc', exp: 2000 }, 'x'.repeat(40)),
        SECRET,
        1000,
      ),
    ).toBeNull();
    expect(
      verifyApplicantTicket(sign({ a: '../x', p: 'vendor_kyc', exp: 2000 }), SECRET, 1000),
    ).toBeNull();
    expect(verifyApplicantTicket('nodot', SECRET, 1000)).toBeNull();
  });
});
