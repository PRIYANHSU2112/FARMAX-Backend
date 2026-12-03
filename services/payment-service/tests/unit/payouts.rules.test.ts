import { describe, expect, it } from 'vitest';

import {
  canMove,
  maskVpa,
  nameMatches,
  toStatus,
} from '../../src/features/payouts/payouts.rules.js';

describe('payout rules', () => {
  it('maps provider statuses', () => {
    expect(
      ['queued', 'pending', 'processing', 'processed', 'reversed', 'rejected', 'cancelled'].map(
        (s) => toStatus(s as never),
      ),
    ).toEqual(['QUEUED', 'PROCESSING', 'PROCESSING', 'PROCESSED', 'REVERSED', 'FAILED', 'FAILED']);
  });

  it('moves forward only; PROCESSED may still be REVERSED; FAILED is final', () => {
    expect(canMove('CREATED', 'QUEUED')).toBe(true);
    expect(canMove('QUEUED', 'PROCESSING')).toBe(true);
    expect(canMove('PROCESSING', 'PROCESSED')).toBe(true);
    expect(canMove('PROCESSED', 'PROCESSING')).toBe(false);
    expect(canMove('PROCESSED', 'FAILED')).toBe(false);
    expect(canMove('PROCESSED', 'REVERSED')).toBe(true);
    expect(canMove('FAILED', 'PROCESSED')).toBe(false);
    expect(canMove('QUEUED', 'QUEUED')).toBe(false);
  });

  it('matches the bank name with initials, case, titles and punctuation', () => {
    expect(nameMatches('Sanaka Ramesh', 'SANAKA RAMESH')).toBe(true);
    expect(nameMatches('S. Ramesh', 'SANAKA RAMESH')).toBe(true);
    expect(nameMatches('Mr Ramesh Sanaka', 'RAMESH  SANAKA')).toBe(true);
    expect(nameMatches('Ramesh', 'SANAKA RAMESH KUMAR')).toBe(true);
    expect(nameMatches('Suresh', 'SANAKA RAMESH')).toBe(false);
    expect(nameMatches('S', 'SANAKA RAMESH')).toBe(false);
    expect(nameMatches('Ramesh', '')).toBe(false);
  });

  it('masks a VPA', () => {
    expect(maskVpa('ramesh.s@okaxis')).toBe('ra******@okaxis');
    expect(maskVpa('ab@upi')).toBe('ab**@upi');
  });
});
