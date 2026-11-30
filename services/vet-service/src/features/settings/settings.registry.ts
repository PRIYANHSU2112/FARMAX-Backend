import Joi from 'joi';

/**
 * Typed vet settings (D-63). A key without a row uses its code default; a row overrides it.
 * Every value is validated with its own schema on write AND on read (a bad row falls back to
 * the default and is logged). Phase 2 keys (pool), Phase 3 keys (booking); later phases add theirs.
 */
export const SETTINGS = {
  topRatedMinRating: {
    schema: Joi.number().min(1).max(5).precision(1),
    default: 4.7,
    description: '"Top Rated" badge: minimum average rating (1–5).',
  },
  topRatedMinConsults: {
    schema: Joi.number().integer().min(0).max(1_000_000),
    default: 100,
    description: '"Top Rated" badge: minimum completed consultations.',
  },
  bookingHorizonDays: {
    schema: Joi.number().integer().min(1).max(60),
    default: 14,
    description: 'How many days ahead farmers can see and book slots.',
  },
  minLeadMinutes: {
    schema: Joi.number().integer().min(0).max(1440),
    default: 60,
    description: 'A slot must start at least this many minutes from now to be bookable.',
  },
  defaultFee: {
    schema: Joi.string().pattern(/^\d{1,6}\.\d{2}$/),
    default: '299.00',
    description:
      'Default consultation fee (₹, "299.00") offered when a vet profile is created. Vet pay is a fixed fee, never linked to products.',
  },
  holdTtlMinutes: {
    schema: Joi.number().integer().min(2).max(30),
    default: 10,
    description: 'A slot hold (step 1 of booking) expires after this many minutes.',
  },
  paymentWindowMinutes: {
    schema: Joi.number().integer().min(3).max(30),
    default: 10,
    description:
      'Time to pay after confirm; then PENDING_PAYMENT → PAYMENT_FAILED and the intent is cancelled.',
  },
  bufferMinutes: {
    schema: Joi.number().integer().min(0).max(60),
    default: 0,
    description:
      "Minutes after a consult slot that stay blocked for the vet (written as blockedUntil with each booking). Above 0, a slot that starts inside the previous booking's buffer is not bookable, so set the rule slot length to include it.",
  },
  instantFee: {
    schema: Joi.string().pattern(/^\d{1,6}\.\d{2}$/),
    default: '299.00',
    description: 'Fee of an instant (Consult now) request (₹, "299.00"); any vet may accept it.',
  },
  instantSlotMinutes: {
    schema: Joi.number().integer().min(10).max(60),
    default: 20,
    description: 'Length of an instant (Consult now) session; set when a vet accepts.',
  },
  instantMaxWaitMinutes: {
    schema: Joi.number().integer().min(5).max(240),
    default: 30,
    description:
      'An instant request with no vet after this total wait (from the first queue time) → TIMED_OUT + full refund.',
  },
  assignStartMinutes: {
    schema: Joi.number().integer().min(1).max(30),
    default: 5,
    description:
      'An accepted instant request not started within this many minutes goes back to the queue.',
  },
  maxAssignAttempts: {
    schema: Joi.number().integer().min(1).max(10),
    default: 3,
    description:
      'After this many accepted-but-not-started attempts an instant request → NO_SHOW_VET + refund.',
  },
  cancelFullRefundMinutes: {
    schema: Joi.number().integer().min(0).max(2880),
    default: 120,
    description:
      'A farmer cancel at least this many minutes before the slot gets a full refund; later cancels get no refund.',
  },
  noShowGraceMinutes: {
    schema: Joi.number().integer().min(5).max(120),
    default: 15,
    description:
      'Minutes after the slot start before a no-show can be marked (vet: farmer absent; sweep: vet never started).',
  },
  autoEndIdleMinutes: {
    schema: Joi.number().integer().min(10).max(240),
    default: 30,
    description:
      'An IN_PROGRESS consult idle this many minutes past blockedUntil is ended by the auto-end job.',
  },
  reminderMinutesBefore: {
    schema: Joi.number().integer().min(5).max(240),
    default: 15,
    description:
      'Booked consult reminder (push; WhatsApp if the farmer opted in) this many minutes before the slot.',
  },
  maxCallAttempts: {
    schema: Joi.number().integer().min(1).max(5),
    default: 3,
    description: 'Masked call attempts per consult on NO_ANSWER / BUSY.',
  },
  maxCallSeconds: {
    schema: Joi.number().integer().min(300).max(7200),
    default: 1800,
    description: 'Longest masked call bridge (seconds).',
  },
  dmWindowDays: {
    schema: Joi.number().integer().min(1).max(365),
    default: 90,
    description:
      'A farmer and a vet may message each other for this many days after their last consult (history stays readable).',
  },
  rxValidityDays: {
    schema: Joi.number().integer().min(1).max(90),
    default: 30,
    description:
      'Default validity of a prescription (days from issue) when the vet does not set one.',
  },
  patientWindowDays: {
    schema: Joi.number().integer().min(1).max(365),
    default: 90,
    description:
      'A vet may open a farm (patient record) and prescribe without a new consult for this many days after their last consult with it.',
  },
  antimicrobialMolecules: {
    schema: Joi.array().items(Joi.string().trim().lowercase().min(3).max(60)).max(200).unique(),
    default: [
      'amoxicillin',
      'ampicillin',
      'chlortetracycline',
      'ciprofloxacin',
      'colistin',
      'doxycycline',
      'enrofloxacin',
      'erythromycin',
      'florfenicol',
      'gentamicin',
      'lincomycin',
      'neomycin',
      'norfloxacin',
      'oxytetracycline',
      'spectinomycin',
      'sulfadiazine',
      'tiamulin',
      'tilmicosin',
      'trimethoprim',
      'tylosin',
    ],
    description:
      'Molecules that make a prescription ANTIMICROBIAL (with the product flag and the vet tick); reportable (FR-RX-15).',
  },
  rxInteractions: {
    schema: Joi.array()
      .items(
        Joi.object({
          a: Joi.string().trim().lowercase().min(3).max(60).required(),
          b: Joi.string().trim().lowercase().min(3).max(60).required(),
          note: Joi.string().trim().min(3).max(200).required(),
        }),
      )
      .max(500),
    default: [],
    description: 'Molecule pairs that raise an INTERACTION warning (here or with an Rx in force).',
  },
  speciesForBirdType: {
    schema: Joi.object().pattern(
      Joi.string().valid('LAYER', 'BROILER', 'BREEDER', 'PULLET', 'COCKEREL'),
      Joi.array().items(Joi.string().trim().uppercase().max(40)).max(20),
    ),
    default: {
      LAYER: ['CHICKEN', 'POULTRY', 'LAYER'],
      BROILER: ['CHICKEN', 'POULTRY', 'BROILER'],
      BREEDER: ['CHICKEN', 'POULTRY', 'BREEDER'],
      PULLET: ['CHICKEN', 'POULTRY', 'LAYER', 'PULLET'],
      COCKEREL: ['CHICKEN', 'POULTRY', 'COCKEREL'],
    },
    description:
      'Product label species codes that fit each bird type (OFF_LABEL warning when a product lists species and none fit).',
  },
  repeatOpenDaysBefore: {
    schema: Joi.number().integer().min(0).max(14),
    default: 3,
    description:
      'Auto-repeat: a cycle opens for payment (and the farmer is prompted) this many days before it is due.',
  },
  repeatHowItWorks: {
    schema: Joi.array().items(Joi.string().trim().min(3).max(300)).max(10),
    default: [
      'Your vet sets how often and how many times the medicine is sent.',
      'Each cycle opens for payment a few days before it is due; we remind you.',
      'Unpaid by the cut-off? The cycle is skipped, with no penalty.',
      'The last cycle needs a clinical review: only your vet can renew the plan.',
    ],
    description: 'Auto-repeat screen: the "How it works" lines.',
  },
  withdrawalShareDays: {
    schema: Joi.number().integer().min(1).max(60),
    default: 14,
    description: 'Withdrawal tracker: how long a "share safe dates" link stays valid.',
  },
  labConsentHours: {
    schema: Joi.number().integer().min(1).max(168),
    default: 48,
    description:
      'Vet-requested lab test: hours the farmer has to approve (always ends before the pickup slot).',
  },
  labMinLeadHours: {
    schema: Joi.number().integer().min(0).max(72),
    default: 2,
    description: 'A lab pickup slot must start at least this many hours from now to be booked.',
  },
  nudgeSnoozeMaxDays: {
    schema: Joi.number().integer().min(1).max(30),
    default: 7,
    description: 'Reminder pop-up: the longest a farmer may snooze one reminder.',
  },
} as const satisfies Record<string, { schema: Joi.Schema; default: unknown; description: string }>;

