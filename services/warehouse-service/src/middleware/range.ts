import { AppError, ErrorCode } from '@farmx/common/errors';

/** D-74: history lists and exports need `from` + `to` (IST dates, inclusive) of at most 92 days. */
export const MAX_RANGE_DAYS = 92;

const bad = (reason: string, message: string) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, maxDays: MAX_RANGE_DAYS } });

/** `[from, to)` as UTC instants of IST midnights; `{}` when no range is given and none is required. */
export const istRange = (
  from: string | undefined,
  to: string | undefined,
  required: boolean,
): { from?: Date; to?: Date } => {
  if (from === undefined && to === undefined) {
    if (required) throw bad('RANGE_REQUIRED', 'Give from and to (YYYY-MM-DD) for this list');
    return {};
  }
  if (from === undefined || to === undefined)
    throw bad('RANGE_REQUIRED', 'Give both from and to (YYYY-MM-DD)');
  const f = new Date(`${from}T00:00:00.000+05:30`);
  const t = new Date(new Date(`${to}T00:00:00.000+05:30`).getTime() + 86_400_000);
  if (Number.isNaN(f.getTime()) || Number.isNaN(t.getTime()) || t <= f)
    throw bad('RANGE_REQUIRED', 'from must be on or before to');
  if ((t.getTime() - f.getTime()) / 86_400_000 > MAX_RANGE_DAYS)
    throw bad('RANGE_TOO_LONG', `The range may cover at most ${MAX_RANGE_DAYS} days`);
  return { from: f, to: t };
};

/** Start of today in IST as a UTC instant. */
export const istToday = (now = new Date()): Date => {
  const ist = new Date(now.getTime() + 330 * 60_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 330 * 60_000);
};
