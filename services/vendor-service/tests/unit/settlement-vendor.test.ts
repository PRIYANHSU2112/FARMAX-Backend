import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { receiptProblem, verifyReceipt } from '../../src/adapters/media.js';
import { compareInvoice } from '../../src/features/settlement/settlement.invoices.js';
import { RUN_STATUS, inr, monthBounds } from '../../src/features/settlement/settlement.vendor.js';

const SECRET = 'x'.repeat(40);
const sign = (payload: object) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
};
const NOW = 1_800_000_000;
const receipt = { purpose: 'vendor_document', key: 'farmx/vendor-docs/a.pdf', uploaderId: 'u1', kind: 'document', mime: 'application/pdf', size: 1000, fileName: 'a.pdf', scanStatus: 'CLEAN', exp: NOW + 60 };

describe('D-79 tax invoice check', () => {
  const sold = { units: 120, paise: 1_000_000n, unpriced: 0 };

  it('matches equal units and a total within the tolerance', () => {
    expect(compareInvoice({ units: 120, amountPaise: 1_000_050n }, sold, 100)).toEqual({ status: 'MATCHED', mismatch: null });
    expect(compareInvoice({ units: 120, amountPaise: 999_900n }, sold, 100).status).toBe('MATCHED');
  });

  it('names every gap on a mismatch', () => {
    const v = compareInvoice({ units: 118, amountPaise: 1_200_000n }, sold, 100);
    expect(v.status).toBe('MISMATCH');
    expect(v.mismatch).toContain('118 units invoiced, 120 sold');
    expect(v.mismatch).toContain('₹12000.00 invoiced, ₹10000.00 due');
  });

  it('stays CHECKING (no hold) while sales of the period are unpriced', () => {
    expect(compareInvoice({ units: 1, amountPaise: 1n }, { ...sold, unpriced: 3 }, 100).status).toBe('CHECKING');
  });
});

describe('D-79 vendor_document receipts', () => {
  it('accepts the uploader own fresh, scanned file', () => {
    expect(receiptProblem(verifyReceipt(sign(receipt), SECRET), 'u1', 'vendor_document', NOW, true)).toBeNull();
  });

  it('refuses forged, expired, foreign, wrong-purpose and unscanned files', () => {
    expect(receiptProblem(verifyReceipt(`${sign(receipt)}x`, SECRET), 'u1', 'vendor_document', NOW, true)).toMatch(/not a valid/);
    expect(receiptProblem(verifyReceipt(sign({ ...receipt, exp: NOW - 1 }), SECRET), 'u1', 'vendor_document', NOW, true)).toMatch(/expired/);
    expect(receiptProblem(verifyReceipt(sign(receipt), SECRET), 'u2', 'vendor_document', NOW, true)).toMatch(/not uploaded by you/);
    expect(receiptProblem(verifyReceipt(sign(receipt), SECRET), 'u1', 'vendor_kyc', NOW, true)).toMatch(/not uploaded by you/);
    expect(receiptProblem(verifyReceipt(sign({ ...receipt, scanStatus: 'UNSCANNED' }), SECRET), 'u1', 'vendor_document', NOW, true)).toMatch(/virus/);
    expect(receiptProblem(verifyReceipt(sign({ ...receipt, mime: 'text/html' }), SECRET), 'u1', 'vendor_document', NOW, false)).toMatch(/PDF/);
  });
});

describe('D-79 vendor settlement views', () => {
  it('shows maker-checker states as one vendor status', () => {
    expect(RUN_STATUS.PENDING_DUAL).toBe('SCHEDULED');
    expect(RUN_STATUS.APPROVED).toBe('PROCESSING');
    expect(RUN_STATUS.ON_HOLD).toBe('HELD');
    expect(RUN_STATUS.REJECTED).toBe('FAILED');
  });

  it('IST month bounds roll over the year; rupees keep 2 decimals', () => {
    const { start, end } = monthBounds('2026-12');
    expect(start.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(end.toISOString()).toBe('2026-12-31T18:30:00.000Z');
    expect(inr(-12345n)).toBe('-123.45');
    expect(inr(5n)).toBe('0.05');
  });
});
