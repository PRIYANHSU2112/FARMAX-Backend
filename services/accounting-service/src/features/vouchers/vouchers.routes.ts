import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { at, day, docOf, id, paise } from '../../docs/shared.js';
import { admin, adminWrite, callerOf } from '../../middleware/guards.js';
import {
  DAY,
  EXPECTED_VERSION,
  GSTIN,
  ID,
  PAGE,
  PAISE,
  REASON,
  SEARCH,
  idParams,
} from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { historyDoc } from '../audit/index.js';
import type { VoucherQuery } from './vouchers.repository.js';
import {
  type Decide,
  type ReverseInput,
  VOUCHER_KINDS,
  type VoucherInput,
} from './vouchers.service.js';

const KINDS = ['MANUAL', 'OPENING'];
const STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED'];

const LINE = Joi.object({
  accountId: ID.required(),
  debitPaise: PAISE,
  creditPaise: PAISE,
  partyId: ID.allow(null),
  gstin: GSTIN.allow(null),
  warehouseId: ID.allow(null),
  note: Joi.string().trim().max(200).allow(null, ''),
})
  .xor('debitPaise', 'creditPaise')
  .messages({
    'object.missing': 'Enter a debit or a credit',
    'object.xor': 'Enter a debit or a credit, not both',
  });

/** Opening balances taken from the books: 0 leaves an account out. */
const OWN_LINE = LINE.keys({
  debitPaise: PAISE.min(0),
  creditPaise: PAISE.min(0),
});

const V = {
  list: {
    querystring: Joi.object({
      ...PAGE,
      kind: Joi.string().valid(...VOUCHER_KINDS),
      status: Joi.string().valid(...STATUSES),
      partyId: ID,
      q: SEARCH,
    }),
  },
  create: {
    body: Joi.object({
      kind: Joi.string()
        .valid(...KINDS)
        .required(),
      entryDate: DAY.when('kind', { is: 'OPENING', then: Joi.forbidden() }),
      narration: Joi.string().trim().min(5).max(500).required(),
      fromBooks: Joi.boolean()
        .when('kind', { is: 'OPENING', otherwise: Joi.forbidden() })
        .description(
          'opening balances: take every account from the test books, but those in `lines`',
        ),
      lines: Joi.array()
        .max(200)
        .when('fromBooks', {
          is: Joi.valid(true).required(),
          then: Joi.array()
            .items(OWN_LINE)
            .default([])
            .description('your own figure for an account; 0 = leave the account out'),
          otherwise: Joi.array().items(LINE).min(2).required(),
        }),
    }),
  },
  decide: {
    ...idParams,
    body: Joi.object({
      expectedVersion: EXPECTED_VERSION,
      note: Joi.string().trim().max(500).allow(null, ''),
    }),
  },
  decideWithNote: {
    ...idParams,
    body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: REASON.required() }),
  },
  file: {
    params: Joi.object({ id: ID.required(), n: Joi.number().integer().min(0).max(20).required() }),
  },
  reverse: {
    ...idParams,
    body: Joi.object({ entryDate: DAY, reason: REASON.max(400).required() }),
  },
};

