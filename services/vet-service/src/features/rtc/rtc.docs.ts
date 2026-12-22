import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_DOCTOR,
  AUTH_FARMER,
  AUTH_STAFF,
  adminTag,
  doctorTag,
  farmerTag,
} from '../../docs/shared.js';
import { RTC_MODES, RTC_SESSION_STATUSES } from './rtc.types.js';

export const RTC_AREA = 'Calls (in-app)';

const JoinSchema = Joi.object({
  sessionId: Joi.string().required(),
  consultationId: Joi.string().required(),
  mode: Joi.string()
    .valid(...RTC_MODES)
    .required(),
  status: Joi.string()
    .valid(...RTC_SESSION_STATUSES)
    .required(),
  role: Joi.string().valid('FARMER', 'VET').required().description('Your side of the call'),
  appId: Joi.string().required().description('Agora App ID (`mock` in dev)'),
  channel: Joi.string().required().description('32 hex characters'),
  uid: Joi.number().integer().required().description('Your Agora uid in this channel'),
  token: Joi.string().required().description('Agora token for this channel + uid only'),
  expiresAt: Joi.string()
    .isoDate()
    .required()
    .description('Call `renew` when Agora reports the token will expire'),
  ringExpiresAt: Joi.string().isoDate().required(),
  encryption: Joi.object({
    mode: Joi.string().valid('AES_256_GCM2').required(),
    key: Joi.string().required().description('64 hex characters'),
    salt: Joi.string().required().description('32 bytes, base64'),
  }).required(),
}).meta({ className: 'VetRtcJoin' });

const JOIN_EXAMPLE = {
  sessionId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9501',
  consultationId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d0101',
  mode: 'VIDEO',
  status: 'RINGING',
  role: 'VET',
  appId: '0f1e2d3c4b5a69788796a5b4c3d2e1f0',
  channel: '9b1d6c0e4f2a4d3b8e7f6a5b4c3d2e1f',
  uid: 184467,
  token: '007eJxTYJi…',
  expiresAt: '2026-12-22T07:00:00.000Z',
  ringExpiresAt: '2026-12-22T06:00:45.000Z',
  encryption: {
    mode: 'AES_256_GCM2',
    key: '5e1c…(64 hex)',
    salt: 'q0b3…(base64)',
  },
};

const EndSchema = Joi.object({
  sessionId: Joi.string().required(),
  status: Joi.string()
    .valid(...RTC_SESSION_STATUSES)
    .required(),
});

const FLOW =
  "In-app VOICE / VIDEO call between this consult's farmer and its vet (D-81 P4, Agora; recording off; media encrypted with a per-call key that only the two participants get). **Flow:** the caller `ring`s → joins the channel with the returned token → the other side gets socket `call.ring` (+ a high-priority push when the app is closed) → they `join` (answer) or `decline` → either side `leave`s to hang up. A ring nobody answers becomes MISSED after `rtcRingSeconds` (45). Missed, declined and busy rings count against `maxCallAttempts` (3) **per caller, per mode** (VOICE and VIDEO separately). Allowed while the consult is ASSIGNED / IN_PROGRESS, or BOOKED from `rtcJoinEarlyMinutes` before its slot; else 409 `CONSULT_NOT_LIVE`. A CHAT consult → 409 `NOT_A_CALL_CONSULT`; VIDEO on a VOICE consult → 409 `VIDEO_NOT_BOOKED`. In-app calls off → 503 (use the masked phone call).";

const ERRORS = [404, 409, 422, 503] as const;

const call = (
  side: 'doctor' | 'farmer',
  summary: string,
  description: string,
  usedBy: string,
  success: RouteDocs['success'],
): RouteDocs => ({
  tag: side === 'doctor' ? doctorTag(RTC_AREA) : farmerTag(RTC_AREA),
  summary,
  description: side === 'doctor' ? `${description}\n\nUsed by: ${usedBy}.` : description,
  auth: side === 'doctor' ? AUTH_DOCTOR : AUTH_FARMER,
  ...(side === 'doctor' ? { permission: 'vets.consult' } : {}),
  errors: ERRORS,
  success,
});

