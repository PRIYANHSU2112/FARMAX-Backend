import { type FeedQuery, feedPage, feedPosition, feedQuery } from '@farmx/common/feeds';
import { internalAuth } from '@farmx/common/middleware';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import {
  admin,
  adminWrite,
  callerOf,
  vendor,
  vendorCallerOf,
  vendorWrite,
} from '../../middleware/guards.js';
import { requireIdempotencyKey, sendIdempotent } from '../../middleware/idempotency.js';
import { plain } from '../../shared/helpers.js';
import type { DeductionInput } from './settlement.deductions.js';
import {
  SETTLEMENT_DOCS as D,
  SETTLEMENT_INVOICE_DOCS as ID,
  SETTLEMENT_VENDOR_DOCS as VD,
} from './settlement.docs.js';
import type { InvoiceInput } from './settlement.invoices.js';
import type { QuoteLot } from './settlement.payables.js';
import type { PayeeInput } from './settlement.payees.js';
import type { Page } from './settlement.repository.js';
import type { ReturnInput } from './settlement.returns.js';
import type { TermInput, TermPatch } from './settlement.terms.js';
import * as V from './settlement.validation.js';

interface Id {
  Params: { id: string };
}
interface Decide {
  expectedVersion: number;
  note?: string | null;
}
interface Q<T> {
  Querystring: Page & T;
}

const money = (permission: string) => [...adminWrite(permission), requireIdempotencyKey];
const r = (req: FastifyRequest) => req.diScope.cradle;

const sendFile = (reply: FastifyReply, f: { name: string; mime: string; body: Buffer }) =>
  reply
    .header('content-type', f.mime)
    .header('content-disposition', `attachment; filename="${f.name.replaceAll('"', '')}"`)
    .header('cache-control', 'private, no-store')
    .send(f.body);

