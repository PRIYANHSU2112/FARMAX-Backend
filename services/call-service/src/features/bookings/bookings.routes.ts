import { internalAuth } from '@farmx/common/middleware';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { admin, adminWrite, customerRead, rateLimit, requireCustomer, vendorCallerOf, vendorRead, vendorWrite } from '../../middleware/guards.js';
import { idParams } from '../../middleware/http.js';
import { requireIdempotencyKey, sendIdempotent } from '../../middleware/idempotency.js';
import { actorOf } from '../audit/index.js';
import { BOOKING_DOCS as D } from './bookings.docs.js';
import type { Disposition } from './bookings.rules.js';
import type { ConfirmInput, HoldInput, SlotQueryInput } from './bookings.service.js';
import {
  assignBody,
  assistedBody,
  availabilityBody,
  confirmBody,
  decideBody,
  deskDisputesQuery,
  deskLeadsQuery,
  deskReassignBody,
  digestBody,
  disputeBody,
  disputesQuery,
  dispositionBody,
  exportQuery,
  funnelQuery,
  holdBody,
  leadsQuery,
  leaveBody,
  onDutyBody,
  otpConfirmBody,
  pageQuery,
  rangeQuery,
  slotsQuery,
  weekQuery,
} from './bookings.validation.js';

interface Id { Params: { id: string } }
interface Page { cursor?: string; limit: number }
const bookings = (req: FastifyRequest) => req.diScope.resolve('bookingsService');
const leads = (req: FastifyRequest) => req.diScope.resolve('leadsService');
const customer = (req: FastifyRequest) => {
  if (req.user === null) throw new Error('route is missing requireCustomer');
  return req.user;
};
const customerWrite = [requireCustomer, rateLimit('customer-write', 20, 60)];
const listOf = <T>(r: { items: T[]; nextCursor: string | null }, limit: number) => paginated({ items: r.items, nextCursor: r.nextCursor, limit });

/** Customer Schedule a Call (`/calls/...`) + the FarmX Sales Lead Desk (`/calls/admin/...`). */
export const bookingsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: SlotQueryInput }>('/availability/slots', { schema: { querystring: slotsQuery, ...routeDocs(D.slots) }, preHandler: customerRead }, async (req) =>
    ok(await bookings(req).slots(customer(req), req.query)),
  );
  app.post<{ Body: HoldInput }>('/holds', { schema: { body: holdBody, ...routeDocs(D.hold) }, preHandler: customerWrite }, async (req, reply) =>
    reply.status(201).send(ok(await bookings(req).hold(customer(req), req.body))),
  );
  app.delete<Id>('/holds/:id', { schema: { ...idParams, ...routeDocs(D.release) }, preHandler: customerWrite }, async (req) => ok(await bookings(req).release(customer(req), req.params.id)));
  app.post<{ Body: ConfirmInput }>('/bookings', { schema: { body: confirmBody, ...routeDocs(D.confirm) }, preHandler: customerWrite }, async (req, reply) =>
    reply.status(201).send(ok(await bookings(req).confirm(customer(req), req.body))),
  );
  app.get<{ Querystring: Page }>('/bookings', { schema: { querystring: pageQuery, ...routeDocs(D.mine) }, preHandler: customerRead }, async (req) =>
    listOf(await bookings(req).mine(customer(req), req.query), req.query.limit),
  );
  app.get<Id>('/bookings/:id', { schema: { ...idParams, ...routeDocs(D.one) }, preHandler: customerRead }, async (req) => ok(await bookings(req).one(customer(req), req.params.id)));

  // ── FarmX Sales Lead Desk ──
  app.get<{ Querystring: Parameters<ReturnType<typeof leads>['adminLeads']>[0] }>(
    '/admin/leads',
    { schema: { querystring: deskLeadsQuery, ...routeDocs(D.deskLeads) }, preHandler: admin('leads.view') },
    async (req) => listOf(await leads(req).adminLeads(req.query), req.query.limit),
  );
  app.get<Id>('/admin/leads/:id', { schema: { ...idParams, ...routeDocs(D.deskLead) }, preHandler: admin('leads.view') }, async (req) => ok(await leads(req).adminLead(req.params.id)));
  app.post<Id & { Body: { repId: string; reason: string } }>(
    '/admin/leads/:id/reassign',
    { schema: { ...idParams, body: deskReassignBody, ...routeDocs(D.deskReassign) }, preHandler: adminWrite('leads.manage') },
    async (req) => ok(await leads(req).adminReassign(staffOf(req), req.params.id, req.body)),
  );
  app.get<{ Querystring: { status?: string; vendorId?: string } & Page }>(
    '/admin/lead-disputes',
    { schema: { querystring: deskDisputesQuery, ...routeDocs(D.deskDisputes) }, preHandler: admin('leads.view') },
    async (req) => listOf(await leads(req).adminDisputes(req.query), req.query.limit),
  );
  app.post<Id>('/admin/lead-disputes/:id/review', { schema: { ...idParams, ...routeDocs(D.reviewDispute) }, preHandler: adminWrite('leads.manage') }, async (req) =>
    ok(await leads(req).reviewDispute(staffOf(req), req.params.id)),
  );
  app.post<Id & { Body: { decision: 'ACCEPTED' | 'REJECTED'; reason: string } }>(
    '/admin/lead-disputes/:id/decide',
    { schema: { ...idParams, body: decideBody, ...routeDocs(D.decideDispute) }, preHandler: adminWrite('leads.manage') },
    async (req) => ok(await leads(req).decideDispute(staffOf(req), req.params.id, req.body)),
  );
  app.get('/admin/sla-board', { schema: { ...routeDocs(D.slaBoard) }, preHandler: admin('leads.view') }, async (req) => ok(await leads(req).slaBoard()));
};

