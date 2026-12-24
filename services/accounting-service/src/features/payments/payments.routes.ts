import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { at, day, docOf, id, paise } from '../../docs/shared.js';
import { admin, adminWrite, callerOf } from '../../middleware/guards.js';
import {
  DAY,
  EXPECTED_VERSION,
  ID,
  PAGE,
  PAISE,
  REASON,
  SEARCH,
  idParams,
} from '../../middleware/http.js';
import { requireIdempotencyKey, sendIdempotent } from '../../middleware/idempotency.js';
import { historyDoc } from '../audit/index.js';
import type { PaymentQuery } from './payments.repository.js';
import {
  type Decide,
  PAYMENT_STATUSES,
  type PaidInput,
  type PaymentInput,
  type ReturnedInput,
} from './payments.service.js';

const NOTE = Joi.string().trim().max(500).allow(null, '');
const RECEIPT = Joi.string().max(4_000);
/** The items a payment or money received settles. */
export const BILLS = Joi.array()
  .items(Joi.object({ documentId: ID.required(), amountPaise: PAISE.required() }))
  .min(1)
  .max(100)
  .unique('documentId')
  .required();
/** UTR of a transfer; for a cheque or cash its number. */
export const UTR = Joi.string()
  .trim()
  .pattern(/^[A-Za-z0-9/-]{4,40}$/)
  .messages({ 'string.pattern.base': 'Enter the UTR: 4 to 40 letters and digits' });

const V = {
  list: {
    querystring: Joi.object({
      ...PAGE,
      status: Joi.string().valid(...PAYMENT_STATUSES),
      partyId: ID,
      q: SEARCH,
    }),
  },
  create: { body: Joi.object({ partyId: ID.required(), bills: BILLS, note: NOTE }) },
  decide: { ...idParams, body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: NOTE }) },
  decideWithNote: {
    ...idParams,
    body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: REASON.required() }),
  },
  paid: {
    ...idParams,
    body: Joi.object({
      expectedVersion: EXPECTED_VERSION,
      paidOn: DAY.required(),
      utr: UTR.required(),
      accountId: ID.allow(null),
      proofReceipt: RECEIPT.allow(null),
    }),
  },
  returned: {
    ...idParams,
    body: Joi.object({
      expectedVersion: EXPECTED_VERSION,
      returnedOn: DAY.required(),
      reason: REASON.max(300).required(),
      proofReceipt: RECEIPT.required(),
    }),
  },
  file: {
    params: Joi.object({ id: ID.required(), which: Joi.string().valid('payment', 'return') }),
  },
};

const payment = {
  id,
  paymentNo: Joi.string(),
  partyId: id,
  partyName: Joi.string().allow(null),
  amountPaise: paise,
  status: Joi.string().valid(...PAYMENT_STATUSES),
  note: Joi.string().allow(null),
  makerId: id,
  decidedBy: id.allow(null),
  decidedAt: at.allow(null),
  decisionNote: Joi.string().allow(null),
  accountId: id.allow(null),
  paidOn: day.allow(null),
  utr: Joi.string().allow(null),
  paidBy: id.allow(null),
  returnedOn: day.allow(null),
  returnReason: Joi.string().allow(null),
  returnReportedBy: id.allow(null),
  returnDecidedBy: id.allow(null),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
};
const detail = Joi.object({
  ...payment,
  accountName: Joi.string().allow(null),
  proofs: Joi.array()
    .items(Joi.object({ which: Joi.string().valid('payment', 'return') }))
    .description('open them with `GET /payments/{id}/proof/{which}`'),
  bills: Joi.array().items(
    Joi.object({
      documentId: id,
      type: Joi.string(),
      docNo: Joi.string(),
      reference: Joi.string().allow(null),
      amountPaise: paise.description('minus = a debit note that lowers the payment'),
    }),
  ),
  history: historyDoc,
}).meta({ className: 'AccountingPaymentDetail' });

