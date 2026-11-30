import { AppError, ConflictError, ErrorCode } from '@farmx/common/errors';
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '@farmx/database';
import type { FastifyRequest } from 'fastify';
import Joi from 'joi';

/** Joi primitives shared by every vet-service feature. */
export const ID = Joi.string().guid({ version: ['uuidv7', 'uuidv4'] });
export const REASON = Joi.string().trim().min(5).max(500);
export const PAGE = {
  cursor: Joi.string().max(200),
  limit: Joi.number().integer().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
};
export const DATE = Joi.string()
  .pattern(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/)
  .messages({ 'string.pattern.base': 'must be a date YYYY-MM-DD' });
export const idParams = { params: Joi.object({ id: ID.required() }) };
/** Option code (UPPER_SNAKE), e.g. LAYERS, EN. */
export const CODE = Joi.string().pattern(/^[A-Z][A-Z0-9_]{1,39}$/);
/** A media-service upload receipt (`base64url.base64url`). */
export const RECEIPT = Joi.string()
  .max(2048)
  .pattern(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

/** The clinic's time zone: every "today", age and safe date is computed in IST. */
export const TIME_ZONE = 'Asia/Kolkata';

const IST_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Today's date (`YYYY-MM-DD`) in IST. */
export const todayIst = (now: Date = new Date()): string => IST_DATE.format(now);

/** `YYYY-MM-DD` → Date at UTC midnight (Prisma @db.Date). */
export const toDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

/** Date (@db.Date) → `YYYY-MM-DD`. */
export const ymd = (value: Date): string => value.toISOString().slice(0, 10);

/** Whole days from `a` to `b` (both `YYYY-MM-DD`). */
export const daysBetween = (a: string, b: string): number =>
  Math.round((toDate(b).getTime() - toDate(a).getTime()) / 86_400_000);

/** `YYYY-MM-DD` plus `n` days. */
export const addDays = (value: string, n: number): string =>
  ymd(new Date(toDate(value).getTime() + n * 86_400_000));

/** `Idempotency-Key` header (8–64 safe chars). Required where a replay must not act twice. */
export const idempotencyKeyOf = (request: FastifyRequest): string => {
  const raw = request.headers['idempotency-key'];
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_.:-]{8,64}$/.test(raw))
    throw new AppError(
      ErrorCode.BAD_REQUEST,
      'Idempotency-Key header is required (8–64 characters [A-Za-z0-9_.:-])',
      400,
    );
  return raw;
};

/**
 * `If-Match: "<version>"` (quotes and `W/` optional) → the version the client read. Required on
 * edits of versioned rows; a stale value answers 409 VERSION_CONFLICT.
 */
export const ifMatchOf = (request: FastifyRequest): number => {
  const raw = request.headers['if-match'];
  const value = typeof raw === 'string' ? raw.trim().replace(/^W\//, '').replaceAll('"', '') : '';
  if (!/^\d{1,9}$/.test(value))
    throw new AppError(
      ErrorCode.BAD_REQUEST,
      'If-Match header is required: the `version` you read, e.g. If-Match: "3"',
      400,
    );
  return Number(value);
};

/** Optional If-Match (create-or-update routes): undefined when absent. */
export const optionalIfMatchOf = (request: FastifyRequest): number | undefined =>
  request.headers['if-match'] === undefined ? undefined : ifMatchOf(request);

/** 409 with a machine-readable reason (clients branch on `details.reason`). */
export const conflict = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new ConflictError(message, { details: { reason, ...extra } });

/** Optimistic-lock failure: someone else changed the row first. */
export const versionConflict = (currentVersion: number | null) =>
  conflict('VERSION_CONFLICT', 'This was changed by someone else; reload and try again', {
    currentVersion,
  });

/** 422 for a business-rule input error (same shape as a Joi failure). */
export const invalid = (path: string, message: string) =>
  new AppError(ErrorCode.VALIDATION_ERROR, 'Validation failed', 422, {
    details: { issues: [{ path, message }] },
  });
