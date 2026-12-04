import Joi from 'joi';

/** Document types (mirror of the Prisma enum `LgxDocType`). */
export const DOC_TYPES = [
  'DRIVING_LICENCE',
  'COLD_CHAIN_TRAINING',
  'AADHAAR',
  'PAN',
  'VEHICLE_INSURANCE',
  'VEHICLE_PERMIT',
  'PUC',
  'VEHICLE_FITNESS',
] as const;
export type DocType = (typeof DOC_TYPES)[number];
export const DRIVER_DOC_TYPES: readonly DocType[] = DOC_TYPES.slice(0, 4);
export const VEHICLE_DOC_TYPES: readonly DocType[] = DOC_TYPES.slice(4);

/** Business settings of the driver app (D-67 §4.4); Phase 1 keys. */
export interface SettingValues {
  /** "Due soon" notices N days before a document's valid-until (largest first). */
  documents: { dueSoonDays: number[] };
  /** Documents that must be VERIFIED and in date for trips (cold = refrigerated / CC_* loads). */
  eligibility: { driver: DocType[]; coldDriver: DocType[]; vehicle: DocType[] };
  /** Current location-tracking consent text version (the app must accept this version). */
  consent: { locationVersion: number };
  /** Shift rules: auto-close without / with a running trip; odometer photo at start and end. */
  shifts: { autoCloseHours: number; longTripCloseHours: number; odometerPhotoRequired: boolean };
  /** Route estimates: straight-line km × roadFactor, at avgSpeedKmh. */
  geo: { roadFactor: number; avgSpeedKmh: number };
  /** Pickup / drop custody: condition checks the driver confirms (step 2). */
  custody: { conditionItems: { key: string; label: string }[] };
  /** Delivery handover: minimum farm-gate photos and the failure reasons (PRD §4.4). */
  delivery: { minPhotos: number; failureReasons: FailureReason[] };
  /** Help numbers on the app (dispatcher per home warehouse id). */
  contacts: {
    support: Contact | null;
    emergency: Contact | null;
    dispatchers: Record<string, Contact>;
  };
  /**
   * Earnings (Phase 6): a DRAFT statement settles `settleHours` after the day's last shift ends;
   * asset returns are awaited `assetWaitHours`; km review flags trip GPS km outside
   * kmLowPct…kmHighPct of the planned route or a GPS gap over maxGapMin; bank changes cool down.
   */
  earnings: {
    /**
     * MANUAL (default, user decision 2026-12-04): finance approves, the driver's warehouse pays by
     * hand and records it ("Mark paid"); finance checks the passbook. RAZORPAYX: automatic payouts
     * and penny-drop checks through payment-service.
     */
    payoutMode: 'MANUAL' | 'RAZORPAYX';
    settleHours: number;
    assetWaitHours: number;
    kmLowPct: number;
    kmHighPct: number;
    maxGapMin: number;
    bankCoolingHours: number;
    passbookDays: number;
  };
  /** TDS per driver type (defaults = section 194C; the CA must confirm before live payouts). */
  tds: Record<DriverType, TdsRule>;
}
export type DriverType = 'EMPLOYEE' | 'PARTNER' | 'THREE_PL';
export interface TdsRule {
  enabled: boolean;
  section: string;
  rateWithPanPct: number;
  rateWithoutPanPct: number;
  /** One payment above this is taxed even below the annual threshold. */
  singleThresholdPaise: number;
  /** Once a financial year's total crosses this, the whole year is taxed (catch-up). */
  annualThresholdPaise: number;
}
export interface FailureReason {
  code: string;
  label: string;
  requiresPhoto: boolean;
  minContactAttempts: number;
  /** What LOG is proposed to do: REATTEMPT · RETURN · REVIEW. */
  proposedAction: 'REATTEMPT' | 'RETURN' | 'REVIEW';
  active: boolean;
}

export interface Contact {
  name: string;
  phone: string;
}
export type SettingKey = keyof SettingValues;
export const SETTING_KEYS = [
  'documents',
  'eligibility',
  'consent',
  'shifts',
  'geo',
  'custody',
  'delivery',
  'contacts',
  'earnings',
  'tds',
] as const satisfies readonly SettingKey[];

const TDS_194C: TdsRule = {
  enabled: true,
  section: '194C',
  rateWithPanPct: 1,
  rateWithoutPanPct: 20,
  singleThresholdPaise: 3_000_000,
  annualThresholdPaise: 10_000_000,
};

