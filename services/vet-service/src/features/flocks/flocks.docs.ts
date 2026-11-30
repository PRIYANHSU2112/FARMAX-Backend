import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_FARMER,
  IDEMPOTENCY_HEADER,
  IDS,
  IF_MATCH_HEADER,
  VERSION_CONFLICT,
  farmerTag,
} from '../../docs/shared.js';
import {
  ADJUSTMENT_SOURCES,
  ADJUSTMENT_TYPES,
  BIRD_TYPES,
  FLOCK_STATUSES,
  SHED_HOUSINGS,
  SHED_STATUSES,
} from './flocks.types.js';

export const FLOCKS_AREA = 'Sheds & flocks';
const tag = farmerTag(FLOCKS_AREA);

const day = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
const at = Joi.string().isoDate();
const nullableNumber = Joi.number().allow(null);

// ── response shapes (also used by the Figma contract tests) ──

export const ShedViewSchema = Joi.object({
  id: Joi.string().required(),
  farmId: Joi.string().required(),
  name: Joi.string().required(),
  housing: Joi.string()
    .valid(...SHED_HOUSINGS)
    .required(),
  capacity: nullableNumber.required(),
  status: Joi.string()
    .valid(...SHED_STATUSES)
    .required(),
  version: Joi.number().integer().required(),
  activeFlock: Joi.object({
    id: Joi.string().required(),
    birdType: Joi.string()
      .valid(...BIRD_TYPES)
      .required(),
    currentCount: Joi.number().integer().required(),
  })
    .allow(null)
    .required(),
  createdAt: at.required(),
  updatedAt: at.required(),
}).meta({ className: 'VetShed' });

/** "About which flock?" (C-21b): shedName · currentCount birdType · week · placed date. */
export const FlockViewSchema = Joi.object({
  id: Joi.string().required(),
  shedId: Joi.string().required(),
  shedName: Joi.string().required(),
  farmId: Joi.string().required(),
  birdType: Joi.string()
    .valid(...BIRD_TYPES)
    .required(),
  breed: Joi.string().allow(null).required(),
  placedOn: day.required(),
  ageAtPlacementDays: Joi.number().integer().required(),
  ageDays: Joi.number().integer().required(),
  ageWeek: Joi.number().integer().required(),
  initialStrength: Joi.number().integer().required(),
  currentCount: Joi.number().integer().required(),
  avgWeightKg: Joi.string().allow(null).required().description('Fixed-scale decimal, e.g. "1.600"'),
  weighedOn: day.allow(null).required(),
  status: Joi.string()
    .valid(...FLOCK_STATUSES)
    .required(),
  closedAt: at.allow(null).required(),
  version: Joi.number().integer().required(),
  updatedAt: at.required(),
}).meta({ className: 'VetFlock' });

export const AdjustmentViewSchema = Joi.object({
  id: Joi.string().required(),
  flockId: Joi.string().required(),
  effectiveDate: day.required(),
  type: Joi.string()
    .valid(...ADJUSTMENT_TYPES)
    .required(),
  delta: Joi.number().integer().required(),
  correctsType: Joi.string()
    .valid(...ADJUSTMENT_TYPES)
    .allow(null)
    .required(),
  correctsAdjustmentId: Joi.string().allow(null).required(),
  reason: Joi.string().allow(null).required(),
  source: Joi.string()
    .valid(...ADJUSTMENT_SOURCES)
    .required(),
  createdAt: at.required(),
  currentCount: nullableNumber.required(),
}).meta({ className: 'VetFlockAdjustment' });

export const ProductionViewSchema = Joi.object({
  flockId: Joi.string().required(),
  date: day.required(),
  eggsCollected: Joi.number().integer().required(),
  birdsAlive: Joi.number().integer().required(),
  henDayPct: nullableNumber.required(),
  version: Joi.number().integer().required(),
  updatedAt: at.required(),
}).meta({ className: 'VetFlockProduction' });

