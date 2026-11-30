import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_FARMER, farmerTag } from '../../docs/shared.js';
import { NUDGE_TYPES } from './nudges.types.js';

export const NUDGES_AREA = 'Reminders';
const tag = farmerTag(NUDGES_AREA);

/** Screen 19: reminder pop-up on app open. */
export const NudgeListSchema = Joi.object({
  count: Joi.number().integer().required(),
  items: Joi.array()
    .items(
      Joi.object({
        id: Joi.string().required().description('`rx-<uuid>` · `cycle-<uuid>` · `lab-<uuid>`'),
        type: Joi.string()
          .valid(...NUDGE_TYPES)
          .required(),
        title: Joi.string().required(),
        body: Joi.string().required(),
        action: Joi.object()
          .required()
          .description(
            'ADD_TO_CART {rxId} · PAY_CYCLE {planId, cycleNo, cutoffAt} · LAB_CONSENT {bookingId}',
          ),
        at: Joi.string().allow(null).required(),
      }),
    )
    .required(),
}).meta({ className: 'VetNudgeList' });

export const nudgesDocs = {
  list: {
    tag,
    summary: 'Reminder pop-up (screen 19)',
    description:
      'Unbought prescriptions (≥ 6 h, not auto-repeat), auto-repeat cycles open for payment and lab consent requests, minus the ones dismissed or snoozed. Follow-up reminders are Future.',
    auth: AUTH_FARMER,
    errors: [404],
    success: { status: 200, description: 'Reminders', data: NudgeListSchema },
  },
  dismiss: {
    tag,
    summary: 'Dismiss a reminder',
    description: 'Hidden for good (idempotent).',
    auth: AUTH_FARMER,
    success: { status: 200, description: 'Dismissed' },
  },
  snooze: {
    tag,
    summary: 'Snooze a reminder',
    description: 'Hidden until `until` (future, at most `nudgeSnoozeMaxDays`, default 7).',
    auth: AUTH_FARMER,
    errors: [422],
    success: { status: 200, description: 'Snoozed' },
  },
} satisfies Record<string, RouteDocs>;
