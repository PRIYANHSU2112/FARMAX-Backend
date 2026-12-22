import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_DOCTOR, IF_MATCH_HEADER, VERSION_CONFLICT, doctorTag } from '../../docs/shared.js';

/**
 * D-81 FarmX Vet app screen reads. Each answers one screen in the app's own shapes
 * (`farmX-Vet/src/domain/types.ts`), so the app maps nothing. "Used by" names the screen and the
 * `VetRepository` method.
 */
export const VETAPP_AREA = 'Screens';
const tag = doctorTag(VETAPP_AREA);
const ANY = Joi.object().unknown(true);
const LIST = Joi.array().items(ANY);

const read = (summary: string, usedBy: string, data: Joi.Schema, extra = ''): RouteDocs => ({
  tag,
  summary,
  description: `Used by: ${usedBy}.${extra === '' ? '' : ` ${extra}`}`,
  auth: AUTH_DOCTOR,
  permission: 'vets.consult',
  errors: [401, 403, 404],
  success: { status: 200, description: summary, data },
});

export const vetappDocs = {
  home: read(
    'Home dashboard',
    'Home → dashboard()',
    ANY,
    'live / next consult, queue, today (done, left, waiting, rating), to-do (notes due, Rx drafts, outside Rx, unread chats, unseen lab results), this week (Analysis) and critical patients (rising mortality). `vet` comes from GET /me and the bell count from notification-service (app=VET). The to-do, week and critical parts are cached 15 s.',
  ),
  badges: read(
    'Tab bar badges',
    'Tab bar → badges()',
    Joi.object({ live: ANY.allow(null), unread: Joi.number() }),
  ),
  config: read(
    'App configuration',
    'every screen (LIMITS), Help (desk contact), app start (minimum version)',
    ANY,
    'Limits from vet settings, bookable modes, the help desk (setting `vetDeskContact`), the minimum app version (`vetAppMinVersion`). `rtcProvider` is `none` until in-app calls (D-81 P4).',
  ),
  analytics: read(
    'Analytics',
    'Analytics, Earnings, Home → analytics(period)',
    ANY,
    "The app's `Analysis` for 7, 30 or 90 IST days with the period before (cached 60 s).",
  ),
  queue: read(
    'Instant queue',
    'Queue, Home → queue()',
    LIST,
    'Waiting requests in my modes (anonymous), minus the ones I hid.',
  ),
  hide: {
    tag,
    summary: 'Hide a queue request',
    description:
      'Used by: Queue → hideRequest(). "Not for me": hidden from my queue for an hour (a request waits at most 30 min).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    errors: [401, 403],
    success: { status: 200, description: 'Hidden', data: Joi.object({ hidden: Joi.boolean() }) },
  },
  consults: read(
    'My consults',
    'Schedule, History, Earnings, Reviews → consults()',
    LIST,
    'ConsultRow[] (consult, farm, flock) with slots from 120 days back to 60 days ahead (≤ 500).',
  ),
  consult: read(
    'One consult',
    'Appointment, Summary → consult(id)',
    ANY,
    'Own consults only (else 404).',
  ),
  workspace: read(
    'Consultation room',
    'Room, CallHost → workspace(id)',
    ANY,
    'The consult with its farm and flock (14-day trend), past consults of the farm, prescriptions, labs and `attemptsLeft` (masked calls not answered count against `maxCallAttempts`).',
  ),
  patients: read(
    'Patients',
    'Patients → patients()',
    LIST,
    'Farms within the patient window with active flocks, `rising` and `mortality` (highest 3-day daily %).',
  ),
  patient: read(
    'Patient record',
    'Patient, RxBuilder, LabRequest → patient(farmId)',
    ANY,
    '404 outside the patient window.',
  ),
  chats: read(
    'Chats',
    'Chats → conversations()',
    LIST,
    'Live consults first, then the newest message.',
  ),
  chat: read(
    'Chat with a farm',
    'Chat, Room → chat(farmId)',
    ANY,
    'The latest 100 messages; older pages and realtime come from the chat API and Socket.IO.',
  ),
  prescriptions: read(
    'My prescriptions',
    'Prescriptions → prescriptions()',
    LIST,
    'The newest 200.',
  ),
  prescription: read('One prescription', 'RxDetail → prescription(id)', ANY),
  labs: read(
    'My lab requests',
    'Labs → labs()',
    LIST,
    "One row per test; a booking's 2nd+ tests have ids `{bookingId}#{n}`. Results show once released.",
  ),
  outside: read(
    'Outside prescriptions',
    'OutsideList, OutsideReview → outside()',
    LIST,
    '`issuedBy` and `medicines` are blank until document extraction (Future).',
  ),
  medicines: read(
    'Medicines',
    'Room, RxBuilder, RxDetail → medicines()',
    LIST,
    'Published products with actives from product-service (cached 10 min). Defaults are starting values the vet edits. `inStock` is always true (Future: stock lookup).',
  ),
  quickReplies: read(
    'My quick replies',
    'QuickSheet, QuickReplies → quickReplies()',
    Joi.object({ items: LIST, version: Joi.number() }),
    'Version 0 = the admin default list (not saved yet).',
  ),
  saveQuickReplies: {
    tag,
    summary: 'Save my quick replies',
    description:
      'Used by: QuickReplies → saveQuickReplies(). At most 50, English + Hindi (≤ 200 characters each), unique ids. If-Match = the version read (0 for the default list).',
    auth: AUTH_DOCTOR,
    permission: 'vets.consult',
    headers: IF_MATCH_HEADER,
    errors: [400, 401, 403, 409, 422],
    requestExample: {
      items: [{ id: 'photos', en: 'Please send clear photos.', hi: 'कृपया साफ़ तस्वीरें भेजें।' }],
    },
    errorExamples: { 409: VERSION_CONFLICT },
    success: {
      status: 200,
      description: 'Saved',
      data: Joi.object({ items: LIST, version: Joi.number() }),
    },
  },
} satisfies Record<string, RouteDocs>;
