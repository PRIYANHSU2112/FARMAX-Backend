import { type FeedQuery, feedPage, feedPosition, feedQuery } from '@farmx/common/feeds';
import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { decodeCursor, encodeCursor } from '../../middleware/paging.js';
import { CONSIGNMENT_STATES, type ConsignmentFilter } from './accounting.types.js';

const consignmentFilter = {
  vendorId: Joi.string().guid(),
  warehouseId: Joi.string().guid(),
  q: Joi.string().trim().min(2).max(60),
  state: Joi.string().valid(...CONSIGNMENT_STATES),
};

/**
 * D-84 accounting-service reads (service token, never routed by the gateway, not in Swagger):
 * feeds in change order (shipments that left, vendor master, transfers between two GSTINs; for FarmX's
 * own stock the supplier bills, debit notes, month values, losses and claims), the warehouses with their GSTIN,
 * the consignment register, what waits for a decision, and the month-end list with "Run now".
 */
export const accountingInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const onRequest = [internalAuth(token)];
  const repo = (req: FastifyRequest) => req.diScope.resolve('accountingRepository');
  const feed = (
    path: string,
    read: (req: FastifyRequest, q: FeedQuery) => Promise<{ id: string; updatedAt: Date }[]>,
  ) =>
    app.get<{ Querystring: FeedQuery }>(
      `/${path}`,
      { schema: { hide: true, querystring: feedQuery }, onRequest, logLevel: 'warn' },
      async (req) => ok(feedPage(await read(req, req.query))),
    );

  feed('dispatches', (req, q) => repo(req).dispatches(feedPosition(q.after), q.limit));
  feed('vendors', (req, q) => repo(req).vendorMaster(feedPosition(q.after), q.limit));
  feed('supplier-invoices', (req, q) => repo(req).supplierInvoices(feedPosition(q.after), q.limit));
  feed('debit-notes', (req, q) => repo(req).debitNotes(feedPosition(q.after), q.limit));
  feed('valuations', (req, q) => repo(req).valuations(feedPosition(q.after), q.limit));
  feed('transfer-invoices', (req, q) => repo(req).transferInvoices(feedPosition(q.after), q.limit));
  feed('stock-losses', (req, q) =>
    req.diScope.resolve('accountingService').stockLosses(feedPosition(q.after), q.limit),
  );
  app.get<{ Querystring: { ids?: string } }>(
    '/vendor-skus',
    {
      schema: { hide: true, querystring: Joi.object({ ids: Joi.string().max(4_000) }) },
      onRequest,
      logLevel: 'warn',
    },
    async (req) => ok(await repo(req).vendorSkus(req.query.ids?.split(','))),
  );
  app.get('/warehouses', { schema: { hide: true }, onRequest, logLevel: 'warn' }, async (req) =>
    ok(
      (await req.diScope.resolve('warehousesService').visible('ALL')).map((w) => ({
        id: w.id,
        code: w.code,
        name: w.name,
        gstin: w.gstin,
        stateCode: w.stateCode,
      })),
    ),
  );
  app.get<{ Querystring: ConsignmentFilter & { cursor?: string; limit: number } }>(
    '/consignment',
    {
      schema: {
        hide: true,
        querystring: Joi.object({
          ...consignmentFilter,
          cursor: Joi.string().max(200),
          limit: Joi.number().integer().min(1).max(100).default(20),
        }),
      },
      onRequest,
      logLevel: 'warn',
    },
    async (req) => {
      const { cursor, limit, ...f } = req.query;
      const rows = await repo(req).consignment(
        f,
        decodeCursor(cursor) as [string, string] | null,
        limit + 1,
      );
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return ok({
        items,
        nextCursor:
          rows.length > limit && last !== undefined
            ? encodeCursor([last.dueOn ?? 'infinity', last.id])
            : null,
      });
    },
  );
  app.get<{ Querystring: ConsignmentFilter }>(
    '/consignment/totals',
    {
      schema: { hide: true, querystring: Joi.object(consignmentFilter) },
      onRequest,
      logLevel: 'warn',
    },
    async (req) => ok(await repo(req).consignmentTotals(req.query)),
  );
  app.get<{ Querystring: { before: Date } }>(
    '/waiting',
    {
      schema: { hide: true, querystring: Joi.object({ before: Joi.date().iso().required() }) },
      onRequest,
      logLevel: 'warn',
    },
    async (req) => ok(await repo(req).waiting(req.query.before, 500)),
  );
  app.get('/month-end', { schema: { hide: true }, onRequest, logLevel: 'warn' }, async (req) =>
    ok(await req.diScope.resolve('fulfilmentMonthEnd').pending()),
  );
  app.post<{ Body: { warehouseId?: string } }>(
    '/month-end/run',
    {
      schema: { hide: true, body: Joi.object({ warehouseId: Joi.string().guid() }).default({}) },
      onRequest,
    },
    async (req) =>
      ok(await req.diScope.resolve('fulfilmentMonthEnd').run(new Date(), req.body.warehouseId)),
  );
};
