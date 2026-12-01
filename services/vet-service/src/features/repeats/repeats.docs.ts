import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_FARMER, farmerTag, AUTH_STAFF, adminTag } from '../../docs/shared.js';
import { REPEAT_CYCLE_STATUSES, REPEAT_PLAN_STATUSES } from './repeats.types.js';

export const REPEATS_AREA = 'Auto-repeat';
const tag = farmerTag(REPEATS_AREA);

/** C-20a Auto-repeat. */
export const RepeatPlanSchema = Joi.object({
  planId: Joi.string().required(),
  rxId: Joi.string().required(),
  rxNo: Joi.string().allow(null).required(),
  status: Joi.string()
    .valid(...REPEAT_PLAN_STATUSES)
    .required(),
  progress: Joi.object({ done: Joi.number().integer(), total: Joi.number().integer() }).required(),
  ends: Joi.object({ afterCycles: Joi.number().integer(), onDate: Joi.string() }).required(),
  setBy: Joi.object({ vetId: Joi.string(), name: Joi.string().allow(null) }).required(),
  item: Joi.object({
    shedTag: Joi.string().allow(''),
    product: Joi.string(),
    cadenceText: Joi.string().description('"Every 21 days"'),
    qtyText: Joi.string().description('"2.000 kg per cycle"'),
    birds: Joi.number().integer(),
  })
    .allow(null)
    .required(),
  cycles: Joi.array()
    .items(
      Joi.object({
        cycleNo: Joi.number().integer().required(),
        dueOn: Joi.string().required(),
        status: Joi.string()
          .valid(...REPEAT_CYCLE_STATUSES)
          .required(),
        orderId: Joi.string().allow(null).required(),
        orderNo: Joi.string().allow(null).required(),
        amount: Joi.string().allow(null).required(),
        deliveryNote: Joi.valid(null)
          .required()
          .description('Future (order-service delivery facts)'),
        orderCreatedOn: Joi.string().allow(null).required(),
        promptChannel: Joi.string().valid('PUSH').allow(null).required(),
        opensOn: Joi.string().required(),
        cutoffAt: Joi.string().required(),
        addressId: Joi.string().allow(null).required(),
      }),
    )
    .required(),
  finalCycleNote: Joi.string().required(),
  howItWorks: Joi.array().items(Joi.string()).required(),
}).meta({ className: 'VetRepeatPlan' });

export const repeatsDocs = {
  get: {
    tag,
    summary: 'Auto-repeat plan (C-20a)',
    description:
      'Progress, end date, the vet who set it, the medicine, every cycle (due date, status, order, amount, cut-off) and "How it works".',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Plan', data: RepeatPlanSchema },
  },
  skip: {
    tag,
    summary: 'Skip a cycle',
    description:
      'A SCHEDULED cycle only; no penalty. When every cycle is closed the plan asks for a clinical review.',
    auth: AUTH_FARMER,
    errors: [404, 409],
    success: { status: 200, description: 'Plan', data: RepeatPlanSchema },
  },
  address: {
    tag,
    summary: 'Change the delivery address of a cycle',
    description: 'A SCHEDULED cycle only (an ordered cycle keeps the address of its order).',
    auth: AUTH_FARMER,
    errors: [404, 409],
    success: { status: 200, description: 'Plan', data: RepeatPlanSchema },
  },
  pay: {
    tag,
    summary: 'Pay a cycle',
    description:
      'Places the cycle order (per-cycle quantity rounded to packs of the prescribed product; idempotent per cycle, so a retry returns the same order) and returns its payment intent. Open from `repeatOpenDaysBefore` days before the due date until the cut-off (409 `CYCLE_NOT_OPEN` / `CYCLE_CLOSED`). The reservation lives until the cut-off. 422 when no address is known.',
    auth: AUTH_FARMER,
    errors: [404, 409, 422, 503],
    success: { status: 200, description: 'Order + payment intent' },
  },
  clinicalReview: {
    tag,
    summary: 'Book Clinical Review Consult (prefill)',
    description:
      'The prefill of the booking screen: same vet, `context {rxId, repeatPlanId}`. Only a vet renews a plan.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Prefill' },
  },
  cancelRemaining: {
    tag,
    summary: 'Cancel remaining deliveries',
    description:
      'The plan stops at once (CANCELLING: no new cycle order); unpaid cycle orders are cancelled in order-service, then CANCELLED. Never blocked by a reservation. Paid cycles keep their orders (normal order cancel / return). `status` stays CANCELLING if order-service is unavailable (a job finishes it).',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Plan', data: RepeatPlanSchema },
  },
  adminList: {
    tag: adminTag(REPEATS_AREA),
    summary: 'Auto-repeat plans',
    description:
      "Newest first. Filters: `status`, `farmId`, `vetId`. `cyclesDone` = paid or delivered cycles; `nextDueOn` = the next open cycle. A WAREHOUSE grant lists the plans of that warehouse's vets.",
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [422],
    success: {
      status: 200,
      description: 'Page',
      paginated: true,
      data: Joi.object({
        id: Joi.string().guid(),
        rxId: Joi.string().guid(),
        rxNo: Joi.string().allow(null),
        farmId: Joi.string().guid(),
        farmerUserId: Joi.string().guid(),
        vetId: Joi.string().guid(),
        everyDays: Joi.number().integer(),
        totalCycles: Joi.number().integer(),
        cyclesDone: Joi.number().integer(),
        nextDueOn: Joi.string().allow(null),
        startsOn: Joi.string(),
        endsOn: Joi.string(),
        status: Joi.string().valid(...REPEAT_PLAN_STATUSES),
        statusReason: Joi.string().allow(null),
        version: Joi.number().integer(),
        createdAt: Joi.date().iso(),
      }),
    },
  },
} satisfies Record<string, RouteDocs>;
