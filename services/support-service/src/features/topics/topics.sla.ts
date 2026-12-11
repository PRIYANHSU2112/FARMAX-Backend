import {
  type BusinessCalendar,
  addBusinessMinutes,
  businessMinutesBetween,
} from '@farmx/common/time';

// The working-time maths moved to @farmx/common/time (D-76); re-exported for this feature's callers.
export { type BusinessCalendar, addBusinessMinutes, businessMinutesBetween };

/** The SLA policy a ticket runs under (snapshotted on the ticket). */
export interface SlaPolicySnapshot {
  calendarId: string | null;
  firstResponseMins: number;
  resolveMins: number;
  businessHoursOnly: boolean;
}

/** The SLA columns of a ticket that the clock functions read and write. */
export interface SlaState {
  slaStartedAt: Date;
  firstResponseDueAt: Date;
  firstRespondedAt: Date | null;
  resolveDueAt: Date;
  slaPausedAt: Date | null;
  pausedBizMins: number;
}

const calOf = (policy: SlaPolicySnapshot, cal: BusinessCalendar | null) =>
  policy.businessHoursOnly ? cal : null;

/** Clocks of a new ticket. */
export function startClocks(
  createdAt: Date,
  policy: SlaPolicySnapshot,
  cal: BusinessCalendar | null,
) {
  const c = calOf(policy, cal);
  return {
    slaStartedAt: createdAt,
    firstResponseDueAt: addBusinessMinutes(createdAt, policy.firstResponseMins, c),
    resolveDueAt: addBusinessMinutes(createdAt, policy.resolveMins, c),
    slaPausedAt: null,
    pausedBizMins: 0,
  };
}

/** WAITING_ON_REQUESTER: the resolve clock stops (first response never pauses). */
export const pauseClock = (state: SlaState, now: Date) =>
  state.slaPausedAt === null ? { slaPausedAt: now } : {};

/** Back from waiting: the paused working minutes push the resolve deadline out. */
export function resumeClock(
  state: SlaState,
  policy: SlaPolicySnapshot,
  cal: BusinessCalendar | null,
  now: Date,
) {
  if (state.slaPausedAt === null) return {};
  const c = calOf(policy, cal);
  const pausedBizMins = state.pausedBizMins + businessMinutesBetween(state.slaPausedAt, now, c);
  return {
    slaPausedAt: null,
    pausedBizMins,
    resolveDueAt: addBusinessMinutes(state.slaStartedAt, policy.resolveMins + pausedBizMins, c),
  };
}

/**
 * New policy (priority change): deadlines are recomputed from the ORIGINAL start with the new
 * targets. A deadline already in the past is breached by the next sweep (never un-breached).
 */
export function recomputeForPolicy(
  state: SlaState & { createdAt: Date },
  policy: SlaPolicySnapshot,
  cal: BusinessCalendar | null,
): { firstResponseDueAt?: Date; resolveDueAt: Date } {
  const c = calOf(policy, cal);
  return {
    ...(state.firstRespondedAt === null
      ? { firstResponseDueAt: addBusinessMinutes(state.createdAt, policy.firstResponseMins, c) }
      : {}),
    resolveDueAt: addBusinessMinutes(
      state.slaStartedAt,
      policy.resolveMins + state.pausedBizMins,
      c,
    ),
  };
}

/** Reopen ("Not yet" or a reply after resolution): a fresh resolve cycle from now. */
export function restartResolveClock(
  policy: SlaPolicySnapshot,
  cal: BusinessCalendar | null,
  now: Date,
) {
  return {
    slaStartedAt: now,
    slaPausedAt: null,
    pausedBizMins: 0,
    resolveDueAt: addBusinessMinutes(now, policy.resolveMins, calOf(policy, cal)),
    resolveBreachedAt: null,
  };
}
