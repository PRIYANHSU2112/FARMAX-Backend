import type { RouteDocs } from '@farmx/common/server';
import type Joi from 'joi';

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

// ── D-79 vendor platform ─────────────────────────────────────────────────────────────────────

export const ADMIN_VENDORS_TAG = 'Admin Vendors';
export const VENDOR_PORTAL_TAG = 'Vendor Portal';
export const VENDOR_ONBOARDING_TAG = 'Vendor Onboarding';

export const AUTH_VENDOR =
  'Bearer access token of a `VENDOR` (portal) user with full scope (MFA done) **and** the permission below at the vendor named by the grant. With grants at several vendors send `X-Vendor-Id`. Staff tokens get 403; an advertiser not linked to a vendor yet gets 403 `VENDOR_NOT_LINKED`.';

interface DocOpts {
  status?: 200 | 201 | 204;
  paginated?: boolean;
  write?: boolean;
  errors?: RouteDocs['errors'];
  requestExample?: unknown;
  /** Extra request headers (e.g. the applicant session). */
  headers?: Record<string, { description: string; required?: boolean }>;
}

/** One Swagger entry (admin / vendor / public) with the house defaults. */
export const docOf =
  (tag: string, auth: string | null) =>
  (summary: string, description: string, permission: string | null, data: Joi.Schema | undefined, o: DocOpts = {}): RouteDocs => ({
    tag,
    summary,
    description,
    ...(auth === null ? { public: true } : { auth }),
    ...(permission === null ? {} : { permission }),
    ...(o.write === true || o.headers !== undefined ? { headers: { ...(o.write === true ? IDEMPOTENCY_HEADER : {}), ...o.headers } } : {}),
    ...(o.requestExample === undefined ? {} : { requestExample: o.requestExample }),
    success: { status: o.status ?? 200, description: summary, ...(data === undefined ? {} : { data }), paginated: o.paginated },
    errors: o.errors ?? (o.paginated === true ? [422] : [404, 409, 422]),
  });
