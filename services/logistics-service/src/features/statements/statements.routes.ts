import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import {
  type Audience,
  audRead,
  audWrite,
  callerOf,
  driverOf,
  driverRead,
  globalRead,
  globalWrite,
} from '../../middleware/guards.js';
import { financeDocs as F, statementsDocs, walletDocs as W } from './statements.docs.js';
import type { ReturnInput } from './statements.returns.js';
import {
  adjustBody,
  approveBody,
  chartQuery,
  markPaidBody,
  paymentReturnedBody,
  paymentReturnsQuery,
  reasonBody,
  returnApproveBody,
  statementParams,
  statementsQuery,
  tdsExemptBody,
  tdsReportQuery,
  transactionsQuery,
} from './statements.validation.js';

const VIEW = 'logistics.statements_view';
const APPROVE = 'logistics.statements_approve';
const RELEASE = 'logistics.payout_release';

/** Driver app `/driver-app/wallet*`. */
export const walletRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('statementsService');
  app.get('/wallet', { schema: routeDocs(W.wallet), preHandler: driverRead }, async (req) =>
    ok(await service().wallet(driverOf(req))),
  );
  app.get<{ Querystring: { period: 'DAY' | 'WEEK' | 'MONTH' } }>(
    '/wallet/chart',
    { schema: { ...chartQuery, ...routeDocs(W.chart) }, preHandler: driverRead },
    async (req) => ok(await service().chart(driverOf(req), req.query.period)),
  );
  app.get<{ Querystring: { status?: string; cursor?: string; limit: number } }>(
    '/wallet/transactions',
    { schema: { ...transactionsQuery, ...routeDocs(W.transactions) }, preHandler: driverRead },
    async (req) => paginated(await service().transactions(driverOf(req), req.query)),
  );
  app.get<{ Params: { id: string } }>(
    '/wallet/statements/:id',
    { schema: { ...statementParams, ...routeDocs(W.statement) }, preHandler: driverRead },
    async (req) => ok(await service().mine(driverOf(req), req.params.id)),
  );
};

interface ListQuery {
  warehouseId?: string;
  driverId?: string;
  status?: string;
  from: string;
  to: string;
  cursor?: string;
  limit: number;
}

/** Statements on both panels (same handlers). */
export const statementsRoutes =
  (aud: Audience): FastifyPluginAsync =>
  async (app) => {
    const D = statementsDocs(aud);
    const service = () => app.diContainer.resolve('statementsService');
    app.get<{ Querystring: ListQuery }>(
      '/statements',
      { schema: { ...statementsQuery, ...routeDocs(D.list) }, preHandler: audRead(aud, VIEW) },
      async (req) => paginated(await service().list(callerOf(req), req.query)),
    );
    app.get<{ Params: { id: string } }>(
      '/statements/:id',
      { schema: { ...statementParams, ...routeDocs(D.detail) }, preHandler: audRead(aud, VIEW) },
      async (req) => ok(await service().panelDetail(callerOf(req), req.params.id)),
    );
    // Manual payouts: the driver's home warehouse pays (finance approved it before).
    app.get<{ Params: { id: string } }>(
      '/statements/:id/payee',
      { schema: { ...statementParams, ...routeDocs(D.payee) }, preHandler: audRead(aud, RELEASE) },
      async (req) => ok(await service().payee(callerOf(req), req.params.id)),
    );
    app.post<{
      Params: { id: string };
      Body: { reference: string; method: 'BANK_TRANSFER' | 'UPI'; paidOn: string; note?: string };
    }>(
      '/statements/:id/mark-paid',
      { schema: { ...markPaidBody, ...routeDocs(D.markPaid) }, preHandler: audWrite(aud, RELEASE) },
      async (req) => ok(await service().markPaid(callerOf(req), req.params.id, req.body)),
    );
    app.post<{ Params: { id: string }; Body: ReturnInput }>(
      '/statements/:id/payment-returned',
      {
        schema: { ...paymentReturnedBody, ...routeDocs(D.paymentReturned) },
        preHandler: audWrite(aud, RELEASE),
      },
      async (req) =>
        ok(
          await app.diContainer
            .resolve('paymentReturnsService')
            .report(callerOf(req), req.params.id, req.body),
        ),
    );
  };

