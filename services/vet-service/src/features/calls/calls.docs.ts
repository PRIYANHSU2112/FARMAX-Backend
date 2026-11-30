import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_DOCTOR, AUTH_FARMER, doctorTag, farmerTag } from '../../docs/shared.js';
import { CALL_STATUSES } from './calls.types.js';

export const CALLS_AREA = 'Calls';

export const CallSchema = Joi.object({
  callSessionId: Joi.string().required(),
  status: Joi.string()
    .valid(...CALL_STATUSES)
    .required(),
  attempt: Joi.number().integer().required().description('1-based; at most maxCallAttempts'),
  connectedSec: Joi.number().integer().required().description('"Call ended · 08:42" = 522'),
  answeredAt: Joi.string().isoDate().allow(null).required(),
  endedAt: Joi.string().isoDate().allow(null).required(),
}).meta({ className: 'VetCall' });

const StartedCallSchema = CallSchema.keys({
  virtualNumber: Joi.string()
    .required()
    .description('The masked number that rings both sides (never the other phone)'),
}).meta({ className: 'VetCallStarted' });

const CALL_EXAMPLE = {
  callSessionId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9401',
  status: 'INITIATING',
  attempt: 1,
  connectedSec: 0,
  answeredAt: null,
  endedAt: null,
  virtualNumber: '+918069000000',
};

const ERRORS = [404, 409, 422, 503] as const;
const DESCRIPTION =
  "Masked voice bridge during an IN_PROGRESS **VOICE** consult: the vendor rings the vet, then the farmer, both through one virtual number (neither side sees the other's number; recording off). One live call at a time (409 `CALL_IN_PROGRESS`), at most `maxCallAttempts` per consult (409 `CALL_ATTEMPTS_USED`). Not live → 409 `CONSULT_NOT_LIVE`; a CHAT consult → 409 `NOT_A_VOICE_CONSULT`; no telephony vendor (prod today) → 422 `MODE_UNAVAILABLE`. The outcome arrives on `GET /consultations/{id}` → `call` (and the chat card in phase 4).";

export const callsDocs = {
  callMe: {
    tag: farmerTag(CALLS_AREA),
    summary: 'Call me (masked voice call)',
    description: DESCRIPTION,
    auth: AUTH_FARMER,
    rateLimit: '10 per user per minute',
    errors: ERRORS,
    success: {
      status: 201,
      description: 'Call placed',
      data: StartedCallSchema,
      example: { success: true, data: CALL_EXAMPLE },
    },
  },
  vetCall: {
    tag: doctorTag(CALLS_AREA),
    summary: 'Call the farmer (masked voice call)',
    description: DESCRIPTION,
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: ERRORS,
    success: {
      status: 201,
      description: 'Call placed',
      data: StartedCallSchema,
      example: { success: true, data: CALL_EXAMPLE },
    },
  },
  webhook: {
    tag: farmerTag(CALLS_AREA),
    summary: 'Telephony vendor webhook',
    description:
      'Called by the telephony vendor (public route). `x-telephony-signature` = hex HMAC-SHA256 of the canonical JSON body (keys sorted) with `TELEPHONY_WEBHOOK_SECRET`; a bad signature answers 401. Idempotent per (callId, event): a repeat answers `duplicate`; an event that would move the call backwards (a late RINGING after COMPLETED) answers `ignored`.',
    public: true,
    errors: [401, 404, 422],
    headers: {
      'x-telephony-signature': {
        description: 'Hex HMAC-SHA256 of the canonical JSON body',
        required: true,
      },
    },
    requestExample: {
      callId: 'mock_0193a5f27c1e7b2a9f001a2b3c4d9401',
      event: 'COMPLETED',
      occurredAt: '2026-11-28T06:12:42.000Z',
      durationSec: 522,
    },
    success: {
      status: 200,
      description: 'Accepted',
      data: Joi.object({
        outcome: Joi.string().valid('applied', 'duplicate', 'ignored').required(),
        status: Joi.string().valid(...CALL_STATUSES),
      }),
      example: { success: true, data: { outcome: 'applied', status: 'COMPLETED' } },
    },
  },
} satisfies Record<string, RouteDocs>;
