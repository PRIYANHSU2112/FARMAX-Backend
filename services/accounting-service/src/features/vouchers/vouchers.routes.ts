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
import type { Decide, ReverseInput, VoucherInput } from './vouchers.service.js';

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

const V = {
  list: {
    querystring: Joi.object({
      ...PAGE,
      kind: Joi.string().valid(...KINDS),
      status: Joi.string().valid(...STATUSES),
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
      lines: Joi.array().items(LINE).min(2).max(200).required(),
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
  reverse: {
    ...idParams,
    body: Joi.object({ entryDate: DAY, reason: REASON.max(400).required() }),
  },
};

const voucher = {
  id,
  voucherNo: Joi.string(),
  kind: Joi.string().valid(...KINDS),
  entryDate: day,
  narration: Joi.string(),
  totalPaise: paise,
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
const detail = Joi.object({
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
  journalId: id.allow(null).description('the posted entry, once approved'),
  journalNo: Joi.string().allow(null),
  reversesNo: Joi.string().allow(null),
  reversedBy: Joi.object({ id, voucherNo: Joi.string(), status: Joi.string() }).allow(null),
  history: historyDoc,
}).meta({ className: 'AccountingVoucherDetail' });

const D = {
  list: docOf(
    'List manual journals and opening balances',
    'Newest first. `q` = start of the voucher number.',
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
  create: docOf(
    'Make a manual journal or the opening balances',
    'Waits for a second person; nothing is posted yet. Debits must equal credits. `OPENING` takes no date (it uses the books start date) and exists once (409 `ALREADY_EXISTS`, `BOOKS_START_NOT_SET`). 409 `MONTH_LOCKED`.',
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
    'Never by the maker, Super Admin included (403 `SAME_PERSON`). The entry is posted in the same transaction.',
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
    'Reverse an approved manual journal',
    'Makes a new voucher with debits and credits swapped; it needs its own approval. One reversal per journal (409 `ALREADY_EXISTS`).',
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
