/** Visit states that still expect the driver at the farm. */
export const ACTIVE = ['STARTED', 'ARRIVED', 'VERIFIED', 'AWAITING_OVERRIDE'] as const;
/** Driver-side outcome recorded, warehouse sync pending or refused (end of shift counts them done). */
export const PENDING_SYNC = ['CONFIRMING', 'FAILING', 'OVERRIDE_PENDING', 'SYNC_REJECTED'] as const;

const FUTURE_SLACK_MS = 120_000;

/**
 * When the handover really happened (plan §3 time rules). The device stamps `capturedAt` with its
 * own clock and sends `X-Device-Time` (its clock when sending): skew = server − device, corrected
 * time = capturedAt + skew. It must not be later than receipt + 120 s nor earlier than any of
 * `notBefore` (shift start − 60 s, previous step, code verification); otherwise the receipt time is
 * used (`timeSource` SERVER). A 10-minute slow phone clock still gives the right POD time.
 */
export function handoverTime(
  capturedAt: string,
  deviceTime: string | undefined,
  receivedAt: Date,
  notBefore: readonly (Date | null)[],
): { occurredAt: Date; skewMs: number; timeSource: 'DEVICE' | 'SERVER' } {
  const device = deviceTime === undefined ? Number.NaN : Date.parse(deviceTime);
  const skewMs = Number.isNaN(device) ? 0 : receivedAt.getTime() - device;
  const corrected = Date.parse(capturedAt) + skewMs;
  const floor = Math.max(...notBefore.map((d) => d?.getTime() ?? Number.NEGATIVE_INFINITY));
  if (
    Number.isNaN(corrected) ||
    corrected > receivedAt.getTime() + FUTURE_SLACK_MS ||
    corrected < floor
  )
    return { occurredAt: receivedAt, skewMs, timeSource: 'SERVER' };
  return { occurredAt: new Date(corrected), skewMs, timeSource: 'DEVICE' };
}

/** Backoff of the delivery sync job: 1, 2, 4 … minutes, at most 30. */
export const nextSyncDelayMs = (attempts: number): number =>
  Math.min(2 ** Math.max(attempts - 1, 0), 30) * 60_000;