const D = {
  list: docOf(
    'List payments to suppliers, vets, labs and others',
    'Payments made by hand for approved bills, newest first. `q` = payment number or UTR. (Vendors are paid by payout runs, drivers by their statements.)',
    'accounting.view',
    Joi.object({ ...payment, bills: Joi.number().integer().description('how many') }).meta({
      className: 'AccountingPayment',
    }),
    { paginated: true },
  ),
  get: docOf('One payment with its bills', 'And who did what.', 'accounting.view', detail),
  create: docOf(
    'Make a payment',
    'Chosen open bills of one party (`GET /open-bills`), whole or in part; a debit note lowers the payment. The bills are taken at once, so nobody can pay them twice. Waits for a second person. 409 `NOT_OPEN` when somebody else was faster.',
    'accounting.manage',
    detail,
    {
      status: 201,
      write: true,
      requestExample: {
        partyId: '0190a1b2-0000-7000-8000-000000000001',
        bills: [{ documentId: '0190a1b2-0000-7000-8000-000000000002', amountPaise: 1245000 }],
      },
    },
  ),
  approve: docOf(
    'Approve a payment',
    'Never by the maker, Super Admin included (403 `SAME_PERSON`). Then the transfer is made in the bank and entered here.',
    'accounting.approve',
    detail,
    { write: true },
  ),
  reject: docOf(
    'Reject a payment',
    'With a reason; its bills are open again.',
    'accounting.approve',
    detail,
    { write: true },
  ),
  cancel: docOf(
    'Cancel a payment that was not made',
    'Its bills are open again. Before the approval only its maker (409 `NOT_MAKER`).',
    'accounting.manage',
    detail,
    { write: true },
  ),
  paid: docOf(
    'Enter the bank transfer',
    'Day and UTR; posts the entry. Never by the approver (403 `SAME_PERSON`). A UTR counts once (409 `UTR_USED`). `accountId` = another bank or cash account.',
    'accounting.manage',
    detail,
    {
      write: true,
      requestExample: { expectedVersion: 1, paidOn: '2026-12-24', utr: 'HDFCN52026122412345' },
    },
  ),
  returned: docOf(
    'Report that the bank sent it back',
    'With the bank’s proof. Nothing changes in the books until a second person confirms it.',
    'accounting.manage',
    detail,
    { write: true },
  ),
  confirm: docOf(
    'Confirm the returned payment',
    'By someone else (403 `SAME_PERSON`). The money is back in the books and the bills are open again: pay them with a new payment.',
    'accounting.approve',
    detail,
    { write: true },
  ),
  dismiss: docOf(
    'The payment was not returned after all',
    'By someone other than the person who reported it, with a reason.',
    'accounting.approve',
    detail,
    { write: true },
  ),
  file: docOf(
    'Open the proof of a payment or of its return',
    'The file as `base64`. It can show a full account number, so it needs `accounting.manage` and is refused to the CA; each opening is audited.',
    'accounting.manage',
    Joi.object({ fileName: Joi.string(), mime: Joi.string(), base64: Joi.string() }),
  ),
};

interface Id {
  Params: { id: string };
}

export const paymentsRoutes: FastifyPluginAsync = async (app) => {
  const view = admin('accounting.view');
  const manage = [...adminWrite('accounting.manage'), requireIdempotencyKey];
  const approve = [...adminWrite('accounting.approve'), requireIdempotencyKey];

  app.get<{ Querystring: PaymentQuery }>(
    '/payments',
    { schema: { ...V.list, ...routeDocs(D.list) }, preHandler: view },
    async (req) => paginated(await req.diScope.cradle.paymentsService.list(req.query)),
  );
  app.get<Id>(
    '/payments/:id',
    { schema: { ...idParams, ...routeDocs(D.get) }, preHandler: view },
    async (req) => ok(await req.diScope.cradle.paymentsService.get(req.params.id)),
  );
  app.get<{ Params: { id: string; which: 'payment' | 'return' } }>(
    '/payments/:id/proof/:which',
    { schema: { ...V.file, ...routeDocs(D.file) }, preHandler: adminWrite('accounting.manage') },
    async (req) =>
      ok(
        await req.diScope.cradle.paymentsService.file(
          callerOf(req),
          req.params.id,
          req.params.which,
        ),
      ),
  );
  app.post<{ Body: PaymentInput }>(
    '/payments',
    { schema: { ...V.create, ...routeDocs(D.create) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'payment.create', 201, () =>
        req.diScope.cradle.paymentsService.create(callerOf(req), req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/payments/:id/approve',
    { schema: { ...V.decide, ...routeDocs(D.approve) }, preHandler: approve },
    (req, reply) =>
      sendIdempotent(req, reply, 'payment.approve', 200, () =>
        req.diScope.cradle.paymentsService.approve(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/payments/:id/reject',
    { schema: { ...V.decideWithNote, ...routeDocs(D.reject) }, preHandler: approve },
    (req, reply) =>
      sendIdempotent(req, reply, 'payment.reject', 200, () =>
        req.diScope.cradle.paymentsService.reject(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/payments/:id/cancel',
    { schema: { ...V.decideWithNote, ...routeDocs(D.cancel) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'payment.cancel', 200, () =>
        req.diScope.cradle.paymentsService.cancel(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: PaidInput }>(
    '/payments/:id/paid',
    { schema: { ...V.paid, ...routeDocs(D.paid) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'payment.paid', 200, () =>
        req.diScope.cradle.paymentsService.paid(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: ReturnedInput }>(
    '/payments/:id/returned',
    { schema: { ...V.returned, ...routeDocs(D.returned) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'payment.returned', 200, () =>
        req.diScope.cradle.paymentsService.reportReturn(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/payments/:id/returned/confirm',
    { schema: { ...V.decide, ...routeDocs(D.confirm) }, preHandler: approve },
    (req, reply) =>
      sendIdempotent(req, reply, 'payment.returned.confirm', 200, () =>
        req.diScope.cradle.paymentsService.confirmReturn(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/payments/:id/returned/reject',
    { schema: { ...V.decideWithNote, ...routeDocs(D.dismiss) }, preHandler: approve },
    (req, reply) =>
      sendIdempotent(req, reply, 'payment.returned.reject', 200, () =>
        req.diScope.cradle.paymentsService.rejectReturn(callerOf(req), req.params.id, req.body),
      ),
  );
};
