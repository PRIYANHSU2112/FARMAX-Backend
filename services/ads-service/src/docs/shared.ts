/** Swagger text shared by every ads-service feature (docs only; no runtime use). */
import Joi from 'joi';

export const ok = (data: unknown, meta?: unknown) => ({
  success: true,
  data,
  ...(meta === undefined ? {} : { meta }),
});

export const page = (data: unknown[], nextCursor: string | null = null) =>
  ok(data, { nextCursor, limit: 20 });

export const AUTH_ADMIN =
  'Bearer access token of an `INTERNAL` (staff) user with full scope (MFA done) **and** the permission below. Customers, vendors and staff without it get 403.';

export const IDEMPOTENCY_HEADER = {
  'Idempotency-Key': {
    description:
      'Optional (8–64 of A-Z a-z 0-9 . _ -). A retry with the same key replays the first answer for 24 h; the same key with another body → 422 `IDEMPOTENCY_KEY_REUSED`; while the first is running → 409.',
  },
} as const;

/** Money writes (pay, verify, top-up, money requests): the same, but required (422 without it). */
export const MONEY_IDEMPOTENCY_HEADER = {
  'Idempotency-Key': { ...IDEMPOTENCY_HEADER['Idempotency-Key'], required: true },
} as const;

export const AUTH_VENDOR =
  'Bearer access token of a `VENDOR` user with full scope and a VENDOR-scoped role holding the permission below. The advertiser is the vendor of that role (one granted advertiser, else name it in `X-Advertiser-Id`); another vendor’s records answer 404.';

/** Swagger sections of ads-service (vendor portal and admin money / bookings). */
export const VENDOR_ADS_TAG = 'Vendor Ads';
export const ADMIN_ADS_MONEY_TAG = 'Admin Ads Money';
export const ADMIN_ADS_BOOKINGS_TAG = 'Admin Ads Bookings';
export const ADMIN_ADS_REVIEW_TAG = 'Admin Ads Review';

export const ADVERTISER_HEADER = {
  'X-Advertiser-Id': {
    description: 'Only for a user granted on several advertisers: the one this call acts for.',
  },
} as const;

/** Money as decimal rupee strings ("18370.00"); integer paise alongside where useful. */
export const MONEY = Joi.string()
  .pattern(/^-?\d+\.\d{2}$/)
  .example('18370.00');