export type SettingKey = keyof typeof SETTINGS;
/** Literal defaults → the value types a stored row may hold. */
type Widen<T> = T extends number
  ? number
  : T extends string
    ? string
    : T extends readonly (infer U)[]
      ? readonly (U extends string ? string : Widen<U>)[]
      : T extends object
        ? { readonly [P in keyof T]: Widen<T[P]> }
        : T;
export type Settings = { [K in SettingKey]: Widen<(typeof SETTINGS)[K]['default']> };

export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];

/** Settings that change what farmers see in the vet pool (a write bumps the pool version). */
export const POOL_SETTINGS: ReadonlySet<SettingKey> = new Set([
  'topRatedMinRating',
  'topRatedMinConsults',
  'bookingHorizonDays',
  'minLeadMinutes',
]);

/** The value of one key, or the reason it is invalid. */
export const validateSetting = (
  key: SettingKey,
  value: unknown,
): { ok: true; value: unknown } | { ok: false; message: string } => {
  const { error, value: v } = SETTINGS[key].schema.validate(value, { convert: false }) as {
    error?: Joi.ValidationError;
    value: unknown;
  };
  return error === undefined ? { ok: true, value: v } : { ok: false, message: error.message };
};

/** Defaults overlaid with the valid stored values. */
export const resolveSettings = (rows: readonly { key: string; value: unknown }[]): Settings => {
  const out: Record<string, unknown> = Object.fromEntries(
    SETTING_KEYS.map((k) => [k, SETTINGS[k].default]),
  );
  for (const row of rows) {
    if (!(row.key in SETTINGS)) continue;
    const checked = validateSetting(row.key as SettingKey, row.value);
    if (checked.ok) out[row.key] = checked.value;
  }
  return out as Settings;
};
