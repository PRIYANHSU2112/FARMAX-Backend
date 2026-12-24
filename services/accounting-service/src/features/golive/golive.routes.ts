import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { day, docOf, id, paise } from '../../docs/shared.js';
import { admin, adminWrite, callerOf } from '../../middleware/guards.js';
import { EXPECTED_VERSION, REASON } from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import type { GoLiveInput } from './golive.service.js';

const V = {
  goLive: {
    body: Joi.object({
      expectedVersion: EXPECTED_VERSION,
      caConfirmed: Joi.boolean()
        .valid(true)
        .required()
        .messages({ 'any.only': 'The Chartered Accountant must confirm the books first' }),
      note: REASON.required().description('who at the CA confirmed, and when'),
    }),
  },
};

const check = Joi.object({
  id: Joi.string(),
  name: Joi.string(),
  ok: Joi.boolean(),
  detail: Joi.string().description('what is missing, or what was found'),
});
const goLive = Joi.object({
  ledgerMode: Joi.string().valid('TEST', 'LIVE'),
  booksStartDate: day.allow(null),
  version: Joi.number().integer(),
  ready: Joi.boolean().description('every check is right'),
  checks: Joi.array().items(check).description('empty once the books are live'),
}).meta({ className: 'AccountingGoLive' });
const figures = { booksPaise: paise, ownerPaise: paise, differencePaise: paise };

const D = {
  opening: docOf(
    'What the test books would hand over as opening balances',
    'Every balance at the end of the month before the books start date, per account; GST stays apart per GSTIN and the rest per party. Income and expense are carried only when the books start in the middle of a financial year. What does not add up goes to Retained earnings. Take them over with `POST /vouchers` (`kind=OPENING`, `fromBooks=true`). Empty once opening balances are approved.',
    'accounting.view',
    Joi.object({
      startsOn: day.allow(null),
      started: Joi.boolean().description('the start date has come: they can be taken over'),
      voucher: Joi.object({ id, voucherNo: Joi.string(), status: Joi.string() })
        .allow(null)
        .description('the opening balances that wait or are approved'),
      entries: Joi.number().integer().description('entries of the test books before that day'),
      totalPaise: paise,
      accounts: Joi.array().items(
        Joi.object({
          id,
          code: Joi.string(),
          name: Joi.string(),
          debitPaise: paise,
          creditPaise: paise,
          lines: Joi.number().integer().description('parties or GSTINs behind it'),
        }),
      ),
    }).meta({ className: 'AccountingOpening' }),
  ),
  tieOuts: docOf(
    'Tie-outs: the books next to the services',
    'What we owe or are owed, once from the ledger and once from the service that owns it, party by party. Asked live. A difference is a missing or wrong entry; one that is younger than an hour may still be on its way.',
    'accounting.view',
    Joi.array().items(
      Joi.object({
        id: Joi.string(),
        name: Joi.string(),
        owner: Joi.string().description('who keeps the other figure'),
        booksPaise: paise,
        ownerPaise: paise.allow(null),
        differencePaise: paise.allow(null),
        ok: Joi.boolean(),
        error: Joi.string().allow(null).description('the other service did not answer'),
        items: Joi.array()
          .items(Joi.object({ name: Joi.string(), ...figures }))
          .description('the 20 parties that differ most'),
      }).meta({ className: 'AccountingTieOut' }),
    ),
  ),
  status: docOf(
    'Checklist before the books go live',
    'Start date, opening balances, services read, nothing left to post, rebuilt after the last rule change, debits equal credits, every tie-out right, and the people who must exist.',
    'accounting.view',
    goLive,
  ),
  goLive: docOf(
    'Make the books live (one-way)',
    'Only when every check is right (409 `NOT_READY`) and the CA confirmed. Never by the maker of the opening balances (403 `SAME_PERSON`). From then on the books can never be cleared or rebuilt, and their start date is fixed; the database refuses it too.',
    'accounting.close',
    goLive,
    {
      write: true,
      requestExample: {
        expectedVersion: 3,
        caConfirmed: true,
        note: 'Confirmed by the CA by letter on 3 May 2027',
      },
    },
  ),
};

export const goLiveRoutes: FastifyPluginAsync = async (app) => {
  const view = admin('accounting.view');

  app.get('/opening', { schema: routeDocs(D.opening), preHandler: view }, async (req) =>
    ok(await req.diScope.cradle.openingService.preview()),
  );
  app.get('/tie-outs', { schema: routeDocs(D.tieOuts), preHandler: view }, async (req) =>
    ok(await req.diScope.cradle.tieOutsService.all()),
  );
  app.get('/go-live', { schema: routeDocs(D.status), preHandler: view }, async (req) =>
    ok(await req.diScope.cradle.goLiveService.status()),
  );
  app.post<{ Body: GoLiveInput }>(
    '/go-live',
    {
      schema: { ...V.goLive, ...routeDocs(D.goLive) },
      preHandler: adminWrite('accounting.close'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'books.live', 200, () =>
        req.diScope.cradle.goLiveService.goLive(callerOf(req), req.body),
      ),
  );
};
