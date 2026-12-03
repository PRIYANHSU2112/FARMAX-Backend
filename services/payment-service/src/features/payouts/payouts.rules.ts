import type { ProviderPayoutStatus } from '../../adapters/payouts.js';

export type PayoutStatus =
  'CREATED' | 'QUEUED' | 'PROCESSING' | 'PROCESSED' | 'FAILED' | 'REVERSED';

export const toStatus = (s: ProviderPayoutStatus): PayoutStatus =>
  s === 'queued'
    ? 'QUEUED'
    : s === 'pending' || s === 'processing'
      ? 'PROCESSING'
      : s === 'processed'
        ? 'PROCESSED'
        : s === 'reversed'
          ? 'REVERSED'
          : 'FAILED';

const RANK: Record<PayoutStatus, number> = {
  CREATED: 0,
  QUEUED: 1,
  PROCESSING: 2,
  PROCESSED: 3,
  FAILED: 3,
  REVERSED: 4,
};

/** Webhooks arrive late and out of order: only move forward; PROCESSED may still be REVERSED. */
export const canMove = (from: PayoutStatus, to: PayoutStatus): boolean =>
  from !== 'FAILED' && from !== 'REVERSED' && RANK[to] > RANK[from];

const tokens = (name: string) =>
  name
    .toUpperCase()
    .replace(/[^A-Z ]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0 && !['MR', 'MRS', 'MS', 'SRI', 'SMT', 'DR'].includes(t));

/**
 * Bank's registered name vs the name the payee typed. Every word of the shorter name must appear in
 * the longer one; a single letter matches a word that starts with it (initials: "S RAMESH").
 */
export const nameMatches = (typed: string, registered: string): boolean => {
  const a = tokens(typed);
  const b = tokens(registered);
  if (a.length === 0 || b.length === 0) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return (
    short.every((t) => (t.length === 1 ? long.some((w) => w.startsWith(t)) : long.includes(t))) &&
    short.some((t) => t.length > 1)
  );
};

export const maskVpa = (vpa: string): string => {
  const [user = '', host = ''] = vpa.split('@');
  return `${user.slice(0, 2)}${'*'.repeat(Math.max(user.length - 2, 2))}@${host}`;
};