const staffOf = (req: FastifyRequest) => {
  const a = actorOf(req);
  return { userId: a.userId ?? '', ip: a.ip ?? '', requestId: a.requestId ?? req.id };
};

/** Vendor portal (`/vendor/reps|leads|assisted-orders`, gateway `/v1/vendor/...`). */
export const vendorLeadsRoutes: FastifyPluginAsync = async (app) => {
  // ── reps #117–#119 ──
  app.get<{ Querystring: { weekStart: string; repId?: string } }>(
    '/reps/availability',
    { schema: { querystring: weekQuery, ...routeDocs(D.week) }, preHandler: vendorRead('vendor_leads.view') },
    async (req) => ok(await leads(req).week(vendorCallerOf(req), req.query)),
  );
  app.put<Id & { Body: Parameters<ReturnType<typeof leads>['setAvailability']>[2] }>(
    '/reps/:id/availability',
    { schema: { ...idParams, body: availabilityBody, ...routeDocs(D.setAvailability) }, preHandler: vendorWrite('vendor_leads.manage') },
    async (req) => ok(await leads(req).setAvailability(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.post<Id & { Body: { from: string; to: string; reason?: string } }>(
    '/reps/:id/leave',
    { schema: { ...idParams, body: leaveBody, ...routeDocs(D.leave) }, preHandler: [...vendorWrite('vendor_leads.manage'), requireIdempotencyKey] },
    async (req, reply) => sendIdempotent(req, reply, 'vendor.rep-leave', 200, () => leads(req).leave(vendorCallerOf(req), req.params.id, req.body)),
  );

  // ── leads #184–#199 (static paths before /leads/:id) ──
  app.get<{ Querystring: Parameters<ReturnType<typeof leads>['leads']>[1] }>(
    '/leads',
    { schema: { querystring: leadsQuery, ...routeDocs(D.leads) }, preHandler: vendorRead('vendor_leads.view') },
    async (req) => listOf(await leads(req).leads(vendorCallerOf(req), req.query), req.query.limit),
  );
  app.get<{ Querystring: { month: string; repId?: string; territory?: string; productId?: string } }>(
    '/leads/funnel',
    { schema: { querystring: funnelQuery, ...routeDocs(D.funnel) }, preHandler: vendorRead('vendor_leads.view') },
    async (req) => ok(await leads(req).funnel(vendorCallerOf(req), req.query)),
  );
  app.get<{ Querystring: { date: string; format: 'CSV' | 'PDF' } }>(
    '/leads/export',
    { schema: { querystring: exportQuery, ...routeDocs(D.exportDay) }, preHandler: vendorRead('vendor_leads.view') },
    async (req, reply) => {
      const file = await leads(req).exportDay(vendorCallerOf(req), req.query);
      return reply.header('content-type', file.contentType).header('content-disposition', `attachment; filename="${file.fileName}"`).header('cache-control', 'no-store').send(file.body);
    },
  );
  app.get('/leads/digest', { schema: { ...routeDocs(D.digestState) }, preHandler: vendorRead('vendor_leads.view') }, async (req) => ok(await leads(req).digestState(vendorCallerOf(req))));
  app.put<{ Body: { enabled: boolean } }>('/leads/digest', { schema: { body: digestBody, ...routeDocs(D.setDigest) }, preHandler: vendorWrite('vendor_leads.view') }, async (req) =>
    ok(await leads(req).setDigest(vendorCallerOf(req), req.body)),
  );
  app.get<{ Querystring: { status?: string } & Page }>(
    '/leads/disputes',
    { schema: { querystring: disputesQuery, ...routeDocs(D.disputes) }, preHandler: vendorRead('vendor_leads.view') },
    async (req) => listOf(await leads(req).disputes(vendorCallerOf(req), req.query), req.query.limit),
  );
  app.get<Id>('/leads/:id', { schema: { ...idParams, ...routeDocs(D.lead) }, preHandler: vendorRead('vendor_leads.view') }, async (req) => ok(await leads(req).lead(vendorCallerOf(req), req.params.id)));
  app.post<Id>('/leads/:id/acknowledge', { schema: { ...idParams, ...routeDocs(D.acknowledge) }, preHandler: vendorWrite('vendor_leads.view') }, async (req) =>
    ok(await leads(req).acknowledge(vendorCallerOf(req), req.params.id)),
  );
  app.post<Id & { Body: { repId: string } }>(
    '/leads/:id/assign',
    { schema: { ...idParams, body: assignBody, ...routeDocs(D.assign) }, preHandler: vendorWrite('vendor_leads.manage') },
    async (req) => ok(await leads(req).assign(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.post<Id>('/leads/:id/calls', { schema: { ...idParams, ...routeDocs(D.startCall) }, preHandler: vendorWrite('vendor_leads.view') }, async (req) =>
    ok(await leads(req).startCall(vendorCallerOf(req), req.params.id)),
  );
  app.post<Id>('/leads/:id/whatsapp', { schema: { ...idParams, ...routeDocs(D.whatsapp) }, preHandler: vendorWrite('vendor_leads.view') }, async (req) =>
    ok(await leads(req).whatsapp(vendorCallerOf(req), req.params.id)),
  );
  app.post<Id & { Body: { callId?: string; disposition: Disposition; notes: string } }>(
    '/leads/:id/disposition',
    { schema: { ...idParams, body: dispositionBody, ...routeDocs(D.disposition) }, preHandler: vendorWrite('vendor_leads.view') },
    async (req) => ok(await leads(req).disposition(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.post<Id & { Body: { quantity: number; variantId?: string } }>(
    '/leads/:id/assisted-orders',
    { schema: { ...idParams, body: assistedBody, ...routeDocs(D.buildAssisted) }, preHandler: vendorWrite('vendor_leads.view') },
    async (req) => ok(await leads(req).buildAssisted(vendorCallerOf(req), req.params.id, req.body)),
  );
  app.post<Id & { Body: { reasonCode: string; note?: string } }>(
    '/leads/:id/dispute',
    { schema: { ...idParams, body: disputeBody, ...routeDocs(D.dispute) }, preHandler: vendorWrite('vendor_leads.manage') },
    async (req, reply) => reply.status(201).send(ok(await leads(req).dispute(vendorCallerOf(req), req.params.id, req.body))),
  );

  // ── assisted orders #193 / #194 ──
  app.post<Id>(
    '/assisted-orders/:id/otp',
    { schema: { ...idParams, ...routeDocs(D.sendOtp) }, preHandler: [...vendorWrite('vendor_leads.view'), requireIdempotencyKey] },
    async (req, reply) => sendIdempotent(req, reply, 'vendor.assisted-otp', 200, () => leads(req).sendOtp(vendorCallerOf(req), req.params.id)),
  );
  app.post<Id & { Body: { otp: string } }>(
    '/assisted-orders/:id/confirm',
    { schema: { ...idParams, body: otpConfirmBody, ...routeDocs(D.confirmAssisted) }, preHandler: [...vendorWrite('vendor_leads.view'), requireIdempotencyKey] },
    async (req, reply) => sendIdempotent(req, reply, 'vendor.assisted-confirm', 200, () => leads(req).confirmAssisted(vendorCallerOf(req), req.params.id, req.body)),
  );
};

/** Field app (`/field/...`, gateway `/v1/field/...`): the rep's own work. */
/**
 * D-79 P10 `/internal/calls/vendors/:vendorId/*` (vendor-service home + search; service token; not
 * routed by the gateway; not in Swagger).
 */
export const leadsInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const opts = { onRequest: [internalAuth(token)], logLevel: 'warn' as const };
  const params = Joi.object({ vendorId: Joi.string().guid().required() });
  app.get<{ Params: { vendorId: string } }>('/:vendorId/summary', { ...opts, schema: { hide: true, params } }, async (req) =>
    ok(await leads(req).vendorSummary(req.params.vendorId)),
  );
  app.get<{ Params: { vendorId: string }; Querystring: { q: string } }>(
    '/:vendorId/search',
    { ...opts, schema: { hide: true, params, querystring: Joi.object({ q: Joi.string().trim().min(2).max(60).required() }) } },
    async (req) => ok(await leads(req).vendorSearch(req.params.vendorId, req.query.q)),
  );
};

export const fieldRoutes: FastifyPluginAsync = async (app) => {
  app.get('/sync', { schema: { ...routeDocs(D.sync) }, preHandler: vendorRead('vendor_leads.field') }, async (req) => ok(await leads(req).sync(vendorCallerOf(req))));
  app.put<{ Body: { available: boolean } }>('/me/availability', { schema: { body: onDutyBody, ...routeDocs(D.onDuty) }, preHandler: vendorWrite('vendor_leads.field') }, async (req) =>
    ok(await leads(req).setOnDuty(vendorCallerOf(req), req.body)),
  );
  app.get<{ Querystring: { from?: string; to?: string } }>('/slots', { schema: { querystring: rangeQuery, ...routeDocs(D.slots2) }, preHandler: vendorRead('vendor_leads.field') }, async (req) =>
    ok(await leads(req).mySlots(vendorCallerOf(req), req.query, false)),
  );
  app.get<{ Querystring: { from?: string; to?: string } }>('/visits', { schema: { querystring: rangeQuery, ...routeDocs(D.visits) }, preHandler: vendorRead('vendor_leads.field') }, async (req) =>
    ok(await leads(req).mySlots(vendorCallerOf(req), req.query, true)),
  );
  app.get<{ Querystring: Page }>('/orders', { schema: { querystring: pageQuery, ...routeDocs(D.orders) }, preHandler: vendorRead('vendor_leads.field') }, async (req) =>
    listOf(await leads(req).myOrders(vendorCallerOf(req), req.query), req.query.limit),
  );
};