const voucher = {
  id,
  voucherNo: Joi.string(),
  kind: Joi.string().valid(...VOUCHER_KINDS),
  entryDate: day.description('an invoice of ours gets its own date when it is approved'),
  narration: Joi.string(),
  totalPaise: paise,
  partyId: id.allow(null),
  partyName: Joi.string().allow(null),
  reference: Joi.string()
    .allow(null)
    .description(
      'number on the supplier’s bill, the UTR, the number of our own invoice once it is approved; on a credit note: the invoice',
    ),
  status: Joi.string().valid(...STATUSES),
  reversesId: id.allow(null),
  makerId: id,
  decidedBy: id.allow(null),
  decidedAt: at.allow(null),
  decisionNote: Joi.string().allow(null),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
};
/** One voucher as every route that makes or decides one answers. */
export const voucherDoc = Joi.object({
  ...voucher,
  lines: Joi.array().items(
    Joi.object({
      accountId: id,
      accountCode: Joi.string().allow(null),
      accountName: Joi.string().allow(null),
      debitPaise: paise,
      creditPaise: paise,
      partyId: id.allow(null),
      partyName: Joi.string().allow(null),
      gstin: Joi.string().allow(null),
      warehouseId: id.allow(null),
      note: Joi.string().allow(null),
    }),
  ),
  lineCount: Joi.number().integer().description('all lines; `lines` holds the first 200'),
  accounts: Joi.array()
    .items(
      Joi.object({
        accountId: id,
        code: Joi.string(),
        name: Joi.string(),
        debitPaise: paise,
        creditPaise: paise,
        lines: Joi.number().integer(),
      }),
    )
    .description('sums per account, over all lines'),
  document: Joi.object({
    type: Joi.string(),
    docNo: Joi.string().description('an invoice of ours gets its final number when it is approved'),
    docDate: day,
    dueOn: day.allow(null),
    gstin: Joi.string().allow(null).description('our GSTIN'),
    placeOfSupply: Joi.string().allow(null),
    taxablePaise: paise,
    cgstPaise: paise,
    sgstPaise: paise,
    igstPaise: paise,
    totalPaise: paise,
    tdsPaise: paise,
    duePaise: paise.description('to be paid; minus = they owe us'),
    openPaise: paise.allow(null).description('what is left of it; null = not approved yet'),
    lines: Joi.array().items(
      Joi.object({
        description: Joi.string(),
        hsnSac: Joi.string().allow(null),
        qty: Joi.number(),
        gstRateBp: Joi.number(),
        taxablePaise: paise,
        cgstPaise: paise,
        sgstPaise: paise,
        igstPaise: paise,
        totalPaise: paise,
      }),
    ),
  })
    .allow(null)
    .description('the bill or invoice it stands for'),
  files: Joi.array().items(
    Joi.object({
      n: Joi.number().integer().description('number for the file route'),
      mime: Joi.string(),
      size: Joi.number(),
      fileName: Joi.string().allow(null),
    }),
  ),
  journalId: id.allow(null).description('the posted entry, once approved'),
  journalNo: Joi.string().allow(null),
  reversesNo: Joi.string().allow(null),
  reversedBy: Joi.object({ id, voucherNo: Joi.string(), status: Joi.string() }).allow(null),
  history: historyDoc,
}).meta({ className: 'AccountingVoucherDetail' });
const detail = voucherDoc;

