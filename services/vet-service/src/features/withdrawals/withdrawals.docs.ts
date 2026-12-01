import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_DOCTOR,
  AUTH_FARMER,
  doctorTag,
  farmerTag,
  AUTH_STAFF_GLOBAL,
  adminTag,
} from '../../docs/shared.js';
import { WITHDRAWAL_STATUSES } from './withdrawals.rules.js';

export const WITHDRAWALS_AREA = 'Withdrawal tracker';
const tag = farmerTag(WITHDRAWALS_AREA);

export const WithdrawalCardSchema = Joi.object({
  courseId: Joi.string().required(),
  status: Joi.string()
    .valid(...WITHDRAWAL_STATUSES)
    .required(),
  shedName: Joi.string().required(),
  birdCount: Joi.number().integer().required(),
  birdType: Joi.string().required(),
  product: Joi.string().required(),
  rxId: Joi.string().required(),
  rxNo: Joi.string().required(),
  startedOn: Joi.string().allow(null).required(),
  courseDay: Joi.object({ n: Joi.number().integer(), of: Joi.number().integer() })
    .required()
    .description('"Day 3 of 5"'),
  dosesLogged: Joi.number().integer().required(),
  loggedToday: Joi.boolean().required(),
  eggSafeOn: Joi.string().required(),
  eggDaysRemaining: Joi.number().integer().required(),
  meatSafeOn: Joi.string().required(),
  meatDaysRemaining: Joi.number().integer().required(),
  plannedLastDose: Joi.string().required(),
  lastDoseOn: Joi.string().required(),
  clearanceText: Joi.string().allow(null).required(),
  allSafeOn: Joi.string().required().description('The later of the egg and meat safe dates'),
}).meta({ className: 'VetWithdrawalCard' });

/** C-20b Withdrawal tracker. */
export const WithdrawalListSchema = Joi.object({
  banner: Joi.object({
    count: Joi.number().integer(),
    shedNames: Joi.array().items(Joi.string()),
  }).required(),
  cards: Joi.array().items(WithdrawalCardSchema).required(),
}).meta({ className: 'VetWithdrawalList' });

export const withdrawalsDocs = {
  list: {
    tag,
    summary: 'Withdrawal tracker (C-20b)',
    description:
      'Banner (sheds in withdrawal) and one card per medicine × flock: status (IN_WITHDRAWAL, ENDS_TOMORROW, SAFE, CLEARANCE_LOGGED), course day, egg / meat safe dates and days left, planned and actual last dose. Safe = last dose + withdrawal days (IST). The language selector is app i18n.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Tracker', data: WithdrawalListSchema },
  },
  start: {
    tag,
    summary: 'Start a course',
    description:
      'Sets the start day (default today, ≤ 7 days back). Idempotent: the first start wins.',
    auth: AUTH_FARMER,
    errors: [404, 422],
    success: { status: 200, description: 'Card', data: WithdrawalCardSchema },
  },
  logDose: {
    tag,
    summary: 'Log a dose',
    description:
      'One dose per day (a double tap replays). A late or missed dose moves the safe dates. 409 `COURSE_COMPLETE` when every dose is logged.',
    auth: AUTH_FARMER,
    errors: [404, 409, 422],
    success: { status: 200, description: 'Card', data: WithdrawalCardSchema },
  },
  share: {
    tag,
    summary: 'Share safe dates with egg trader',
    description:
      'A public link (valid `withdrawalShareDays`, default 14) + WhatsApp text. The page shows sheds, medicine and safe dates only.',
    auth: AUTH_FARMER,
    errors: [404, 422],
    success: { status: 200, description: 'Link' },
  },
  publicSafeDates: {
    tag,
    summary: 'Safe dates (public link)',
    description: 'Shed, birds, medicine, Rx number, status and safe dates. No farm or farmer data.',
    public: true,
    errors: [404],
    success: { status: 200, description: 'Safe dates' },
  },
  clearance: {
    tag: doctorTag(WITHDRAWALS_AREA),
    summary: 'Log residue clearance',
    description:
      'The prescriber only, after the last dose (409 `COURSE_RUNNING`); once (409 `ALREADY_CLEARED`). Audited.',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409],
    success: { status: 200, description: 'Card', data: WithdrawalCardSchema },
  },
  adminList: {
    tag: adminTag(WITHDRAWALS_AREA),
    summary: 'Safe-to-sell dates',
    description:
      'Withdrawal courses of every farm, newest first. Filters: `farmId`, `open` (clearance not logged yet). Safe dates = last dose + withdrawal days; null when there is no withdrawal for that produce.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.view',
    errors: [422],
    success: {
      status: 200,
      description: 'Page',
      paginated: true,
      data: Joi.object({
        id: Joi.string().guid(),
        rxId: Joi.string().guid(),
        rxNo: Joi.string(),
        farmId: Joi.string().guid(),
        shedName: Joi.string(),
        birdType: Joi.string(),
        birdCount: Joi.number().integer(),
        productName: Joi.string(),
        plannedStart: Joi.string(),
        startedOn: Joi.string().allow(null),
        durationDays: Joi.number().integer(),
        eggDays: Joi.number().integer(),
        meatDays: Joi.number().integer(),
        safeEggDate: Joi.string().allow(null),
        safeMeatDate: Joi.string().allow(null),
        clearanceLoggedAt: Joi.date().iso().allow(null),
        createdAt: Joi.date().iso(),
      }),
    },
  },
} satisfies Record<string, RouteDocs>;