/** Mounted at `/admin/settlements` (gateway `/v1/admin/settlements`): W19.04/.05/.07/.08 + terms, payees, KPIs. */
export const settlementRoutes: FastifyPluginAsync = async (app) => {
  const view = admin('settlements.view');

  app.get('/kpis', { schema: routeDocs(D.kpis), preHandler: view }, async (req) =>
    ok(await r(req).settlementPayees.kpis()),
  );
  app.get<{ Querystring: StatsRange }>(
    '/metrics',
    { schema: { querystring: statsQuery(), ...routeDocs(D.metrics) }, preHandler: view },
    async (req) => ok(await r(req).settlementMetrics.payouts(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/metrics/reversals',
    {
      schema: { querystring: statsQuery(), ...routeDocs(D.reversalMetrics) },
      preHandler: admin('settlements.reverse'),
    },
    async (req) => ok(await r(req).settlementMetrics.reversals(req.query)),
  );
  app.get<Id>(
    '/history/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.history) }, preHandler: view },
    async (req) => ok(await r(req).auditService.history(req.params.id)),
  );

  app.get<Q<{ vendorId?: string }>>(
    '/positions',
    { schema: { ...V.positionsSchema, ...routeDocs(D.positions) }, preHandler: view },
    async (req) => paginated(await r(req).settlementBills.positions(req.query)),
  );

  // ── D-84 daily bills ──
  app.get<Q<{ vendorId?: string; status?: string; kind?: string; from?: string; to?: string }>>(
    '/bills',
    { schema: { ...V.listBillsSchema, ...routeDocs(D.listBills) }, preHandler: view },
    async (req) => paginated(await r(req).settlementBills.list(req.query)),
  );
  app.get<Id>(
    '/bills/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.getBill) }, preHandler: view },
    async (req) => ok(await r(req).settlementBills.get(req.params.id)),
  );
  app.post<Id & { Body: Omit<InvoiceInput, 'billIds'> }>(
    '/bills/:id/invoice',
    {
      schema: { ...V.enterInvoiceSchema, ...routeDocs(ID.enter) },
      preHandler: money('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'bill.invoice', 201, () =>
        r(req).settlementInvoices.enterForVendor(callerOf(req), req.params.id, req.body),
      ),
  );

  // ── terms ──
  app.get<Q<{ vendorId?: string; status?: string }>>(
    '/terms',
    { schema: { ...V.listTermsSchema, ...routeDocs(D.listTerms) }, preHandler: view },
    async (req) => paginated(await r(req).settlementTerms.list(req.query)),
  );
  app.get<Id>(
    '/terms/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.getTerm) }, preHandler: view },
    async (req) => ok(await r(req).settlementTerms.get(req.params.id)),
  );
  app.post<{ Body: TermInput }>(
    '/terms',
    {
      schema: { ...V.createTermSchema, ...routeDocs(D.createTerm) },
      preHandler: adminWrite('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'term.create', 201, () =>
        r(req).settlementTerms.create(callerOf(req), req.body),
      ),
  );
  app.patch<Id & { Body: TermPatch }>(
    '/terms/:id',
    {
      schema: { ...V.patchTermSchema, ...routeDocs(D.patchTerm) },
      preHandler: adminWrite('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'term.patch', 200, () =>
        r(req).settlementTerms.patch(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/terms/:id/submit',
    {
      schema: { ...V.decideSchema, ...routeDocs(D.submitTerm) },
      preHandler: adminWrite('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'term.submit', 200, () =>
        r(req).settlementTerms.submit(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/terms/:id/approve',
    {
      schema: { ...V.decideSchema, ...routeDocs(D.approveTerm) },
      preHandler: adminWrite('settlements.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'term.approve', 200, () =>
        r(req).settlementTerms.approve(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/terms/:id/reject',
    {
      schema: { ...V.decideWithReasonSchema, ...routeDocs(D.rejectTerm) },
      preHandler: adminWrite('settlements.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'term.reject', 200, () =>
        r(req).settlementTerms.reject(callerOf(req), req.params.id, req.body),
      ),
  );

  // ── payables ──
  app.get<Q<{ vendorId?: string; status?: string; kind?: string; runId?: string; due?: boolean }>>(
    '/payables',
    { schema: { ...V.listPayablesSchema, ...routeDocs(D.listPayables) }, preHandler: view },
    async (req) => paginated(await r(req).settlementPayables.list(req.query)),
  );
  app.get<Id>(
    '/payables/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.getPayable) }, preHandler: view },
    async (req) => ok(await r(req).settlementPayables.get(req.params.id)),
  );
  app.post<Id & { Body: { expectedVersion: number; reason: string } }>(
    '/payables/:id/hold',
    {
      schema: { ...V.holdPayableSchema, ...routeDocs(D.holdPayable) },
      preHandler: adminWrite('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'payable.hold', 200, () =>
        r(req).settlementPayables.hold(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: { expectedVersion: number; reason: string; unitPricePaise?: number } }>(
    '/payables/:id/release',
    {
      schema: { ...V.releasePayableSchema, ...routeDocs(D.releasePayable) },
      preHandler: money('settlements.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'payable.release', 200, () =>
        r(req).settlementPayables.release(callerOf(req), req.params.id, req.body),
      ),
  );

  // ── deductions ──
  app.get<Q<{ vendorId?: string; status?: string; kind?: string; runId?: string }>>(
    '/deductions',
    { schema: { ...V.listDeductionsSchema, ...routeDocs(D.listDeductions) }, preHandler: view },
    async (req) => paginated(await r(req).settlementDeductions.list(req.query)),
  );
  app.get<Id>(
    '/deductions/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.getDeduction) }, preHandler: view },
    async (req) => ok(await r(req).settlementDeductions.get(req.params.id)),
  );
  app.post<{ Body: DeductionInput }>(
    '/deductions',
    {
      schema: { ...V.createDeductionSchema, ...routeDocs(D.createDeduction) },
      preHandler: money('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'deduction.create', 201, () =>
        r(req).settlementDeductions.create(callerOf(req), req.body),
      ),
  );
  for (const [action, perm, schema, docs] of [
    ['submit', 'settlements.manage', V.decideSchema, D.submitDeduction],
    ['approve', 'settlements.approve', V.decideSchema, D.approveDeduction],
    ['reject', 'settlements.approve', V.decideWithReasonSchema, D.rejectDeduction],
    ['cancel', 'settlements.manage', V.decideWithReasonSchema, D.cancelDeduction],
  ] as const)
    app.post<Id & { Body: Decide }>(
      `/deductions/:id/${action}`,
      { schema: { ...schema, ...routeDocs(docs) }, preHandler: money(perm) },
      (req, reply) =>
        sendIdempotent(req, reply, `deduction.${action}`, 200, () =>
          r(req).settlementDeductions[action](callerOf(req), req.params.id, req.body),
        ),
    );

  // ── runs ──
  app.get<Q<{ vendorId?: string; status?: string; from?: string; to?: string }>>(
    '/runs',
    { schema: { ...V.listRunsSchema, ...routeDocs(D.listRuns) }, preHandler: view },
    async (req) => paginated(await r(req).settlementRuns.list(req.query)),
  );
  app.get<Id>(
    '/runs/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.getRun) }, preHandler: view },
    async (req) => ok(await r(req).settlementRuns.get(req.params.id)),
  );
  app.post<{ Body: { day?: string; vendorId?: string } }>(
    '/runs/generate',
    {
      schema: { ...V.generateRunsSchema, ...routeDocs(D.generateRuns) },
      preHandler: money('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'run.generate', 200, () =>
        r(req).settlementRuns.generate(callerOf(req), req.body),
      ),
  );
  app.post<{ Body: { ids: string[]; note?: string | null } }>(
    '/runs/approve',
    {
      schema: { ...V.approveRunsSchema, ...routeDocs(D.approveRuns) },
      preHandler: money('settlements.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'run.approve-many', 200, () =>
        r(req).settlementRuns.approveMany(callerOf(req), req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/runs/:id/submit',
    {
      schema: { ...V.decideSchema, ...routeDocs(D.submitRun) },
      preHandler: money('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'run.submit', 200, () =>
        r(req).settlementRuns.submit(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/runs/:id/approve',
    {
      schema: { ...V.decideSchema, ...routeDocs(D.approveRun) },
      preHandler: money('settlements.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'run.approve', 200, () =>
        r(req).settlementRuns.approve(callerOf(req), req.params.id, req.body),
      ),
  );
  for (const [action, docs] of [
    ['reject', D.rejectRun],
    ['hold', D.holdRun],
    ['release', D.releaseRun],
  ] as const)
    app.post<Id & { Body: Decide & { note: string } }>(
      `/runs/:id/${action}`,
      {
        schema: { ...V.decideWithReasonSchema, ...routeDocs(docs) },
        preHandler: money('settlements.approve'),
      },
      (req, reply) =>
        sendIdempotent(req, reply, `run.${action}`, 200, () =>
          r(req).settlementRuns[action](callerOf(req), req.params.id, req.body),
        ),
    );
  app.post<
    Id & {
      Body: { expectedVersion: number; utr: string; paidAt: string; proofReceipt?: string | null };
    }
  >(
    '/runs/:id/mark-paid',
    {
      schema: { ...V.markPaidSchema, ...routeDocs(D.markPaid) },
      preHandler: money('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'run.mark-paid', 200, () =>
        r(req).settlementRuns.markPaid(callerOf(req), req.params.id, req.body),
      ),
  );
  app.get<Id>(
    '/runs/:id/payee',
    {
      schema: { ...V.idSchema, ...routeDocs(D.runPayee) },
      preHandler: admin('settlements.manage'),
    },
    async (req, reply) => {
      void reply.header('cache-control', 'no-store');
      return ok(await r(req).settlementPayees.forRun(callerOf(req), req.params.id));
    },
  );
  app.get<Id>(
    '/payments/:id/file',
    { schema: { ...V.idSchema, ...routeDocs(D.paymentFile) }, preHandler: view },
    async (req, reply) => sendFile(reply, await r(req).settlementRuns.paymentProof(req.params.id)),
  );

  // ── D-84 returned payments ──
  app.post<Id & { Body: ReturnInput }>(
    '/runs/:id/payment-returned',
    {
      schema: { ...V.raiseReturnSchema, ...routeDocs(D.raiseReturn) },
      preHandler: money('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'payment-return.raise', 201, () =>
        r(req).settlementReturns.raise(callerOf(req), req.params.id, req.body),
      ),
  );
  app.get<Q<{ status?: string; vendorId?: string; runId?: string }>>(
    '/payment-returns',
    { schema: { ...V.listReturnsSchema, ...routeDocs(D.listReturns) }, preHandler: view },
    async (req) => paginated(await r(req).settlementReturns.list(req.query)),
  );
  app.get<Id>(
    '/payment-returns/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.getReturn) }, preHandler: view },
    async (req) => ok(await r(req).settlementReturns.get(req.params.id)),
  );
  app.get<Id>(
    '/payment-returns/:id/file',
    { schema: { ...V.idSchema, ...routeDocs(D.returnFile) }, preHandler: view },
    async (req, reply) => sendFile(reply, await r(req).settlementReturns.file(req.params.id)),
  );
  app.post<Id & { Body: Decide }>(
    '/payment-returns/:id/approve',
    {
      schema: { ...V.decideSchema, ...routeDocs(D.approveReturn) },
      preHandler: money('settlements.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'payment-return.approve', 200, () =>
        r(req).settlementReturns.approve(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/payment-returns/:id/reject',
    {
      schema: { ...V.decideWithReasonSchema, ...routeDocs(D.rejectReturn) },
      preHandler: money('settlements.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'payment-return.reject', 200, () =>
        r(req).settlementReturns.reject(callerOf(req), req.params.id, req.body),
      ),
  );

  // ── reversals ──
  app.get<Q<{ status?: string; runId?: string }>>(
    '/reversals',
    { schema: { ...V.listReversalsSchema, ...routeDocs(D.listReversals) }, preHandler: view },
    async (req) => paginated(await r(req).settlementRuns.reversals(req.query)),
  );
  app.get<Id>(
    '/reversals/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.getReversal) }, preHandler: view },
    async (req) => ok(await r(req).settlementRuns.reversal(req.params.id)),
  );
  app.post<{ Body: { runId: string; amountPaise: number; reason: string } }>(
    '/reversals',
    {
      schema: { ...V.raiseReversalSchema, ...routeDocs(D.raiseReversal) },
      preHandler: money('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'reversal.raise', 201, () =>
        r(req).settlementRuns.raiseReversal(callerOf(req), req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/reversals/:id/approve',
    {
      schema: { ...V.decideSchema, ...routeDocs(D.approveReversal) },
      preHandler: money('settlements.reverse'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'reversal.approve', 200, () =>
        r(req).settlementRuns.approveReversal(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: Decide }>(
    '/reversals/:id/reject',
    {
      schema: { ...V.decideWithReasonSchema, ...routeDocs(D.rejectReversal) },
      preHandler: money('settlements.reverse'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'reversal.reject', 200, () =>
        r(req).settlementRuns.rejectReversal(callerOf(req), req.params.id, req.body),
      ),
  );

  // ── statements ──
  app.get<Q<{ vendorId?: string }>>(
    '/statements',
    { schema: { ...V.listStatementsSchema, ...routeDocs(D.listStatements) }, preHandler: view },
    async (req) => paginated(await r(req).settlementStatements.list(req.query)),
  );
  app.get<Id>(
    '/statements/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.getStatement) }, preHandler: view },
    async (req) => ok(await r(req).settlementStatements.get(req.params.id)),
  );
  app.post<{ Body: { vendorId: string; from: string; to: string } }>(
    '/statements',
    {
      schema: { ...V.createStatementSchema, ...routeDocs(D.createStatement) },
      preHandler: adminWrite('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'statement.create', 201, () =>
        r(req).settlementStatements.create(callerOf(req), req.body),
      ),
  );
  app.get<Id>(
    '/statements/:id/pdf',
    {
      schema: { ...V.idSchema, ...routeDocs(D.statementPdf) },
      preHandler: admin('settlements.export'),
    },
    async (req, reply) => {
      const f = await r(req).settlementStatements.pdf(req.params.id);
      return reply
        .header('content-type', 'application/pdf')
        .header('content-disposition', `attachment; filename="${f.name}"`)
        .send(f.body);
    },
  );
  app.get<Id>(
    '/statements/:id/export.csv',
    {
      schema: { ...V.idSchema, ...routeDocs(D.statementCsv) },
      preHandler: admin('settlements.export'),
    },
    async (req, reply) => {
      const f = await r(req).settlementStatements.csv(req.params.id);
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${f.name}"`)
        .send(f.body);
    },
  );

  // ── payees ──
  app.get<{ Params: { vendorId: string } }>(
    '/payees/:vendorId',
    { schema: { ...V.vendorParams, ...routeDocs(D.getPayee) }, preHandler: view },
    async (req) => ok(await r(req).settlementPayees.get(req.params.vendorId)),
  );
  app.put<{ Params: { vendorId: string }; Body: PayeeInput }>(
    '/payees/:vendorId',
    {
      schema: { ...V.putPayeeSchema, ...routeDocs(D.putPayee) },
      preHandler: adminWrite('settlements.manage'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'payee.put', 200, () =>
        r(req).settlementPayees.request(callerOf(req), req.params.vendorId, req.body),
      ),
  );
  app.get<Q<{ status?: string; vendorId?: string }>>(
    '/payee-changes',
    {
      schema: { ...V.listPayeeChangesSchema, ...routeDocs(D.listPayeeChanges) },
      preHandler: view,
    },
    async (req) => paginated(await r(req).settlementPayees.changes(req.query)),
  );
  app.get<Id>(
    '/payee-changes/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.getPayeeChange) }, preHandler: view },
    async (req) => ok(await r(req).settlementPayees.change(req.params.id)),
  );
  app.get<Id>(
    '/payee-changes/:id/file',
    { schema: { ...V.idSchema, ...routeDocs(D.payeeChangeFile) }, preHandler: view },
    async (req, reply) => sendFile(reply, await r(req).settlementPayees.changeFile(req.params.id)),
  );
  app.post<Id & { Body: { expectedVersion: number; note: string } }>(
    '/payee-changes/:id/approve',
    {
      schema: { ...V.approvePayeeChangeSchema, ...routeDocs(D.approvePayeeChange) },
      preHandler: money('settlements.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'payee-change.approve', 200, () =>
        r(req).settlementPayees.approve(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<Id & { Body: { expectedVersion: number; note: string } }>(
    '/payee-changes/:id/reject',
    {
      schema: { ...V.decideWithReasonSchema, ...routeDocs(D.rejectPayeeChange) },
      preHandler: money('settlements.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'payee-change.reject', 200, () =>
        r(req).settlementPayees.reject(callerOf(req), req.params.id, req.body),
      ),
  );
};

/**
 * Mounted at `/internal/settlements` (never routed by the gateway; service token, not in Swagger).
 * warehouse-service reads FarmX-borne SOR / JIT loss (LOSS payables) for D-76 K5 #50.
 */
export const settlementInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.get<{ Querystring: { from: Date; to: Date } }>(
    '/loss-totals',
    {
      schema: { ...V.lossTotalsSchema, hide: true },
      onRequest: [internalAuth(token)],
      logLevel: 'warn',
    },
    async (req) => ok(await r(req).settlementPayables.lossTotals(req.query.from, req.query.to)),
  );
  // D-84 accounting-service: price the lots of a shipment before it leaves; priced payables in change order.
  app.post<{ Body: { lots: QuoteLot[] } }>(
    '/quotes',
    { schema: { ...V.quoteSchema, hide: true }, onRequest: [internalAuth(token)] },
    async (req) => ok(await r(req).settlementPayables.quote(req.body.lots)),
  );
  // The rate in force per vendor × product (null = none: the goods cannot be sold).
  app.post<{ Body: { pairs: { vendorId: string; variantId: string }[] } }>(
    '/terms/of',
    {
      schema: { ...V.termsOfSchema, hide: true },
      onRequest: [internalAuth(token)],
      logLevel: 'warn',
    },
    async (req) => ok(await r(req).settlementRepository.termsOf(req.body.pairs)),
  );
  app.get<{ Querystring: FeedQuery }>(
    '/accounting/payables',
    {
      schema: { querystring: feedQuery, hide: true },
      onRequest: [internalAuth(token)],
      logLevel: 'warn',
    },
    async (req) =>
      ok(
        feedPage(
          await r(req).settlementRepository.accounting(
            feedPosition(req.query.after),
            req.query.limit,
          ),
        ),
      ),
  );
  for (const [name, read] of [
    ['bills', 'billFeed'],
    ['runs', 'runFeed'],
    ['deductions', 'deductionFeed'],
  ] as const)
    app.get<{ Querystring: FeedQuery }>(
      `/accounting/${name}`,
      {
        schema: { querystring: feedQuery, hide: true },
        onRequest: [internalAuth(token)],
        logLevel: 'warn',
      },
      async (req) =>
        ok(
          feedPage(
            await r(req).settlementBillsRepository[read](
              feedPosition(req.query.after),
              req.query.limit,
            ),
          ),
        ),
    );
  app.get<Id>(
    '/accounting/bills/:id/file',
    { schema: { ...V.idSchema, hide: true }, onRequest: [internalAuth(token)] },
    async (req) => ok(await r(req).settlementInvoices.ofBill(req.params.id)),
  );
  app.get<{ Querystring: { sourceId?: string; id?: string; titleEventId?: string } }>(
    '/accounting/bill-of',
    { schema: { ...V.billOfSchema, hide: true }, onRequest: [internalAuth(token)] },
    async (req) => ok(await r(req).settlementBillsRepository.billOf(req.query)),
  );
  app.get(
    '/accounting/balances',
    { schema: { hide: true }, onRequest: [internalAuth(token)], logLevel: 'warn' },
    async (req) => ok((await r(req).settlementBillsRepository.balances()).map(plain)),
  );
  app.get<{ Querystring: { before: Date } }>(
    '/accounting/unpaid-since',
    { schema: { ...V.unpaidSinceSchema, hide: true }, onRequest: [internalAuth(token)] },
    async (req) =>
      ok((await r(req).settlementBillsRepository.unpaidSince(req.query.before)).map(plain)),
  );
  // D-79 P7: warehouse-service vendor consignment view (settled ⊂ sold per batch).
  app.post<{ Body: { vendorId: string; batchIds: string[] } }>(
    '/settled-units',
    {
      schema: { ...V.settledUnitsSchema, hide: true },
      onRequest: [internalAuth(token)],
      logLevel: 'warn',
    },
    async (req) =>
      ok(await r(req).settlementPayables.settledUnits(req.body.vendorId, req.body.batchIds)),
  );
};

// ── D-79 vendor portal (#79–#86): one vendor's own money, read-only except the invoice upload ──

/** Mounted at `/vendor/settlements` (gateway `/v1/vendor/settlements`). */
export const settlementVendorRoutes: FastifyPluginAsync = async (app) => {
  const view = vendor('vendor_finance.view');
  const me = (req: FastifyRequest) => vendorCallerOf(req).vendorId;
  app.get('/summary', { schema: routeDocs(VD.summary), preHandler: view }, async (req) =>
    ok(await r(req).settlementVendor.summary(me(req))),
  );
  app.get<Q<{ status?: string; from?: string; to?: string }>>(
    '/payout-runs',
    { schema: { ...V.vendorRunsSchema, ...routeDocs(VD.runs) }, preHandler: view },
    async (req) => paginated(await r(req).settlementVendor.runs(me(req), req.query)),
  );
  app.get<Id>(
    '/payout-runs/:id',
    { schema: { ...V.idSchema, ...routeDocs(VD.run) }, preHandler: view },
    async (req) => ok(await r(req).settlementVendor.run(me(req), req.params.id)),
  );
  app.get<{ Querystring: { month: string } }>(
    '/statement',
    { schema: { ...V.vendorMonthSchema, ...routeDocs(VD.statement) }, preHandler: view },
    async (req) => ok(await r(req).settlementVendor.statement(me(req), req.query.month)),
  );
  app.get<{ Querystring: { month: string } }>(
    '/deductions',
    { schema: { ...V.vendorMonthSchema, ...routeDocs(VD.deductions) }, preHandler: view },
    async (req) => ok(await r(req).settlementVendor.deductions(me(req), req.query.month)),
  );
  app.get<Q<{ status?: string; kind?: string; from?: string; to?: string }>>(
    '/bills',
    { schema: { ...V.vendorBillsSchema, ...routeDocs(VD.bills) }, preHandler: view },
    async (req) => paginated(await r(req).settlementBills.vendorList(me(req), req.query)),
  );
  app.get<Id>(
    '/bills/:id',
    { schema: { ...V.idSchema, ...routeDocs(VD.bill) }, preHandler: view },
    async (req) => ok(await r(req).settlementBills.vendorGet(me(req), req.params.id)),
  );
  app.get<Q<object>>(
    '/invoices',
    { schema: { ...V.vendorPageSchema, ...routeDocs(VD.invoices) }, preHandler: view },
    async (req) => paginated(await r(req).settlementInvoices.vendorList(me(req), req.query)),
  );
  app.post<{ Body: InvoiceInput }>(
    '/invoices',
    {
      schema: { ...V.uploadInvoiceSchema, ...routeDocs(VD.uploadInvoice) },
      preHandler: [...vendorWrite('vendor_finance.manage'), requireIdempotencyKey],
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'vendor.invoice.upload', 201, () =>
        r(req).settlementInvoices.upload(vendorCallerOf(req), req.body),
      ),
  );
  app.get<Id>(
    '/documents/:id',
    { schema: { ...V.documentParams, ...routeDocs(VD.document) }, preHandler: view },
    async (req, reply) =>
      sendFile(reply, await r(req).settlementVendor.document(me(req), req.params.id)),
  );
};

/** Mounted at `/admin/settlements/invoices`: vendor tax invoices, with the ones that do not match. */
export const settlementInvoiceRoutes: FastifyPluginAsync = async (app) => {
  const view = admin('settlements.view');
  app.get<Q<{ status?: string; vendorId?: string }>>(
    '/',
    { schema: { ...V.listInvoicesSchema, ...routeDocs(ID.list) }, preHandler: view },
    async (req) => paginated(await r(req).settlementInvoices.list(req.query)),
  );
  app.get<Id>(
    '/:id',
    { schema: { ...V.idSchema, ...routeDocs(ID.get) }, preHandler: view },
    async (req) => ok(await r(req).settlementInvoices.get(req.params.id)),
  );
  app.get<Id>(
    '/:id/file',
    { schema: { ...V.idSchema, ...routeDocs(ID.file) }, preHandler: view },
    async (req, reply) => sendFile(reply, await r(req).settlementInvoices.file(req.params.id)),
  );
  app.post<Id & { Body: { expectedVersion: number; note: string; accept: boolean } }>(
    '/:id/resolve',
    {
      schema: { ...V.resolveInvoiceSchema, ...routeDocs(ID.resolve) },
      preHandler: money('settlements.approve'),
    },
    (req, reply) =>
      sendIdempotent(req, reply, 'invoice.resolve', 200, () =>
        r(req).settlementInvoices.resolve(callerOf(req), req.params.id, req.body),
      ),
  );
};
