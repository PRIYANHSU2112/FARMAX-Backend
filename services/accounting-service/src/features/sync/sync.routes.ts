import { internalAuth } from '@farmx/common/middleware';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { at, docOf, id } from '../../docs/shared.js';
import { admin, adminWrite, callerOf } from '../../middleware/guards.js';
import { EXPECTED_VERSION, ID, PAGE, REASON, idParams } from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import type { DraftInput } from './sync.drafts.js';
import type { IssueQuery } from './sync.repository.js';
import { SOURCES } from './sync.sources.js';
import type { MonthEndNode, MonthEndResult } from './sync.types.js';

const KEYS = SOURCES.map((s) => s.key);
export const ISSUE_KINDS = [
  'CLAIM',
  'POSTING',
  'DRAFT',
  'RATE',
  'SALE',
  'SOURCE',
  'PAYABLE',
  'GST',
  'GATEWAY',
  'BANK',
  'STOCK',
] as const;
const UUID = Joi.string().guid();

const V = {
  run: {
    body: Joi.object({
      source: Joi.string()
        .valid(...KEYS)
        .allow(null)
        .default(null),
    }).default({}),
  },
  issues: {
    querystring: Joi.object({
      ...PAGE,
      status: Joi.string().valid('OPEN', 'RESOLVED', 'CLOSED'),
      kind: Joi.string().valid(...ISSUE_KINDS),
      ownerId: ID,
    }),
  },
  assign: {
    ...idParams,
    body: Joi.object({ expectedVersion: EXPECTED_VERSION, ownerId: ID.allow(null).required() }),
  },
  close: {
    ...idParams,
    body: Joi.object({ expectedVersion: EXPECTED_VERSION, note: REASON.required() }),
  },
  monthEnd: { body: Joi.object({ warehouseId: ID }).default({}) },
  draft: {
    body: Joi.object({
      shipmentId: UUID.required(),
      shipmentNo: Joi.string().max(40).required(),
      orderId: UUID.required(),
      warehouseId: UUID.required(),
      invoiceNo: Joi.string().max(16).required(),
      lots: Joi.array()
        .max(1_000)
        .items(
          Joi.object({
            allocationId: UUID.required(),
            vendorId: UUID.required(),
            variantId: UUID.required(),
            batchId: UUID.required(),
            sku: Joi.string().allow(null).required(),
            qty: Joi.number().integer().min(1).required(),
            unitPricePaise: Joi.number().integer().min(0).required(),
            vendorDiscountPaise: Joi.number().integer().min(0).default(0),
            farmxDiscountPaise: Joi.number().integer().min(0).default(0),
            gstRate: Joi.string().allow(null).required(),
            atDispatch: Joi.boolean().required(),
          }),
        )
        .required(),
    }),
  },
};

const source = Joi.object({
  key: Joi.string(),
  name: Joi.string(),
  lastRunAt: at.allow(null),
  lastOkAt: at.allow(null).description('"Updated at" of this kind of record'),
  lastError: Joi.string().allow(null),
  late: Joi.boolean().description('not read for more than 3 hours'),
}).meta({ className: 'AccountingSource' });
const issue = Joi.object({
  id,
  kind: Joi.string().valid(...ISSUE_KINDS),
  refKey: Joi.string(),
  source: Joi.string().allow(null),
  subject: Joi.string(),
  detail: Joi.string(),
  attempts: Joi.number(),
  status: Joi.string().valid('OPEN', 'RESOLVED', 'CLOSED'),
  ownerId: id.allow(null).description('who takes care of it'),
  resolvedBy: id.allow(null),
  resolvedAt: at.allow(null),
  note: Joi.string().allow(null),
  version: Joi.number(),
  createdAt: at,
  updatedAt: at,
}).meta({ className: 'AccountingIssue' });
const monthEnd = Joi.array().items(
  Joi.object({
    warehouseId: id,
    warehouseName: Joi.string(),
    month: Joi.string().example('2026-12'),
    lastDay: Joi.boolean(),
    paused: Joi.boolean(),
    voiding: Joi.boolean(),
    cutoff: Joi.string().example('20:00'),
    shipments: Joi.array().items(
      Joi.object({
        id,
        shipmentNo: Joi.string(),
        orderId: id,
        warehouseId: id,
        invoiceDocNo: Joi.string(),
        invoiceIssuedAt: at,
        invoiceMonth: Joi.string().allow(null),
        late: Joi.boolean().description('its month is over'),
      }),
    ),
  }).meta({ className: 'AccountingMonthEnd' }),
);
const monthEndResult = Joi.object({
  voided: Joi.number(),
  failed: Joi.array().items(
    Joi.object({
      shipmentId: id,
      shipmentNo: Joi.string(),
      warehouseId: id,
      error: Joi.string(),
    }),
  ),
});

