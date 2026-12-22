import { AppError, ErrorCode } from '@farmx/common/errors';

import type { VetConfig } from '../config/index.js';

export const CONSULT_MODES = ['VOICE', 'CHAT', 'VIDEO'] as const;
export type ConsultMode = (typeof CONSULT_MODES)[number];

export interface ModeView {
  mode: ConsultMode;
  available: boolean;
  /** Why it cannot be booked (null when available). */
  reason: 'COMING_SOON' | 'NO_TELEPHONY_VENDOR' | null;
}

/**
 * Which consult modes can be booked right now (D-63 rev 3 #12, rev 6 #55; D-81 P4): VIDEO needs
 * in-app calls (RTC_PROVIDER); VOICE needs in-app calls or a telephony vendor (prod refuses both
 * mocks, so VOICE is unavailable there until one is set); CHAT always works. Booking routes refuse an unavailable mode with 422
 * MODE_UNAVAILABLE before any payment.
 */
export const modeViews = (
  config: Pick<VetConfig, 'TELEPHONY_PROVIDER'> & Partial<Pick<VetConfig, 'RTC_PROVIDER'>>,
): ModeView[] => {
  const rtc = (config.RTC_PROVIDER ?? 'none') !== 'none';
  return CONSULT_MODES.map((mode) => {
    if (mode === 'VIDEO' && !rtc) return { mode, available: false, reason: 'COMING_SOON' };
    if (mode === 'VOICE' && !rtc && config.TELEPHONY_PROVIDER === 'none')
      return { mode, available: false, reason: 'NO_TELEPHONY_VENDOR' };
    return { mode, available: true, reason: null };
  });
};

/**
 * 422 MODE_UNAVAILABLE (details.reason) when `mode` cannot be booked now — checked on hold,
 * instant, confirm and mode switch, always BEFORE a payment intent exists.
 */
export const requireBookableMode = (
  config: Pick<VetConfig, 'TELEPHONY_PROVIDER'> & Partial<Pick<VetConfig, 'RTC_PROVIDER'>>,
  mode: ConsultMode,
  path = 'body.mode',
): void => {
  const view = modeViews(config).find((m) => m.mode === mode);
  if (view?.available === true) return;
  throw new AppError(ErrorCode.VALIDATION_ERROR, `${mode} consults are not available yet`, 422, {
    details: {
      reason: 'MODE_UNAVAILABLE',
      mode,
      why: view?.reason ?? null,
      issues: [{ path, message: `${mode} is not available (${view?.reason ?? 'unknown'})` }],
    },
  });
};