const D = {
  list: docOf(
    'List entries people made',
    'Manual journals, opening balances, expense and provider bills, invoices and credit notes for other sales, money received. Newest first. `q` = start of the voucher number, or the number on the supplier’s bill.',
    'accounting.view',
    Joi.object(voucher).meta({ className: 'AccountingVoucher' }),
    {
      paginated: true,
    },
  ),
  get: docOf(
    'One voucher with its lines',
    'With the posted entry, its reversal and its history.',
    'accounting.view',
    detail,
  ),
  file: docOf(
    'Open a scan of a bill',
    'The file as `base64` (`n` from `files`). Every opening is audited.',
    'accounting.view',
    Joi.object({ fileName: Joi.string(), mime: Joi.string(), base64: Joi.string() }),
  ),
  create: docOf(
    'Make a manual journal or the opening balances',
    'Waits for a second person; nothing is posted yet. Debits must equal credits. `OPENING` takes no date: it uses the books start date, which must have come (409 `BOOKS_START_NOT_SET`, `BOOKS_NOT_STARTED`), and exists once (409 `ALREADY_EXISTS`). With `fromBooks` it takes the balances of the test books (see `GET /opening`); the rest goes to Retained earnings unless you enter that account. 409 `MONTH_LOCKED`, `BEFORE_BOOKS_START`.',
    'accounting.manage',
    detail,
    {
      status: 201,
      write: true,
      requestExample: {
        kind: 'MANUAL',
        entryDate: '2026-12-23',
        narration: 'Warehouse rent for December',
        lines: [
          { accountId: '0190a1b2-0000-7000-8000-000000000001', debitPaise: 5000000 },
          { accountId: '0190a1b2-0000-7000-8000-000000000002', creditPaise: 5000000 },
        ],
      },
    },
  ),
  approve: docOf(
    'Approve and post',
    'Never by the maker, Super Admin included (403 `SAME_PERSON`). The entry is posted in the same transaction; a bill or an invoice enters its register, and an invoice gets its number and today’s date. Opening balances rebuild the test books: they begin with these balances, and what came before is not posted again. 409 `OPENING_OUTDATED` when the books before the start date changed since the balances were taken.',
    'accounting.approve',
    detail,
    { write: true },
  ),
  reject: docOf(
    'Reject',
    'By someone other than the maker, with a reason.',
    'accounting.approve',
    detail,
    { write: true },
  ),
  cancel: docOf(
    'Cancel your own pending entry',
    'Only the maker (409 `NOT_MAKER`).',
    'accounting.manage',
    detail,
    { write: true },
  ),
  reverse: docOf(
    'Take back an approved entry',
    'Makes a new voucher with debits and credits swapped; it needs its own approval. For manual journals, bills nobody paid yet (409 `ALREADY_PAID`) and money received. Opening balances and issued invoices: 409 `NOT_REVERSIBLE`. One reversal per entry (409 `ALREADY_EXISTS`).',
    'accounting.manage',
    detail,
    {
      status: 201,
      write: true,
      requestExample: { entryDate: '2026-12-23', reason: 'Posted to the wrong account' },
    },
  ),
};

interface Id {
  Params: { id: string };
}

export const vouchersRoutes: FastifyPluginAsync = async (app) => {
  const view = admin('accounting.view');
  const manage = adminWrite('accounting.manage');
  const approve = adminWrite('accounting.approve');

  app.get<{ Querystring: VoucherQuery }>(
    '/vouchers',
    { schema: { ...V.list, ...routeDocs(D.list) }, preHandler: view },
    async (req) => paginated(await req.diScope.cradle.vouchersService.list(req.query)),
  );
  app.get<Id>(
    '/vouchers/:id',
    { schema: { ...idParams, ...routeDocs(D.get) }, preHandler: view },
    async (req) => ok(await req.diScope.cradle.vouchersService.get(req.params.id)),
  );
  app.get<{ Params: { id: string; n: number } }>(
    '/vouchers/:id/files/:n',
    { schema: { ...V.file, ...routeDocs(D.file) }, preHandler: view },
    async (req) =>
      ok(await req.diScope.cradle.vouchersService.file(callerOf(req), req.params.id, req.params.n)),
  );
  app.post<{ Body: VoucherInput }>(
    '/vouchers',
    { schema: { ...V.create, ...routeDocs(D.create) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'voucher.create', 201, () =>
        req.diScope.cradle.vouchersService.create(callerOf(req), req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/vouchers/:id/approve',
    { schema: { ...V.decide, ...routeDocs(D.approve) }, preHandler: approve },
    (req, reply) =>
      sendIdempotent(req, reply, 'voucher.approve', 200, () =>
        req.diScope.cradle.vouchersService.approve(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/vouchers/:id/reject',
    { schema: { ...V.decideWithNote, ...routeDocs(D.reject) }, preHandler: approve },
    (req, reply) =>
      sendIdempotent(req, reply, 'voucher.reject', 200, () =>
        req.diScope.cradle.vouchersService.reject(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/vouchers/:id/cancel',
    { schema: { ...V.decide, ...routeDocs(D.cancel) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'voucher.cancel', 200, () =>
        req.diScope.cradle.vouchersService.cancel(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: ReverseInput }>(
    '/vouchers/:id/reverse',
    { schema: { ...V.reverse, ...routeDocs(D.reverse) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'voucher.reverse', 201, () =>
        req.diScope.cradle.vouchersService.reverse(callerOf(req), req.params.id, req.body),
      ),
  );
};