const joined = (status: 200 | 201, description: string): RouteDocs['success'] => ({
  status,
  description,
  data: JoinSchema,
  example: { success: true, data: JOIN_EXAMPLE },
});

const ended: RouteDocs['success'] = {
  status: 200,
  description: 'The call status after this step (a repeat answers the same status)',
  data: EndSchema,
  example: {
    success: true,
    data: { sessionId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9501', status: 'ENDED' },
  },
};

const sides = (side: 'doctor' | 'farmer') => ({
  ring: call(
    side,
    'Start a call (ring the other side)',
    `${FLOW}\n\nRing: answers the join data (status RINGING). If the other side is already ringing you for this consult, this answers their call instead (status CONNECTED); if a call is live, you rejoin it. The other side in another call → 409 \`PEER_BUSY\` (counts as an attempt; \`details.attemptsLeft\`). All attempts of this mode used → 409 \`CALL_ATTEMPTS_USED\`. You in another call → 409 \`ALREADY_IN_CALL\`.`,
    'CallHost → dial() (VOICE / VIDEO)',
    joined(201, 'Ringing (or joined the live call)'),
  ),
  join: call(
    side,
    'Answer or rejoin a call',
    `${FLOW}\n\nJoin: the callee answers a RINGING call (→ CONNECTED; your other devices get \`call.answered_elsewhere\`), or a participant comes back after an app restart. An ended call → 409 \`CALL_ENDED\`.`,
    'CallHost → answer(); IncomingCall',
    joined(200, 'Join data'),
  ),
  renew: call(
    side,
    'Renew the call token',
    'A fresh token for the same channel and uid (call it when Agora says the token will expire). An ended call → 409 `CALL_ENDED`.',
    'agoraCallService (token-privilege-will-expire)',
    joined(200, 'Join data with a new token'),
  ),
  leave: call(
    side,
    'Hang up',
    'Ends the call for both sides. Before an answer: the caller cancels (CANCELLED, not an attempt) and the callee declines (DECLINED). A connected call → ENDED with `connectedSec`; the chat gets a "Call ended" card. A repeat answers the final status.',
    'CallHost → hangUp()',
    ended,
  ),
  decline: call(
    side,
    'Decline an incoming call',
    'Only the callee, only while RINGING (→ DECLINED; counts against the caller\'s attempts; a "Missed call" card). A call that already ended answers its status.',
    'IncomingCall → decline',
    ended,
  ),
  report: call(
    side,
    'Report call quality',
    'From the app after a call: media setup time (join → first audio / video), failed joins before it worked, and whether it moved to a masked phone call. Only your own row of the call; metrics + admin Live consults.',
    'agoraCallService (after a call)',
    {
      status: 200,
      description: 'Saved',
      data: Joi.object({ sessionId: Joi.string().required(), saved: Joi.boolean().required() }),
      example: {
        success: true,
        data: { sessionId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9501', saved: true },
      },
    },
  ),
});

const AdminSessionSchema = Joi.object({
  sessionId: Joi.string().required(),
  consultationId: Joi.string().required(),
  mode: Joi.string()
    .valid(...RTC_MODES)
    .required(),
  status: Joi.string()
    .valid(...RTC_SESSION_STATUSES)
    .required(),
  callerRole: Joi.string().valid('FARMER', 'VET').required(),
  createdAt: Joi.string().isoDate().required(),
  answeredAt: Joi.string().isoDate().allow(null).required(),
  endedAt: Joi.string().isoDate().allow(null).required(),
  endReason: Joi.string().allow(null).required(),
  seconds: Joi.number()
    .integer()
    .required()
    .description('Live: seconds so far; ended: connected seconds'),
  joinFailures: Joi.number().integer().required(),
  pstnFallback: Joi.boolean().required(),
  setupMs: Joi.number().integer().allow(null).required(),
}).meta({ className: 'VetRtcSession' });

export const rtcDocs = {
  doctor: sides('doctor'),
  farmer: sides('farmer'),
  webhook: {
    tag: farmerTag(RTC_AREA),
    summary: 'Agora channel-event webhook',
    description:
      'Called by Agora (Notifications / NCS; public route). `Agora-Signature-V2` = hex HMAC-SHA256 of the raw body with `AGORA_NCS_SECRET` (unset → 404); a bad signature answers 401. Idempotent per `noticeId`. Uses events 102 (channel closed), 103 / 105 (joined) and 104 / 106 (left): a participant leaving a connected call ends it; a leave older than their last join is ignored.',
    public: true,
    errors: [401, 404],
    headers: {
      'agora-signature-v2': { description: 'Hex HMAC-SHA256 of the raw body', required: true },
    },
    requestExample: {
      noticeId: '2000001428:4330:107',
      productId: 1,
      eventType: 104,
      notifyMs: 1766383242000,
      payload: {
        channelName: '9b1d6c0e4f2a4d3b8e7f6a5b4c3d2e1f',
        uid: 184467,
        ts: 1766383242,
        reason: 1,
      },
    },
    success: {
      status: 200,
      description: 'Accepted',
      data: Joi.object({
        outcome: Joi.string().valid('applied', 'duplicate', 'ignored').required(),
      }),
      example: { success: true, data: { outcome: 'applied' } },
    },
  } satisfies RouteDocs,
  adminList: {
    tag: adminTag(RTC_AREA),
    summary: 'Live consults: in-app calls',
    description:
      'Calls now ringing or connected (`live=true`, default) or all calls, newest first, with seconds so far, failed joins, moved-to-phone and setup time from the apps.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [422],
    success: {
      status: 200,
      description: 'Calls',
      data: Joi.array().items(AdminSessionSchema),
      paginated: true,
      example: {
        success: true,
        data: [
          {
            sessionId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9501',
            consultationId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d0101',
            mode: 'VIDEO',
            status: 'CONNECTED',
            callerRole: 'VET',
            createdAt: '2026-12-22T06:00:00.000Z',
            answeredAt: '2026-12-22T06:00:07.000Z',
            endedAt: null,
            endReason: null,
            seconds: 312,
            joinFailures: 0,
            pstnFallback: false,
            setupMs: 2100,
          },
        ],
        meta: { nextCursor: null, limit: 20 },
      },
    },
  } satisfies RouteDocs,
  adminStats: {
    tag: adminTag(RTC_AREA),
    summary: 'In-app call stats',
    description:
      'Calls made in the period (`from`–`to`, days, at most 92; default the last 7 days): by mode and status, answer rate, average and total connected time, failed joins, moves to a phone call and average setup time.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    errors: [422],
    success: {
      status: 200,
      description: 'Stats',
      data: Joi.object({
        from: Joi.string().isoDate().required(),
        to: Joi.string().isoDate().required(),
        calls: Joi.number().integer().required(),
        byMode: Joi.object({
          VOICE: Joi.number().integer(),
          VIDEO: Joi.number().integer(),
        }).required(),
        byStatus: Joi.object().pattern(Joi.string(), Joi.number().integer()).required(),
        answerRatePct: Joi.number().allow(null).required(),
        avgConnectedSec: Joi.number().integer().allow(null).required(),
        totalConnectedSec: Joi.number().integer().required(),
        joinFailures: Joi.number().integer().required(),
        pstnFallbacks: Joi.number().integer().required(),
        avgSetupMs: Joi.number().integer().allow(null).required(),
      }),
      example: {
        success: true,
        data: {
          from: '2026-12-15T00:00:00.000Z',
          to: '2026-12-22T00:00:00.000Z',
          calls: 120,
          byMode: { VOICE: 70, VIDEO: 50 },
          byStatus: {
            CONNECTED: 2,
            RINGING: 0,
            ENDED: 96,
            MISSED: 12,
            DECLINED: 4,
            BUSY: 2,
            CANCELLED: 4,
            FAILED: 0,
          },
          answerRatePct: 80,
          avgConnectedSec: 540,
          totalConnectedSec: 51840,
          joinFailures: 6,
          pstnFallbacks: 3,
          avgSetupMs: 2400,
        },
      },
    },
  } satisfies RouteDocs,
};