export const SETTING_DEFAULTS: SettingValues = {
  documents: { dueSoonDays: [30, 7, 1] },
  eligibility: {
    driver: ['DRIVING_LICENCE', 'AADHAAR'],
    coldDriver: ['COLD_CHAIN_TRAINING'],
    vehicle: ['VEHICLE_INSURANCE', 'VEHICLE_PERMIT', 'PUC', 'VEHICLE_FITNESS'],
  },
  consent: { locationVersion: 1 },
  shifts: { autoCloseHours: 14, longTripCloseHours: 36, odometerPhotoRequired: true },
  geo: { roadFactor: 1.3, avgSpeedKmh: 30 },
  custody: {
    conditionItems: [
      { key: 'packaging_intact', label: 'Boxes and shippers undamaged' },
      { key: 'seals_intact', label: 'Seals intact and numbers match' },
      { key: 'no_leaks', label: 'No leaks, stains or wet boxes' },
      { key: 'labels_readable', label: 'Labels readable' },
    ],
  },
  delivery: {
    minPhotos: 2,
    failureReasons: [
      {
        code: 'CUS-01',
        label: 'Customer not available',
        requiresPhoto: true,
        minContactAttempts: 2,
        proposedAction: 'REATTEMPT',
        active: true,
      },
      {
        code: 'CUS-02',
        label: 'Customer refused the delivery',
        requiresPhoto: false,
        minContactAttempts: 0,
        proposedAction: 'RETURN',
        active: true,
      },
      {
        code: 'LOC-01',
        label: 'Address not found',
        requiresPhoto: true,
        minContactAttempts: 2,
        proposedAction: 'REATTEMPT',
        active: true,
      },
      {
        code: 'LOC-02',
        label: 'Farm not reachable (road / weather)',
        requiresPhoto: true,
        minContactAttempts: 0,
        proposedAction: 'REATTEMPT',
        active: true,
      },
      {
        code: 'SHP-01',
        label: 'Goods damaged or temperature excursion',
        requiresPhoto: true,
        minContactAttempts: 0,
        proposedAction: 'RETURN',
        active: true,
      },
      {
        code: 'OTH-99',
        label: 'Other',
        requiresPhoto: false,
        minContactAttempts: 0,
        proposedAction: 'REVIEW',
        active: false,
      },
    ],
  },
  contacts: { support: null, emergency: null, dispatchers: {} },
  earnings: {
    payoutMode: 'MANUAL',
    settleHours: 6,
    assetWaitHours: 24,
    kmLowPct: 70,
    kmHighPct: 150,
    maxGapMin: 15,
    bankCoolingHours: 48,
    passbookDays: 7,
  },
  // EMPLOYEE incentives go through payroll TDS (monthly report), so no TDS here.
  tds: { EMPLOYEE: { ...TDS_194C, enabled: false }, PARTNER: TDS_194C, THREE_PL: TDS_194C },
};

const tdsRule = Joi.object({
  enabled: Joi.boolean().required(),
  section: Joi.string().trim().max(10).required(),
  rateWithPanPct: Joi.number().min(0).max(30).precision(2).required(),
  rateWithoutPanPct: Joi.number().min(0).max(30).precision(2).required(),
  singleThresholdPaise: Joi.number().integer().min(0).required(),
  annualThresholdPaise: Joi.number().integer().min(0).required(),
});

const contact = Joi.object({
  name: Joi.string().trim().min(2).max(80).required(),
  phone: Joi.string()
    .pattern(/^\+?[0-9]{6,15}$/)
    .required(),
});

const docList = (types: readonly DocType[]) =>
  Joi.array()
    .items(Joi.string().valid(...types))
    .unique()
    .required();

export const SETTING_SCHEMAS: Record<SettingKey, Joi.ObjectSchema> = {
  documents: Joi.object({
    dueSoonDays: Joi.array()
      .items(Joi.number().integer().min(1).max(90))
      .min(1)
      .max(5)
      .unique()
      .required(),
  }),
  eligibility: Joi.object({
    driver: docList(DRIVER_DOC_TYPES),
    coldDriver: docList(DRIVER_DOC_TYPES),
    vehicle: docList(VEHICLE_DOC_TYPES),
  }),
  consent: Joi.object({ locationVersion: Joi.number().integer().min(1).max(1000).required() }),
  shifts: Joi.object({
    autoCloseHours: Joi.number().integer().min(4).max(24).required(),
    longTripCloseHours: Joi.number().integer().min(12).max(72).required(),
    odometerPhotoRequired: Joi.boolean().required(),
  }),
  geo: Joi.object({
    roadFactor: Joi.number().min(1).max(3).required(),
    avgSpeedKmh: Joi.number().min(5).max(120).required(),
  }),
  custody: Joi.object({
    conditionItems: Joi.array()
      .items(
        Joi.object({
          key: Joi.string()
            .pattern(/^[a-z][a-z0-9_]{1,39}$/)
            .required(),
          label: Joi.string().trim().min(3).max(120).required(),
        }),
      )
      .min(1)
      .max(20)
      .unique('key')
      .required(),
  }),
  delivery: Joi.object({
    minPhotos: Joi.number().integer().min(0).max(6).required(),
    failureReasons: Joi.array()
      .items(
        Joi.object({
          code: Joi.string()
            .pattern(/^[A-Z]{3}-\d{2}$/)
            .required(),
          label: Joi.string().trim().min(3).max(80).required(),
          requiresPhoto: Joi.boolean().required(),
          minContactAttempts: Joi.number().integer().min(0).max(5).required(),
          proposedAction: Joi.string().valid('REATTEMPT', 'RETURN', 'REVIEW').required(),
          active: Joi.boolean().required(),
        }),
      )
      .min(1)
      .max(30)
      .unique('code')
      .required(),
  }),
  contacts: Joi.object({
    support: contact.allow(null).required(),
    emergency: contact.allow(null).required(),
    dispatchers: Joi.object().pattern(Joi.string().guid(), contact).max(500).required(),
  }),
  earnings: Joi.object({
    payoutMode: Joi.string().valid('MANUAL', 'RAZORPAYX').required(),
    settleHours: Joi.number().integer().min(1).max(72).required(),
    assetWaitHours: Joi.number().integer().min(1).max(168).required(),
    kmLowPct: Joi.number().integer().min(10).max(100).required(),
    kmHighPct: Joi.number().integer().min(100).max(500).required(),
    maxGapMin: Joi.number().integer().min(5).max(240).required(),
    bankCoolingHours: Joi.number().integer().min(0).max(168).required(),
    passbookDays: Joi.number().integer().min(1).max(7).required(),
  }),
  tds: Joi.object({
    EMPLOYEE: tdsRule.required(),
    PARTNER: tdsRule.required(),
    THREE_PL: tdsRule.required(),
  }),
};
