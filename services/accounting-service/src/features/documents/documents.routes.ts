import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { at, day, docOf, id, paise } from '../../docs/shared.js';
import { admin, callerOf } from '../../middleware/guards.js';
import { DAY, GSTIN, ID, PAGE, SEARCH } from '../../middleware/http.js';
import { DOCUMENT_TYPES, type DocumentQuery, type DocumentType } from './documents.repository.js';

const TYPE = Joi.string().valid(...DOCUMENT_TYPES);
const FILTER = {
  types: Joi.array().items(TYPE).single().min(1).max(DOCUMENT_TYPES.length).unique().required(),
  from: DAY,
  to: DAY,
  partyId: ID,
  gstin: GSTIN,
  warehouseId: ID,
  status: Joi.string().trim().uppercase().max(20),
};
const V = {
  list: { querystring: Joi.object({ ...PAGE, ...FILTER, q: SEARCH }) },
  totals: { querystring: Joi.object(FILTER) },
  one: { params: Joi.object({ type: TYPE.required(), id: Joi.string().max(80).required() }) },
};

const short = {
  type: TYPE,
  refId: Joi.string().description('id of the record in the service that owns it'),
  docNo: Joi.string(),
  docDate: day,
  status: Joi.string(),
  totalPaise: paise,
};
const row = {
  id,
  ...short,
  partyId: id.allow(null),
  partyName: Joi.string().allow(null),
  partyGstin: Joi.string().allow(null),
  gstin: Joi.string().allow(null).description('our GSTIN on the document'),
  placeOfSupply: Joi.string().allow(null),
  section: Joi.string().allow(null).description('GSTR-1 table'),
  originalRef: Joi.string().allow(null),
  orderId: id.allow(null),
  orderNo: Joi.string().allow(null),
  shipmentId: id.allow(null),
  warehouseId: id.allow(null),
  taxablePaise: paise,
  cgstPaise: paise,
  sgstPaise: paise,
  igstPaise: paise,
  roundOffPaise: paise,
  postKey: Joi.string().allow(null),
  createdAt: at,
  updatedAt: at,
};
const D = {
  list: docOf(
    'List a register',
    'Sales, purchases, receipts, payouts …: choose the document `types`. Newest day first. `q` = exact document or order number, or part of the party name. `journalId` null = not in the books yet (an invoice posts when its goods leave).',
    'accounting.view',
    Joi.object({ ...row, irn: Joi.string().allow(null), journalId: id.allow(null) }).meta({
      className: 'AccountingDocumentRow',
    }),
    { paginated: true },
  ),
  totals: docOf(
    'Totals of a register',
    'Count, taxable value, GST and total per document type over the same filter as the list (without `q`).',
    'accounting.view',
    Joi.array().items(
      Joi.object({
        type: TYPE,
        count: Joi.number(),
        taxablePaise: paise,
        taxPaise: paise,
        totalPaise: paise,
      }),
    ),
  ),
  get: docOf(
    'One document, read-only',
    'The details behind a ledger line: the document as its owner issued it, its entry in the books and the documents that correct it. Never holds a bank account, phone or email, so it is the same for the CA and for Finance.',
    'accounting.view',
    Joi.object({
      ...row,
      lines: Joi.array().items(Joi.object().unknown(true)),
      meta: Joi.object()
        .unknown(true)
        .description('facts of one type only: IRN, payment method, UTR …'),
      hasFile: Joi.boolean(),
      original: Joi.object(short).allow(null),
      corrections: Joi.array().items(Joi.object(short)),
      journals: Joi.array().items(Joi.object().unknown(true)),
    }).meta({ className: 'AccountingDocument' }),
  ),
  file: docOf(
    'Open the original file of a document',
    'The PDF as it was issued: a short-lived `url`, or the file as `base64`. Every opening is audited.',
    'accounting.view',
    Joi.object({
      url: Joi.string(),
      expiresAt: at,
      fileName: Joi.string(),
      mime: Joi.string(),
      base64: Joi.string(),
    }),
  ),
};

interface One {
  Params: { type: DocumentType; id: string };
}

export const documentsRoutes: FastifyPluginAsync = async (app) => {
  const view = admin('accounting.view');
  app.get<{ Querystring: DocumentQuery }>(
    '/documents',
    { schema: { ...V.list, ...routeDocs(D.list) }, preHandler: view },
    async (req) => paginated(await req.diScope.cradle.documentsService.list(req.query)),
  );
  app.get<{ Querystring: DocumentQuery }>(
    '/documents/totals',
    { schema: { ...V.totals, ...routeDocs(D.totals) }, preHandler: view },
    async (req) => ok(await req.diScope.cradle.documentsService.totals(req.query)),
  );
  app.get<One>(
    '/documents/:type/:id',
    { schema: { ...V.one, ...routeDocs(D.get) }, preHandler: view },
    async (req) =>
      ok(await req.diScope.cradle.documentsService.get(req.params.type, req.params.id)),
  );
  app.get<One>(
    '/documents/:type/:id/file',
    { schema: { ...V.one, ...routeDocs(D.file) }, preHandler: view },
    async (req) =>
      ok(
        await req.diScope.cradle.documentsService.file(
          callerOf(req),
          req.params.type,
          req.params.id,
        ),
      ),
  );
};