const D = {
  sources: docOf(
    'When each kind of record was last read',
    'The "Updated at" line of the Accounting pages. Records post within seconds of their event; every source is also read again each hour.',
    'accounting.view',
    Joi.array().items(source),
  ),
  run: docOf(
    'Read a source now',
    'Reads one source (or all) again and posts what is new. Safe to repeat: a record posts once.',
    'accounting.manage',
    Joi.object({ queued: Joi.boolean(), sources: Joi.array().items(source) }),
    { write: true, requestExample: { source: 'invoices' } },
  ),
  issues: docOf(
    'List what needs attention',
    'Records that would not post, shipments that cannot leave, products without a vendor rate, sources that are late. Newest first.',
    'accounting.view',
    issue,
    { paginated: true },
  ),
  counts: docOf(
    'Open items per kind',
    'For the badges and the Home page.',
    'accounting.view',
    Joi.object().pattern(Joi.string(), Joi.number()).example({ POSTING: 2, RATE: 5 }),
  ),
  retry: docOf(
    'Try to post a record again',
    'Only for `POSTING` items; the others clear by themselves once their cause is fixed.',
    'accounting.manage',
    issue,
    { write: true },
  ),
  assignees: docOf(
    'Who can take care of an item',
    'Active staff who may work on the books, for the choice on Needs attention.',
    'accounting.view',
    Joi.array().items(
      Joi.object({ id, fullName: Joi.string() }).meta({ className: 'AccountingAssignee' }),
    ),
  ),
  assign: docOf(
    'Say who takes care of an item',
    'One person per open item; `ownerId` null = nobody. They must be allowed to work on the books.',
    'accounting.manage',
    issue,
    { write: true },
  ),
  close: docOf(
    'Close an item with a note',
    'For something dealt with elsewhere. A record that did not post can never be closed this way. The item opens again if its facts change.',
    'accounting.manage',
    issue,
    {
      write: true,
      requestExample: { expectedVersion: 0, note: 'Rate agreed by phone, terms entered' },
    },
  ),
  monthEnd: docOf(
    'Invoiced shipments still in the warehouse',
    'On the last evening of a month their invoices are voided and issued again on the 1st. Shows what is left and what failed.',
    'accounting.view',
    monthEnd,
  ),
  monthEndRun: docOf(
    'Run the month-end job now',
    'Voids the invoices of shipments that have not left (last evening of the month only), per warehouse or for all.',
    'accounting.manage',
    monthEndResult,
    { write: true },
  ),
};

export const syncRoutes: FastifyPluginAsync = async (app) => {
  const view = admin('accounting.view');
  const manage = adminWrite('accounting.manage');

  app.get('/sources', { schema: routeDocs(D.sources), preHandler: view }, async (req) =>
    ok(await req.diScope.cradle.syncService.sources()),
  );
  app.post<{ Body: { source: string | null } }>(
    '/sources/run',
    { schema: { ...V.run, ...routeDocs(D.run) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'sync.run', 200, () =>
        req.diScope.cradle.syncService.runNow(callerOf(req), req.body.source),
      ),
  );
  app.get<{ Querystring: IssueQuery }>(
    '/issues',
    { schema: { ...V.issues, ...routeDocs(D.issues) }, preHandler: view },
    async (req) => paginated(await req.diScope.cradle.syncService.issues(req.query)),
  );
  app.get('/issues/counts', { schema: routeDocs(D.counts), preHandler: view }, async (req) =>
    ok(await req.diScope.cradle.syncService.openCounts()),
  );
  app.post<{ Params: { id: string } }>(
    '/issues/:id/retry',
    { schema: { ...idParams, ...routeDocs(D.retry) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'issue.retry', 200, () =>
        req.diScope.cradle.syncService.retryIssue(callerOf(req), req.params.id),
      ),
  );
  app.get('/issues/assignees', { schema: routeDocs(D.assignees), preHandler: view }, async (req) =>
    ok(
      (await req.diScope.cradle.syncService.assignees()).map(({ id: userId, fullName }) => ({
        id: userId,
        fullName,
      })),
    ),
  );
  app.post<{ Params: { id: string }; Body: { expectedVersion: number; ownerId: string | null } }>(
    '/issues/:id/assign',
    { schema: { ...V.assign, ...routeDocs(D.assign) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'issue.assign', 200, () =>
        req.diScope.cradle.syncService.assignIssue(callerOf(req), req.params.id, req.body),
      ),
  );
  app.post<{ Params: { id: string }; Body: { expectedVersion: number; note: string } }>(
    '/issues/:id/close',
    { schema: { ...V.close, ...routeDocs(D.close) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'issue.close', 200, () =>
        req.diScope.cradle.syncService.closeIssue(callerOf(req), req.params.id, req.body),
      ),
  );
  app.get('/month-end', { schema: routeDocs(D.monthEnd), preHandler: view }, async (req) =>
    ok(
      await req.diScope.cradle.upstreams.get<MonthEndNode[]>(
        'warehouse',
        '/internal/wms/accounting/month-end',
      ),
    ),
  );
  app.post<{ Body: { warehouseId?: string } }>(
    '/month-end/run',
    { schema: { ...V.monthEnd, ...routeDocs(D.monthEndRun) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'month-end.run', 200, () =>
        req.diScope.cradle.upstreams.post<MonthEndResult>(
          'warehouse',
          '/internal/wms/accounting/month-end/run',
          req.body,
        ),
      ),
  );
};

/** warehouse-service asks for the draft of a shipment (service token, never through the gateway). */
export const syncInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  app.post<{ Body: DraftInput }>(
    '/drafts',
    { schema: { ...V.draft, hide: true }, onRequest: [internalAuth(token)], bodyLimit: 2_097_152 },
    async (req) => ok(await req.diScope.cradle.syncDrafts.draft(req.body)),
  );
};
