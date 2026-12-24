import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { at, balance, day, docOf, id, paise } from '../../docs/shared.js';
import { admin } from '../../middleware/guards.js';
import { DAY, GSTIN, ID, LIMIT, PAGE, SEARCH, idParams } from '../../middleware/http.js';
import type { JournalQuery } from './ledger.repository.js';
import { type LedgerQuery, SOURCE_TYPES } from './ledger.service.js';

/** Both days are optional; together they must be in order. */
const RANGE_RULE = (value: { from?: string; to?: string }) => {
  if (value.from !== undefined && value.to !== undefined && value.to < value.from)
    throw new Error('"to" must be on or after "from"');
  return value;
};

const journalsSchema = {
  querystring: Joi.object({
    ...PAGE,
    from: DAY,
    to: DAY,
    sourceType: Joi.string().valid(...SOURCE_TYPES),
    q: SEARCH,
  }).custom(RANGE_RULE),
};
const ledgerKeys = {
  accountId: ID.required(),
  from: DAY,
  to: DAY,
  partyId: ID,
  gstin: GSTIN.when('partyId', { is: Joi.exist(), then: Joi.forbidden() }),
};
const ledgerSchema = {
  querystring: Joi.object({
    ...ledgerKeys,
    cursor: Joi.string().pattern(/^\d{1,18}$/),
    limit: LIMIT,
  }).custom(RANGE_RULE),
};
const totalsSchema = { querystring: Joi.object(ledgerKeys).custom(RANGE_RULE) };

const journal = {
  id,
  journalNo: Joi.string(),
  entryDate: day,
  period: Joi.string(),
  sourceType: Joi.string().valid(...SOURCE_TYPES),
  sourceKey: Joi.string(),
  sourceNo: Joi.string()
    .allow(null)
    .description('number of the voucher or document behind the entry'),
  narration: Joi.string(),
  totalPaise: paise,
  postedBy: id.allow(null),
  createdAt: at,
};
const line = {
  id: Joi.string(),
  debitPaise: paise,
  creditPaise: paise,
  partyId: id.allow(null),
  partyName: Joi.string().allow(null),
  gstin: Joi.string().allow(null),
  warehouseId: id.allow(null),
  note: Joi.string().allow(null),
};

const D = {
  journals: docOf(
    'List posted entries',
    'Newest accounting day first. `q` = start of the journal or source number. Entries are never edited or deleted; a mistake is corrected by a reversing entry.',
    'accounting.view',
    Joi.object(journal).meta({ className: 'AccountingJournal' }),
    { paginated: true },
  ),
  journal: docOf(
    'One posted entry with its lines',
    'Debits always equal credits.',
    'accounting.view',
    Joi.object({
      ...journal,
      document: Joi.object({ type: Joi.string(), refId: Joi.string(), docNo: Joi.string() })
        .allow(null)
        .description('the document behind the entry; open it with `GET /documents/{type}/{refId}`'),
      lines: Joi.array().items(
        Joi.object({
          ...line,
          lineNo: Joi.number(),
          accountId: id,
          accountCode: Joi.string(),
          accountName: Joi.string(),
        }),
      ),
    }).meta({ className: 'AccountingJournalDetail' }),
  ),
  ledger: docOf(
    'General ledger of one account',
    'Oldest first, with a running balance (positive = debit). `from` defaults to the start of this financial year; income and expense accounts restart every 1 April. Narrow to one party **or** one GSTIN.',
    'accounting.view',
    Joi.object({
      ...line,
      entryDate: day,
      journalId: id,
      journalNo: Joi.string(),
      sourceType: Joi.string(),
      sourceNo: Joi.string().allow(null),
      narration: Joi.string(),
      docType: Joi.string().allow(null),
      docRef: Joi.string()
        .allow(null)
        .description('the document behind the entry: `GET /documents/{docType}/{docRef}`'),
      balancePaise: balance,
    }).meta({ className: 'AccountingLedgerLine' }),
    { paginated: true },
  ),
  totals: docOf(
    'Opening, movement and closing of one account',
    'The same range and filters as the general ledger.',
    'accounting.view',
    Joi.object({
      account: Joi.object({ id, code: Joi.string(), name: Joi.string(), type: Joi.string() }),
      from: day,
      to: day.allow(null),
      openingPaise: balance,
      debitPaise: paise,
      creditPaise: paise,
      closingPaise: balance,
    }).meta({ className: 'AccountingLedgerTotals' }),
  ),
};

export const ledgerRoutes: FastifyPluginAsync = async (app) => {
  const view = admin('accounting.view');

  app.get<{ Querystring: JournalQuery }>(
    '/journals',
    { schema: { ...journalsSchema, ...routeDocs(D.journals) }, preHandler: view },
    async (req) => paginated(await req.diScope.cradle.ledgerService.journals(req.query)),
  );
  app.get<{ Params: { id: string } }>(
    '/journals/:id',
    { schema: { ...idParams, ...routeDocs(D.journal) }, preHandler: view },
    async (req) => ok(await req.diScope.cradle.ledgerService.journal(req.params.id)),
  );
  app.get<{ Querystring: LedgerQuery }>(
    '/ledger',
    { schema: { ...ledgerSchema, ...routeDocs(D.ledger) }, preHandler: view },
    async (req) => paginated(await req.diScope.cradle.ledgerService.ledger(req.query)),
  );
  app.get<{ Querystring: LedgerQuery }>(
    '/ledger/totals',
    { schema: { ...totalsSchema, ...routeDocs(D.totals) }, preHandler: view },
    async (req) => ok(await req.diScope.cradle.ledgerService.ledgerTotals(req.query)),
  );
};
