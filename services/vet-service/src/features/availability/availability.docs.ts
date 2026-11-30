import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_DOCTOR,
  AUTH_STAFF,
  IF_MATCH_HEADER,
  VERSION_CONFLICT,
  adminTag,
  doctorTag,
} from '../../docs/shared.js';

export const AVAILABILITY_AREA = 'Availability';
const tag = adminTag(AVAILABILITY_AREA);
const dtag = doctorTag(AVAILABILITY_AREA);

const RuleSchema = Joi.object({
  weekday: Joi.number().integer().min(1).max(7),
  start: Joi.string(),
  end: Joi.string(),
  slotMinutes: Joi.number().integer(),
  modes: Joi.array().items(Joi.string()),
  validFrom: Joi.string().allow(null),
  validTo: Joi.string().allow(null),
});

const TimeOffSchema = Joi.object({
  id: Joi.string(),
  startsAt: Joi.string().isoDate(),
  endsAt: Joi.string().isoDate(),
  reason: Joi.string().allow(null),
});

const HolidaySchema = Joi.object({
  id: Joi.string(),
  date: Joi.string(),
  name: Joi.string(),
  nodeId: Joi.string().allow(null),
}).meta({ className: 'VetHoliday' });

export const AvailabilityViewSchema = Joi.object({
  vetId: Joi.string().required(),
  version: Joi.number().integer().required(),
  timeZone: Joi.string().valid('Asia/Kolkata').required(),
  rules: Joi.array().items(RuleSchema).required(),
  timeOff: Joi.array().items(TimeOffSchema).required(),
  holidays: Joi.array().items(HolidaySchema).required(),
}).meta({ className: 'VetAvailability' });

const VIEW = {
  vetId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9201',
  version: 2,
  timeZone: 'Asia/Kolkata',
  rules: [
    {
      weekday: 1,
      start: '08:00',
      end: '17:00',
      slotMinutes: 30,
      modes: ['VOICE', 'CHAT'],
      validFrom: null,
      validTo: null,
    },
  ],
  timeOff: [
    {
      id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9301',
      startsAt: '2026-12-01T03:30:00.000Z',
      endsAt: '2026-12-10T12:30:00.000Z',
      reason: 'Annual leave',
    },
  ],
  holidays: [
    {
      id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9302',
      date: '2027-01-14',
      name: 'Sankranti',
      nodeId: null,
    },
  ],
};

const RULES_TEXT =
  'Weekly windows in IST (`start` / `end` "HH:MM", `end` may be "24:00"), cut into `slotMinutes` slots, each offering `modes` (must be modes the vet offers). Two windows of the same weekday may not overlap while their validity periods overlap (422 with the rule index). Replace-all: send every rule; If-Match = `version` (0 before the first save). The edit runs under a lock on the vet so it serializes with bookings.';
const TIME_OFF_TEXT =
  'A period the vet takes no consults (ISO instants). Must end in the future, last at most 90 days and start within a year. Slots inside it show as unavailable.';

export const availabilityDocs = {
  get: {
    tag,
    summary: "A vet's availability",
    description:
      "Weekly rules, upcoming time off and the holidays that apply (global + the vet's warehouse).",
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [404],
    success: {
      status: 200,
      description: 'Availability',
      data: AvailabilityViewSchema,
      example: { success: true, data: VIEW },
    },
  },
  replace: {
    tag,
    summary: "Replace a vet's weekly rules",
    description: RULES_TEXT,
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    headers: IF_MATCH_HEADER,
    errors: [400, 404, 409, 422],
    requestExample: { rules: VIEW.rules },
    errorExamples: { 409: VERSION_CONFLICT },
    success: {
      status: 200,
      description: 'Saved',
      data: AvailabilityViewSchema,
      example: { success: true, data: VIEW },
    },
  },
  addTimeOff: {
    tag,
    summary: 'Add time off for a vet',
    description: TIME_OFF_TEXT,
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 422],
    requestExample: {
      startsAt: '2026-12-01T03:30:00.000Z',
      endsAt: '2026-12-10T12:30:00.000Z',
      reason: 'Annual leave',
    },
    success: {
      status: 201,
      description: 'Added',
      data: TimeOffSchema,
      example: { success: true, data: VIEW.timeOff[0] },
    },
  },
  deleteTimeOff: {
    tag,
    summary: 'Remove time off',
    description: 'Only time off that has not ended yet (409 `TIME_OFF_PAST`).',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409],
    success: {
      status: 200,
      description: 'Removed',
      data: Joi.object({ id: Joi.string(), deleted: Joi.boolean() }),
      example: { success: true, data: { id: VIEW.timeOff[0]?.id, deleted: true } },
    },
  },
  listHolidays: {
    tag,
    summary: 'Clinic holidays',
    description:
      'From `from` (default today, IST). Scoped callers see global holidays and those of their warehouses.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    success: {
      status: 200,
      description: 'Holidays',
      data: Joi.array().items(HolidaySchema),
      example: { success: true, data: VIEW.holidays },
    },
  },
  createHoliday: {
    tag,
    summary: 'Add a clinic holiday',
    description:
      '`nodeId` null = every vet (needs GLOBAL `vets.manage`); a warehouse id = the vets of that warehouse (`vets.manage` there). One holiday per date and scope (409 `HOLIDAY_EXISTS`).',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [409, 422],
    requestExample: { date: '2027-01-14', name: 'Sankranti', nodeId: null },
    success: {
      status: 201,
      description: 'Added',
      data: HolidaySchema,
      example: { success: true, data: VIEW.holidays[0] },
    },
  },
  deleteHoliday: {
    tag,
    summary: 'Remove a clinic holiday',
    description: 'Only today or later (409 `HOLIDAY_PAST`).',
    auth: AUTH_STAFF,
    permission: 'vets.manage',
    errors: [404, 409],
    success: {
      status: 200,
      description: 'Removed',
      data: Joi.object({ id: Joi.string(), deleted: Joi.boolean() }),
      example: { success: true, data: { id: VIEW.holidays[0]?.id, deleted: true } },
    },
  },
  myGet: {
    tag: dtag,
    summary: 'My availability',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404],
    success: {
      status: 200,
      description: 'Availability',
      data: AvailabilityViewSchema,
      example: { success: true, data: VIEW },
    },
  },
  myReplace: {
    tag: dtag,
    summary: 'Replace my weekly rules',
    description: RULES_TEXT,
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    headers: IF_MATCH_HEADER,
    errors: [400, 404, 409, 422],
    requestExample: { rules: VIEW.rules },
    errorExamples: { 409: VERSION_CONFLICT },
    success: {
      status: 200,
      description: 'Saved',
      data: AvailabilityViewSchema,
      example: { success: true, data: VIEW },
    },
  },
  myAddTimeOff: {
    tag: dtag,
    summary: 'Add my time off',
    description: TIME_OFF_TEXT,
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 422],
    requestExample: {
      startsAt: '2026-12-01T03:30:00.000Z',
      endsAt: '2026-12-10T12:30:00.000Z',
      reason: 'Annual leave',
    },
    success: {
      status: 201,
      description: 'Added',
      data: TimeOffSchema,
      example: { success: true, data: VIEW.timeOff[0] },
    },
  },
  myDeleteTimeOff: {
    tag: dtag,
    summary: 'Remove my time off',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [404, 409],
    success: {
      status: 200,
      description: 'Removed',
      data: Joi.object({ id: Joi.string(), deleted: Joi.boolean() }),
      example: { success: true, data: { id: VIEW.timeOff[0]?.id, deleted: true } },
    },
  },
} satisfies Record<string, RouteDocs>;
