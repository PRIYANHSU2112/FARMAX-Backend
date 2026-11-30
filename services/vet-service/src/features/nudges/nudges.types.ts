/** Reminder types of the pop-up (computed; dismissals are stored by nudge id). */
export const NUDGE_TYPES = ['RX_UNBOUGHT', 'REPEAT_CYCLE_DUE', 'LAB_CONSENT'] as const;
export type NudgeType = (typeof NUDGE_TYPES)[number];

/** `rx-<uuid>`, `cycle-<uuid>`, `lab-<uuid>`. */
export const NUDGE_ID =
  /^(rx|cycle|lab)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
