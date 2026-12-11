/** Swagger text shared by vendor-service features (docs only; no runtime use). */

export const ADMIN_SETTLEMENT_TAG = 'Admin Vendor Settlement';

export const AUTH_ADMIN =
  'Bearer access token of an `INTERNAL` (staff) user with full scope (MFA done) **and** the permission below. Customers, vendors and staff without it get 403.';

export const IDEMPOTENCY_HEADER = {
  'Idempotency-Key': {
    description:
      'Optional (8–64 of A-Z a-z 0-9 . _ -). A retry with the same key replays the first answer for 24 h; the same key with another body → 422 `IDEMPOTENCY_KEY_REUSED`; while the first is running → 409.',
  },
} as const;

/** Money writes (runs, payouts, deductions, reversals): the same, but required (422 without it). */
export const MONEY_IDEMPOTENCY_HEADER = {
  'Idempotency-Key': { ...IDEMPOTENCY_HEADER['Idempotency-Key'], required: true },
} as const;