/** "Mortality · Shed 3 (last 7 days) 0.25% / day ↑" + "Hen-day egg production 91% → 86%" (C-21c). */
export const TrendViewSchema = Joi.object({
  flockId: Joi.string().required(),
  shedName: Joi.string().required(),
  birdType: Joi.string()
    .valid(...BIRD_TYPES)
    .required(),
  from: day.required(),
  to: day.required(),
  days: Joi.array()
    .items(
      Joi.object({
        date: day.required(),
        deaths: nullableNumber.required(),
        mortalityPct: nullableNumber.required(),
        birdsAtDayEnd: Joi.number().integer().required(),
        eggs: nullableNumber.required(),
        henDayPct: nullableNumber.required(),
      }),
    )
    .required(),
  summary: Joi.object({
    mortality: Joi.object({
      latestPct: nullableNumber.required(),
      averagePct: nullableNumber.required(),
      direction: Joi.string().valid('UP', 'DOWN', 'FLAT').allow(null).required(),
    }).required(),
    henDay: Joi.object({
      first: Joi.number().required(),
      last: Joi.number().required(),
      delta: Joi.number().required(),
    })
      .allow(null)
      .required(),
  }).required(),
}).meta({ className: 'VetFlockTrend' });

// ── examples (Figma: Sri Lakshmi Poultry, Shed 3 · 15,200 layers) ──

const SHED = {
  id: IDS.shed,
  farmId: IDS.farm,
  name: 'Shed 3',
  housing: 'CAGE',
  capacity: 16000,
  status: 'ACTIVE',
  version: 0,
  activeFlock: { id: IDS.flock, birdType: 'LAYER', currentCount: 15200 },
  createdAt: '2026-02-10T04:30:00.000Z',
  updatedAt: '2026-02-10T04:30:00.000Z',
};

const FLOCK = {
  id: IDS.flock,
  shedId: IDS.shed,
  shedName: 'Shed 3',
  farmId: IDS.farm,
  birdType: 'LAYER',
  breed: 'BV-300',
  placedOn: '2026-02-12',
  ageAtPlacementDays: 126,
  ageDays: 238,
  ageWeek: 35,
  initialStrength: 15600,
  currentCount: 15200,
  avgWeightKg: '1.600',
  weighedOn: '2026-09-28',
  status: 'ACTIVE',
  closedAt: null,
  version: 12,
  updatedAt: '2026-10-01T04:30:00.000Z',
};

const ADJUSTMENT = {
  id: IDS.adjustment,
  flockId: IDS.flock,
  effectiveDate: '2026-10-01',
  type: 'MORTALITY',
  delta: -38,
  correctsType: null,
  correctsAdjustmentId: null,
  reason: null,
  source: 'FARMER',
  createdAt: '2026-10-01T12:30:00.000Z',
  currentCount: 15162,
};

const notFound = (what: string) => ({ message: `${what} not found` });
const FARM_NOT_ACTIVE = {
  summary: 'Farm not active',
  message: 'This farm is not active yet',
  details: { reason: 'FARM_NOT_ACTIVE' },
};

