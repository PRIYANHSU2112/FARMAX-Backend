import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { at, day, docOf, id, paise, period } from '../../docs/shared.js';
import { admin, adminWrite, callerOf } from '../../middleware/guards.js';
import { DAY, EXPECTED_VERSION, PAGE, PERIOD, REASON, idParams } from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { historyDoc } from '../audit/index.js';
import type { ReopenQuery } from './books.repository.js';
import type { Decide, SettingsPatch } from './books.service.js';

const NOTE = Joi.string().trim().max(500).allow(null, '');
const V = {
  patchSettings: {
    body: Joi.object({
      expectedVersion: EXPECTED_VERSION,
      booksStartDate: DAY.custom((value: string) => {
        if (!value.endsWith('-01')) throw new Error('must be the first day of a month');
        return value;
      })
        .allow(null)
        .required(),
      reason: REASON.required(),
    }),
  },
  rebuild: { body: Joi.object({ reason: REASON.required() }) },
  withdraw: {
    ...idParams,
    body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: REASON.max(400).required() }),
  },
  lock: {
    params: Joi.object({ period: PERIOD.required() }),
    body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: NOTE }),
  },
  reopenList: {
    querystring: Joi.object({
      ...PAGE,
      status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED'),
      period: PERIOD,
    }),
  },
  reopenCreate: { body: Joi.object({ period: PERIOD.required(), reason: REASON.required() }) },
  decide: { ...idParams, body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: NOTE }) },
  decideWithNote: {
    ...idParams,
    body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: REASON.required() }),
  },
};

const mode = Joi.string()
  .valid('TEST', 'LIVE')
  .description('TEST = test books, can be cleared and rebuilt; LIVE = the legal books, one-way');
const settings = {
  ledgerMode: mode,
  booksStartDate: day.allow(null),
  rebuiltAt: at.allow(null),
  rebuiltBy: id.allow(null),
  version: Joi.number().integer(),
  updatedAt: at,
};
const month = Joi.object({
  id: period,
  period,
  status: Joi.string().valid('OPEN', 'LOCKED'),
  lockedBy: id.allow(null),
  lockedAt: at.allow(null),
  debitPaise: paise,
  journals: Joi.number().integer(),
  pendingVouchers: Joi.number()
    .integer()
    .description('entries of this month waiting for approval: they block the lock'),
  canReopen: Joi.boolean().description('the newest locked month'),
  version: Joi.number().integer(),
}).meta({ className: 'AccountingMonth' });
const reopen = {
  id,
  period,
  reason: Joi.string(),
  status: Joi.string().valid('PENDING', 'APPROVED', 'REJECTED'),
  requestedBy: id,
  decidedBy: id.allow(null),
  decidedAt: at.allow(null),
  decisionNote: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: at,
};
const reopenDetail = Joi.object({ ...reopen, history: historyDoc }).meta({
  className: 'AccountingReopenRequestDetail',
});

const D = {
  summary: docOf(
    'State of the books',
    'Test or live, whether total debits equal total credits, the last locked month and what waits for a decision.',
    'accounting.view',
    Joi.object({
      ledgerMode: mode,
      booksStartDate: day.allow(null),
      rebuiltAt: at.allow(null),
      debitPaise: paise,
      creditPaise: paise,
      balanced: Joi.boolean(),
      lockedThrough: period.allow(null),
      pendingVouchers: Joi.number().integer(),
      pendingReopens: Joi.number().integer(),
    }).meta({ className: 'AccountingSummary' }),
  ),
  settings: docOf(
    'Accounting settings',
    'Mode of the books and their start date.',
    'accounting.view',
    Joi.object(settings).meta({ className: 'AccountingSettings' }),
  ),
  patchSettings: docOf(
    'Set the books start date',
    'The first day of a month; test books only (409 `LIVE_BOOKS`). Refused while opening balances use it (409 `OPENING_EXISTS`).',
    'accounting.close',
    Joi.object(settings),
    {
      write: true,
      requestExample: {
        expectedVersion: 0,
        booksStartDate: '2027-04-01',
        reason: 'Start of the new financial year',
      },
    },
  ),
  rebuild: docOf(
    'Rebuild the test books',
    'Clears every entry and posts all of them again from their sources; every month opens. Impossible in LIVE (409 `LIVE_BOOKS`, and the database refuses it too).',
    'accounting.close',
    Joi.object({
      ...settings,
      journals: Joi.number().integer().description('entries posted again'),
    }),
    { write: true, requestExample: { reason: 'Rules changed' } },
  ),
  withdraw: docOf(
    'Withdraw approved opening balances (test books)',
    'By someone other than the maker (403 `SAME_PERSON`). The test books are rebuilt without them, and new ones can be entered. Answers with the voucher.',
    'accounting.approve',
    Joi.object().unknown().meta({ className: 'AccountingWithdrawnVoucher' }),
    { write: true },
  ),
  periods: docOf(
    'Months of the books',
    'Every month with entries, newest first.',
    'accounting.view',
    Joi.array().items(month),
  ),
  lock: docOf(
    'Lock a month',
    'The month must be over (409 `MONTH_NOT_OVER`), earlier months locked (409 `EARLIER_MONTH_OPEN`), nothing waiting for approval (409 `PENDING_VOUCHERS`) and the balances proved from the entries (409 `BOOKS_DO_NOT_AGREE`). Nothing can be posted on or before a locked month.',
    'accounting.close',
    month,
    { write: true },
  ),
  reopens: docOf(
    'List reopen requests',
    'Newest first.',
    'accounting.view',
    Joi.object(reopen).meta({ className: 'AccountingReopenRequest' }),
    { paginated: true },
  ),
  reopen: docOf('One reopen request', 'With its history.', 'accounting.view', reopenDetail),
  requestReopen: docOf(
    'Ask to reopen a locked month',
    'Only the newest locked month (409 `MONTH_NOT_LOCKED`, `LATER_MONTH_LOCKED`); one request at a time (409 `ALREADY_EXISTS`).',
    'accounting.close',
    reopenDetail,
    {
      status: 201,
      write: true,
      requestExample: { period: '2026-11', reason: 'A supplier bill of November was missing' },
    },
  ),
  approveReopen: docOf(
    'Reopen the month',
    'Needs the `managing_director` role itself: Super Admin alone gets 403 `MD_ONLY`. Never the person who asked (403 `SAME_PERSON`).',
    'accounting.reopen',
    reopenDetail,
    { write: true },
  ),
  rejectReopen: docOf(
    'Refuse to reopen the month',
    'Managing Director only, with a reason.',
    'accounting.reopen',
    reopenDetail,
    { write: true },
  ),
};

