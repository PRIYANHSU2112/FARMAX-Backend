import {
  type FeedPosition,
  type FeedQuery,
  feedJson,
  feedPage,
  feedPosition,
  feedQuery,
} from '@farmx/common/feeds';
import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import type { AccountingRepository } from './accounting.repository.js';

const NO_ID = '00000000-0000-0000-0000-000000000000';

/**
 * D-84 accounting-service reads (service token, never routed by the gateway, not in Swagger): feeds of
 * tax documents, payments, refunds, bank payouts and served days, and the wallets as they stand now.
 */
export const accountingInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const onRequest = [internalAuth(token)];

  for (const name of ['invoices', 'payments', 'refunds', 'payouts', 'bookings'] as const)
    app.get<{ Querystring: FeedQuery }>(
      `/${name}`,
      { schema: { hide: true, querystring: feedQuery }, onRequest, logLevel: 'warn' },
      async (req) => {
        const repo: AccountingRepository = req.diScope.resolve('accountingRepository');
        const after: FeedPosition = feedPosition(req.query.after);
        return ok(feedPage(await repo[name](after, req.query.limit)));
      },
    );

  app.get<{ Params: { id: string } }>(
    '/invoices/:id/file',
    {
      schema: { hide: true, params: Joi.object({ id: Joi.string().guid().required() }) },
      onRequest,
    },
    async (req) => {
      const { number, bytes } = await req.diScope.resolve('invoicesService').pdf(req.params.id);
      return ok({
        fileName: `${number.replaceAll('/', '-')}.pdf`,
        mime: 'application/pdf',
        base64: bytes.toString('base64'),
      });
    },
  );

  app.get<{ Querystring: { after: string; limit: number } }>(
    '/wallets',
    {
      schema: {
        hide: true,
        querystring: Joi.object({
          after: Joi.string().guid().default(NO_ID),
          limit: Joi.number().integer().min(1).max(500).default(200),
        }),
      },
      onRequest,
      logLevel: 'warn',
    },
    async (req) => {
      const { after, limit } = req.query;
      const rows = await req.diScope.resolve('accountingRepository').wallets(after, limit);
      return ok({
        items: feedJson(rows),
        nextCursor: rows.length < limit ? null : (rows.at(-1)?.advertiserId ?? null),
      });
    },
  );
};
