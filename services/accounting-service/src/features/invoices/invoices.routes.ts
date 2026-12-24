import { STATE_NAMES } from '@farmx/common/gst';
import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { docOf, paise } from '../../docs/shared.js';
import { admin, adminWrite, callerOf } from '../../middleware/guards.js';
import { DAY, ID, PAISE, REASON, idParams } from '../../middleware/http.js';
import { requireIdempotencyKey, sendIdempotent } from '../../middleware/idempotency.js';
import { BILLS, UTR } from '../payments/index.js';
import { voucherDoc } from '../vouchers/index.js';
import type { CreditInput, InvoiceInput, ReceivedInput } from './invoices.service.js';

const NOTE = Joi.string().trim().min(5).max(500).allow(null);

const V = {
  create: {
    body: Joi.object({
      partyId: ID.required(),
      buyerAddress: Joi.string().trim().min(5).max(300).required(),
      warehouseId: ID.allow(null),
      placeOfSupply: Joi.string()
        .valid(...Object.keys(STATE_NAMES))
        .allow(null),
      dueOn: DAY.allow(null),
      lines: Joi.array()
        .items(
          Joi.object({
            accountId: ID.allow(null),
            description: Joi.string().trim().min(2).max(200).required(),
            hsnSac: Joi.string()
              .pattern(/^(\d{4}|\d{6}|\d{8})$/)
              .required()
              .messages({ 'string.pattern.base': 'HSN or SAC: 4, 6 or 8 digits' }),
            qty: Joi.number().positive().max(1_000_000),
            amountPaise: PAISE.required(),
            gstRateBp: Joi.number().integer().min(0).max(4_000).required(),
          }),
        )
        .min(1)
        .max(50)
        .required(),
      note: NOTE,
    }),
  },
  credit: {
    ...idParams,
    body: Joi.object({
      reason: REASON.max(300).required(),
      lines: Joi.array()
        .items(
          Joi.object({
            line: Joi.number().integer().min(1).max(50).required(),
            amountPaise: PAISE.required(),
          }),
        )
        .min(1)
        .max(50)
        .unique('line'),
    }),
  },
  received: {
    body: Joi.object({
      partyId: ID.required(),
      receivedOn: DAY.required(),
      utr: UTR.required(),
      accountId: ID.allow(null),
      bills: BILLS,
      note: NOTE,
    }),
  },
};

const D = {
  create: docOf(
    'Make an invoice for another sale',
    'Scrap, a service to a company …: anything FarmX sells outside the shop. Amounts before GST; CGST + SGST or IGST follows the place of supply. Waits for a second person; approved, it gets its number (series `OS`) and that day’s date, and its PDF is under `GET /documents/OTHER_INVOICE/{id}/file`. 409 `NO_GSTIN`.',
    'accounting.manage',
    voucherDoc,
    {
      status: 201,
      write: true,
      requestExample: {
        partyId: '0190a1b2-0000-7000-8000-000000000001',
        buyerAddress: 'Plot 4, Autonagar, Vijayawada 520007',
        dueOn: '2027-01-10',
        lines: [
          {
            description: 'Used cartons, 400 kg',
            hsnSac: '4707',
            qty: 400,
            amountPaise: 1000000,
            gstRateBp: 500,
          },
        ],
      },
    },
  ),
  lines: docOf(
    'Lines of such an invoice a credit note can still lower',
    'Credit notes that wait for approval count already. Empty = credited in full.',
    'accounting.view',
    Joi.array().items(
      Joi.object({
        line: Joi.number().integer().description('position on the invoice, from 1'),
        description: Joi.string(),
        hsnSac: Joi.string().allow(null),
        taxablePaise: paise.description('before GST, as sold'),
        leftPaise: paise.description('before GST, not credited yet'),
      }).meta({ className: 'AccountingCreditableLine' }),
    ),
  ),
  credit: docOf(
    'Make a credit note for such an invoice',
    '`id` = the invoice. Whole, or an amount per line (before GST). Waits for a second person. It first lowers what the buyer has not paid; the rest is owed back (`GET /open-bills`). 409 `NOTHING_LEFT`.',
    'accounting.manage',
    voucherDoc,
    {
      status: 201,
      write: true,
      requestExample: {
        reason: 'Part of the goods was wet',
        lines: [{ line: 1, amountPaise: 200000 }],
      },
    },
  ),
  received: docOf(
    'Enter money received',
    'For our invoices, or a supplier’s money for a debit note: which open items it pays (`GET /open-bills?side=RECEIVE`), the day and the UTR. Waits for a second person. A UTR counts once per party (409 `UTR_USED`); 409 `NOT_OPEN` when an item was settled meanwhile.',
    'accounting.manage',
    voucherDoc,
    {
      status: 201,
      write: true,
      requestExample: {
        partyId: '0190a1b2-0000-7000-8000-000000000001',
        receivedOn: '2026-12-24',
        utr: 'SBIN52026122498765',
        bills: [{ documentId: '0190a1b2-0000-7000-8000-000000000002', amountPaise: 1050000 }],
      },
    },
  ),
};

export const invoicesRoutes: FastifyPluginAsync = async (app) => {
  const manage = [...adminWrite('accounting.manage'), requireIdempotencyKey];

  app.post<{ Body: InvoiceInput }>(
    '/sales-invoices',
    { schema: { ...V.create, ...routeDocs(D.create) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'sales-invoice.create', 201, () =>
        req.diScope.cradle.invoicesService.create(callerOf(req), req.body),
      ),
  );
  app.get<{ Params: { id: string } }>(
    '/sales-invoices/:id/lines',
    { schema: { ...idParams, ...routeDocs(D.lines) }, preHandler: admin('accounting.view') },
    async (req) => ok(await req.diScope.cradle.invoicesService.creditable(req.params.id)),
  );
  app.post<{ Params: { id: string }; Body: CreditInput }>(
    '/sales-invoices/:id/credit-note',
    { schema: { ...V.credit, ...routeDocs(D.credit) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'sales-invoice.credit', 201, () =>
        req.diScope.cradle.invoicesService.credit(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<{ Body: ReceivedInput }>(
    '/receipts',
    { schema: { ...V.received, ...routeDocs(D.received) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'receipt.create', 201, () =>
        req.diScope.cradle.invoicesService.received(callerOf(req), req.body),
      ),
  );
};