/** Finance actions, admin panel only (GLOBAL). */
export const financeRoutes: FastifyPluginAsync = async (app) => {
  const service = () => app.diContainer.resolve('statementsService');
  app.post<{ Body: { statementIds: string[] } }>(
    '/statements/approve',
    { schema: { ...approveBody, ...routeDocs(F.approve) }, preHandler: globalWrite(APPROVE) },
    async (req) => ok(await service().approve(callerOf(req), req.body.statementIds)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/statements/:id/hold',
    { schema: { ...reasonBody, ...routeDocs(F.hold) }, preHandler: globalWrite(APPROVE) },
    async (req) => ok(await service().hold(callerOf(req), req.params.id, req.body.reason)),
  );
  app.post<{ Params: { id: string } }>(
    '/statements/:id/release',
    { schema: { ...statementParams, ...routeDocs(F.release) }, preHandler: globalWrite(APPROVE) },
    async (req) => ok(await service().release(callerOf(req), req.params.id)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/statements/:id/reject',
    { schema: { ...reasonBody, ...routeDocs(F.reject) }, preHandler: globalWrite(APPROVE) },
    async (req) => ok(await service().reject(callerOf(req), req.params.id, req.body.reason)),
  );
  app.post<{ Params: { id: string }; Body: { amountPaise: number; reason: string } }>(
    '/statements/:id/adjustments',
    { schema: { ...adjustBody, ...routeDocs(F.adjust) }, preHandler: globalWrite(APPROVE) },
    async (req) => ok(await service().adjust(callerOf(req), req.params.id, req.body)),
  );
  app.post<{ Params: { id: string } }>(
    '/statements/:id/retry-payout',
    { schema: { ...statementParams, ...routeDocs(F.retry) }, preHandler: globalWrite(APPROVE) },
    async (req) => ok(await service().retryPayout(callerOf(req), req.params.id)),
  );
  // Payments the bank sent back: reported by the payer, decided here by someone else.
  const returns = () => app.diContainer.resolve('paymentReturnsService');
  app.get<{ Querystring: { status?: string; cursor?: string; limit: number } }>(
    '/payment-returns',
    { schema: { ...paymentReturnsQuery, ...routeDocs(F.returns) }, preHandler: globalRead(VIEW) },
    async (req) => paginated(await returns().list(req.query)),
  );
  app.get<{ Params: { id: string } }>(
    '/payment-returns/:id',
    { schema: { ...statementParams, ...routeDocs(F.returnDetail) }, preHandler: globalRead(VIEW) },
    async (req) => ok(await returns().get(req.params.id)),
  );
  app.post<{ Params: { id: string }; Body: { note?: string } }>(
    '/payment-returns/:id/approve',
    {
      schema: { ...returnApproveBody, ...routeDocs(F.returnApprove) },
      preHandler: globalWrite(APPROVE),
    },
    async (req) => ok(await returns().approve(callerOf(req), req.params.id, req.body.note)),
  );
  app.post<{ Params: { id: string }; Body: { reason: string } }>(
    '/payment-returns/:id/reject',
    { schema: { ...reasonBody, ...routeDocs(F.returnReject) }, preHandler: globalWrite(APPROVE) },
    async (req) => ok(await returns().reject(callerOf(req), req.params.id, req.body.reason)),
  );
  app.patch<{ Params: { driverId: string }; Body: { tdsExempt: boolean; reason: string } }>(
    '/drivers/:driverId/tds',
    { schema: { ...tdsExemptBody, ...routeDocs(F.tdsExempt) }, preHandler: globalWrite(APPROVE) },
    async (req) => ok(await service().setTdsExempt(callerOf(req), req.params.driverId, req.body)),
  );
  app.get<{ Querystring: { month: string } }>(
    '/tds',
    { schema: { ...tdsReportQuery, ...routeDocs(F.tdsReport) }, preHandler: globalRead(VIEW) },
    async (req, reply) =>
      reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="tds-${req.query.month}.csv"`)
        .send(await service().tdsReport(req.query.month)),
  );
};
