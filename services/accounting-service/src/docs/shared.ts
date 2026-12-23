import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

/** Swagger text shared by accounting-service features (docs only; no runtime use). */

export const ACCOUNTING_TAG = 'Admin Accounting';

const AUTH_ADMIN =
  'Bearer access token of an `INTERNAL` (staff) user with full scope (MFA done) **and** the permission below. The `chartered_accountant` role is refused on every write.';

const IDEMPOTENCY_HEADER = {
  'Idempotency-Key': {
    description:
      'Optional (8–64 of A-Z a-z 0-9 . _ -). A retry with the same key replays the first answer for 24 h; the same key with another body → 422 `IDEMPOTENCY_KEY_REUSED`; while the first is running → 409.',
  },
} as const;

interface DocOpts {
  status?: 200 | 201;
  paginated?: boolean;
  write?: boolean;
  requestExample?: unknown;
}

/** One Swagger entry with the house defaults. */
export const docOf = (
  summary: string,
  description: string,
  permission: string,
  data: Joi.Schema,
  o: DocOpts = {},
): RouteDocs => ({
  tag: ACCOUNTING_TAG,
  summary,
  description,
  auth: AUTH_ADMIN,
  permission,
  ...(o.write === true ? { headers: IDEMPOTENCY_HEADER } : {}),
  ...(o.requestExample === undefined ? {} : { requestExample: o.requestExample }),
  success: { status: o.status ?? 200, description: summary, data, paginated: o.paginated },
  errors: o.paginated === true ? [422] : [404, 409, 422],
});

export const id = Joi.string().guid();
export const at = Joi.date().iso();
export const day = Joi.string().description('YYYY-MM-DD (IST)');
export const period = Joi.string().description('YYYY-MM');
export const paise = Joi.number().integer().description('integer paise');
export const balance = Joi.number()
  .integer()
  .description('integer paise; positive = debit balance, negative = credit balance');