export const flocksDocs = {
  listSheds: {
    tag,
    summary: "A farm's sheds",
    description:
      'Sheds of one farm (not archived unless `status=ARCHIVED`), with the flock placed in each. Feeds the shed list behind "About which flock?".',
    auth: AUTH_FARMER,
    errors: [404],
    success: {
      status: 200,
      description: 'Sheds',
      data: Joi.array().items(ShedViewSchema),
      example: { success: true, data: [SHED] },
    },
  },
  createShed: {
    tag,
    summary: 'Add a shed',
    description: 'Shed names are unique per farm among sheds that are not archived.',
    auth: AUTH_FARMER,
    errors: [404, 409, 422],
    requestExample: { name: 'Shed 3', housing: 'CAGE', capacity: 16000 },
    errorExamples: {
      409: [
        {
          summary: 'Name taken',
          message: 'This farm already has a shed named "Shed 3"',
          details: { reason: 'SHED_NAME_TAKEN' },
        },
        FARM_NOT_ACTIVE,
      ],
    },
    success: {
      status: 201,
      description: 'Created',
      data: ShedViewSchema,
      example: { success: true, data: { ...SHED, activeFlock: null } },
    },
  },
  updateShed: {
    tag,
    summary: 'Edit a shed',
    description:
      'Rename, change housing / capacity, or move ACTIVE ⇄ INACTIVE. A shed with an active flock cannot be deactivated (409 `SHED_HAS_FLOCK`). Send the `version` you read as `If-Match`.',
    auth: AUTH_FARMER,
    headers: IF_MATCH_HEADER,
    errors: [400, 404, 409, 422],
    requestExample: { name: 'Shed 3 (layers)' },
    errorExamples: { 409: VERSION_CONFLICT },
    success: {
      status: 200,
      description: 'Updated',
      data: ShedViewSchema,
      example: { success: true, data: { ...SHED, name: 'Shed 3 (layers)', version: 1 } },
    },
  },
  archiveShed: {
    tag,
    summary: 'Archive a shed',
    description:
      'Terminal. Refused while a flock is placed in the shed (409 `SHED_HAS_FLOCK`). Its flocks and history stay readable.',
    auth: AUTH_FARMER,
    errors: [404, 409],
    errorExamples: {
      409: {
        message: 'Close the flock in this shed before archiving it',
        details: { reason: 'SHED_HAS_FLOCK' },
      },
    },
    success: {
      status: 200,
      description: 'Archived',
      data: ShedViewSchema,
      example: { success: true, data: { ...SHED, status: 'ARCHIVED', activeFlock: null } },
    },
  },
  listFlocks: {
    tag,
    summary: 'A farm\'s flocks ("About which flock?")',
    description:
      'C-21b flock picker: shed name, live bird count, bird type, age (days / week) and placement date. `status=ACTIVE` for the picker.',
    auth: AUTH_FARMER,
    errors: [404],
    success: {
      status: 200,
      description: 'Flocks',
      data: Joi.array().items(FlockViewSchema),
      example: { success: true, data: [FLOCK] },
    },
  },
  placeFlock: {
    tag,
    summary: 'Place a flock in a shed',
    description:
      'One ACTIVE flock per shed (409 `SHED_OCCUPIED`). `initialStrength` is fixed forever; the live count then changes only through ledger entries. `placedOn` cannot be in the future (IST).',
    auth: AUTH_FARMER,
    errors: [404, 409, 422],
    requestExample: {
      birdType: 'LAYER',
      breed: 'BV-300',
      placedOn: '2026-02-12',
      ageAtPlacementDays: 126,
      initialStrength: 15600,
      avgWeightKg: 1.6,
    },
    errorExamples: {
      409: {
        message: 'This shed already has an active flock; close it first',
        details: { reason: 'SHED_OCCUPIED' },
      },
    },
    success: {
      status: 201,
      description: 'Placed',
      data: FlockViewSchema,
      example: { success: true, data: { ...FLOCK, currentCount: 15600, version: 0 } },
    },
  },
  getFlock: {
    tag,
    summary: 'One flock',
    auth: AUTH_FARMER,
    errors: [404],
    errorExamples: { 404: notFound('Flock') },
    success: {
      status: 200,
      description: 'Flock',
      data: FlockViewSchema,
      example: { success: true, data: FLOCK },
    },
  },
  updateFlock: {
    tag,
    summary: 'Edit a flock (breed, body weight)',
    description:
      'Only breed, average body weight and the weighing date. The bird count is NEVER edited here: use ledger entries. Send the `version` you read as `If-Match`.',
    auth: AUTH_FARMER,
    headers: IF_MATCH_HEADER,
    errors: [400, 404, 409, 422],
    requestExample: { avgWeightKg: 1.65, weighedOn: '2026-10-01' },
    errorExamples: { 409: VERSION_CONFLICT },
    success: {
      status: 200,
      description: 'Updated',
      data: FlockViewSchema,
      example: { success: true, data: { ...FLOCK, avgWeightKg: '1.650', version: 13 } },
    },
  },
  closeFlock: {
    tag,
    summary: 'Close a flock',
    description:
      'ACTIVE → DEPLETED, SOLD or CLOSED (terminal). A closed flock takes no more ledger entries or egg logs.',
    auth: AUTH_FARMER,
    errors: [404, 409, 422],
    requestExample: { status: 'SOLD', reason: 'Spent hens sold to trader' },
    errorExamples: {
      409: { message: 'This flock is already closed', details: { reason: 'FLOCK_CLOSED' } },
    },
    success: {
      status: 200,
      description: 'Closed',
      data: FlockViewSchema,
      example: {
        success: true,
        data: { ...FLOCK, status: 'SOLD', closedAt: '2026-11-20T10:00:00.000Z' },
      },
    },
  },
  adjust: {
    tag,
    summary: 'Log deaths, culls, sales or transfers (bird-count ledger)',
    description: [
      'Append-only ledger; the live count is `initialStrength + Σ delta`.',
      '- `MORTALITY` / `CULL` / `SALE` / `TRANSFER_OUT`: positive `count` (MORTALITY may be 0 = "no deaths today"). `TRANSFER_IN`: positive `count`.',
      '- One MORTALITY entry per day: a second one answers 409 `USE_CORRECTION` (with the existing `adjustmentId`).',
      '- `CORRECTION`: signed `delta` ≠ 0, `correctsType`, a `reason` (audited) and optionally `correctsAdjustmentId` (same type and date). It shows on the day it corrects.',
      '- `effectiveDate`: from the placement date to today (IST). A backdated loss may not leave any earlier day below 0 birds (409 `COUNT_BELOW_ZERO`). A closed flock answers 409 `FLOCK_CLOSED`.',
    ].join('\n'),
    auth: AUTH_FARMER,
    headers: IDEMPOTENCY_HEADER,
    errors: [400, 404, 409, 422],
    requestExample: { type: 'MORTALITY', effectiveDate: '2026-10-01', count: 38 },
    errorExamples: {
      409: [
        {
          summary: 'Deaths already logged',
          message: 'Deaths for 2026-10-01 are already logged; send a CORRECTION instead',
          details: { reason: 'USE_CORRECTION', adjustmentId: IDS.adjustment },
        },
        {
          summary: 'Not enough birds',
          message: 'Only 120 birds are in this flock',
          details: { reason: 'COUNT_BELOW_ZERO', currentCount: 120 },
        },
      ],
    },
    success: {
      status: 201,
      description: 'Logged (a replay returns the first response)',
      data: AdjustmentViewSchema,
      example: { success: true, data: ADJUSTMENT },
    },
  },
  listAdjustments: {
    tag,
    summary: 'Ledger entries of a flock (newest first)',
    auth: AUTH_FARMER,
    errors: [404],
    success: {
      status: 200,
      description: 'Entries',
      data: AdjustmentViewSchema,
      paginated: true,
      example: {
        success: true,
        data: [{ ...ADJUSTMENT, currentCount: null }],
        meta: { nextCursor: null, limit: 20 },
      },
    },
  },
  putProduction: {
    tag,
    summary: 'Log eggs collected on a day',
    description:
      'Creates the day; overwriting an existing day needs `If-Match` with its `version` (409 `VERSION_CONFLICT` otherwise). Eggs cannot exceed the birds alive that day; `henDayPct` uses the count AS OF that date.',
    auth: AUTH_FARMER,
    headers: {
      'If-Match': {
        description: 'Required only when the day already has a value: its `version`.',
      },
    },
    errors: [400, 404, 409, 422],
    requestExample: { eggsCollected: 13072 },
    errorExamples: { 409: VERSION_CONFLICT },
    success: {
      status: 200,
      description: 'Saved',
      data: ProductionViewSchema,
      example: {
        success: true,
        data: {
          flockId: IDS.flock,
          date: '2026-10-01',
          eggsCollected: 13072,
          birdsAlive: 15200,
          henDayPct: 86,
          version: 0,
          updatedAt: '2026-10-01T12:30:00.000Z',
        },
      },
    },
  },
  trend: {
    tag,
    summary: 'Mortality and hen-day trend (C-21c chart)',
    description:
      'Last `days` days (default 7, max 30) up to today (IST), or up to the close date. Per day: deaths (null = not logged), mortality % of the birds alive at the start of the day, birds alive at the end of the day, eggs and hen-day % (eggs ÷ birds alive AS OF that date). Summary: the latest rate, the average, the direction (later half vs earlier half), and hen-day first → last.',
    auth: AUTH_FARMER,
    errors: [404],
    success: {
      status: 200,
      description: 'Trend',
      data: TrendViewSchema,
      example: {
        success: true,
        data: {
          flockId: IDS.flock,
          shedName: 'Shed 3',
          birdType: 'LAYER',
          from: '2026-09-25',
          to: '2026-10-01',
          days: [
            {
              date: '2026-10-01',
              deaths: 38,
              mortalityPct: 0.25,
              birdsAtDayEnd: 15162,
              eggs: 13040,
              henDayPct: 86,
            },
          ],
          summary: {
            mortality: { latestPct: 0.25, averagePct: 0.121, direction: 'UP' },
            henDay: { first: 91, last: 86, delta: -5 },
          },
        },
      },
    },
  },
} satisfies Record<string, RouteDocs>;