interface Id {
  Params: { id: string };
}

export const booksRoutes: FastifyPluginAsync = async (app) => {
  const view = admin('accounting.view');
  const close = adminWrite('accounting.close');
  const reopenGuard = adminWrite('accounting.reopen');

  app.get('/summary', { schema: routeDocs(D.summary), preHandler: view }, async (req) =>
    ok(await req.diScope.cradle.booksService.summary()),
  );
  app.get('/settings', { schema: routeDocs(D.settings), preHandler: view }, async (req) =>
    ok(await req.diScope.cradle.booksService.settings()),
  );
  app.patch<{ Body: SettingsPatch }>(
    '/settings',
    { schema: { ...V.patchSettings, ...routeDocs(D.patchSettings) }, preHandler: close },
    (req, reply) =>
      sendIdempotent(req, reply, 'settings.patch', 200, () =>
        req.diScope.cradle.booksService.patchSettings(callerOf(req), req.body),
      ),
  );
  app.post<{ Body: { reason: string } }>(
    '/rebuild',
    { schema: { ...V.rebuild, ...routeDocs(D.rebuild) }, preHandler: close },
    (req, reply) =>
      sendIdempotent(req, reply, 'books.rebuild', 200, () =>
        req.diScope.cradle.booksService.rebuild(callerOf(req), req.body.reason),
      ),
  );
  app.post<Id & { Body: { expectedVersion: number; note: string } }>(
    '/vouchers/:id/withdraw',
    {
      schema: { ...V.withdraw, ...routeDocs(D.withdraw) },
      preHandler: adminWrite('accounting.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'voucher.withdraw', 200, () =>
        req.diScope.cradle.booksService.withdrawOpening(callerOf(req), req.params.id, req.body),
      ),
  );

  app.get('/periods', { schema: routeDocs(D.periods), preHandler: view }, async (req) =>
    ok(await req.diScope.cradle.booksService.periods()),
  );
  app.post<{ Params: { period: string }; Body: Decide }>(
    '/periods/:period/lock',
    { schema: { ...V.lock, ...routeDocs(D.lock) }, preHandler: close },
    (req, reply) =>
      sendIdempotent(req, reply, 'period.lock', 200, () =>
        req.diScope.cradle.booksService.lock(callerOf(req), req.params.period, req.body),
      ),
  );

  app.get<{ Querystring: ReopenQuery }>(
    '/reopen-requests',
    { schema: { ...V.reopenList, ...routeDocs(D.reopens) }, preHandler: view },
    async (req) => paginated(await req.diScope.cradle.booksService.reopenRequests(req.query)),
  );
  app.get<Id>(
    '/reopen-requests/:id',
    { schema: { ...idParams, ...routeDocs(D.reopen) }, preHandler: view },
    async (req) => ok(await req.diScope.cradle.booksService.reopenRequest(req.params.id)),
  );
  app.post<{ Body: { period: string; reason: string } }>(
    '/reopen-requests',
    { schema: { ...V.reopenCreate, ...routeDocs(D.requestReopen) }, preHandler: close },
    (req, reply) =>
      sendIdempotent(req, reply, 'reopen.request', 201, () =>
        req.diScope.cradle.booksService.requestReopen(callerOf(req), req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/reopen-requests/:id/approve',
    { schema: { ...V.decide, ...routeDocs(D.approveReopen) }, preHandler: reopenGuard },
    (req, reply) =>
      sendIdempotent(req, reply, 'reopen.approve', 200, () =>
        req.diScope.cradle.booksService.approveReopen(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/reopen-requests/:id/reject',
    { schema: { ...V.decideWithNote, ...routeDocs(D.rejectReopen) }, preHandler: reopenGuard },
    (req, reply) =>
      sendIdempotent(req, reply, 'reopen.reject', 200, () =>
        req.diScope.cradle.booksService.rejectReopen(callerOf(req), req.params.id, req.body),
      ),
  );
};
