import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { receiptProblem, verifyReceipt } from '../../src/adapters/media.js';
import { positionOf, taxSplit } from '../../src/features/settlement/settlement.bills.js';
import { mismatchOf } from '../../src/features/settlement/settlement.invoices.js';
import { RUN_STATUS, inr, monthBounds } from '../../src/features/settlement/settlement.vendor.js';

const SECRET = 'x'.repeat(40);
const sign = (payload: object) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
};
const NOW = 1_800_000_000;
const receipt = { purpose: 'vendor_document', key: 'farmx/vendor-docs/a.pdf', uploaderId: 'u1', kind: 'document', mime: 'application/pdf', size: 1000, fileName: 'a.pdf', scanStatus: 'CLEAN', exp: NOW + 60 };

describe('D-84 tax invoice against the daily bill', () => {
  const billed = { units: 120, paise: 1_000_000n };

  it('matches equal units and a total within the tolerance', () => {
    expect(mismatchOf({ units: 120, amountPaise: 1_000_050n }, billed, 100)).toBeNull();
    expect(mismatchOf({ units: 120, amountPaise: 999_900n }, billed, 100)).toBeNull();
  });

  it('names every gap on a mismatch', () => {
    const m = mismatchOf({ units: 118, amountPaise: 1_200_000n }, billed, 100);
    expect(m).toContain('118 units invoiced, 120 on the bill');
    expect(m).toContain('₹12000.00 invoiced, ₹10000.00 on the bill');
  });

  it('splits the GST by the states of the two GSTINs', () => {
    expect(taxSplit(450_001n, '37AABCG1234F1Z5', '37AAAAA0000A1Z5')).toEqual({ interState: false, igst: 0n, cgst: 225_000n, sgst: 225_001n });
    expect(taxSplit(450_000n, '36AABCG1234F1Z5', '37AAAAA0000A1Z5')).toMatchObject({ interState: true, igst: 450_000n });
    expect(taxSplit(450_000n, null, '37AAAAA0000A1Z5').interState).toBeNull();
  });
});

describe('D-84 what a vendor gets now', () => {
  const zero = { vendorId: 'v', delivered: 0n, returns: 0n, fees: 0n, tds: 0n, gstHeld: 0n, gstReleased: 0n, gstWaiting: 0n, openRuns: 0, hasAccount: true, bankChange: false };

  it('payout = delivered − returns − fees − TDS − GST held + GST released; below zero the vendor owes it', () => {
    expect(positionOf({ ...zero, delivered: 9_450_000n, returns: 945_000n, fees: 10_000n, tds: 5_000n, gstHeld: 405_000n, gstReleased: 1_000n })).toMatchObject({ payoutPaise: 8_086_000, owesPaise: 0, status: 'NO_INVOICE', bank: 'OK' });
    expect(positionOf({ ...zero, returns: 945_000n })).toMatchObject({ payoutPaise: 0, owesPaise: 945_000, status: 'OWES' });
    expect(positionOf({ ...zero, delivered: 100n, bankChange: true })).toMatchObject({ status: 'READY', bank: 'CHANGE_PENDING' });
    expect(positionOf({ ...zero, hasAccount: false })).toMatchObject({ status: 'CLEAR', bank: 'MISSING' });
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
