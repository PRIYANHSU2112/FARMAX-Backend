import { internalAuth } from '@farmx/common/middleware';
import { ok } from '@farmx/common/response';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import type { VendorAdvertiserInput } from './advertisers.vendor.js';

const ID = Joi.string().guid();
const ACTOR = ID.allow(null).default(null);

/**
 * D-79, mounted at `/internal/ads/advertisers` (vendor-service sagas only; never routed by the
 * gateway, hidden from docs). Every route is idempotent.
 *   PUT  /by-vendor/:vendorId          create or reactivate the vendor's advertiser
 *   POST /by-vendor/:vendorId/suspend  roll back of an approval
 *   POST /:id/link   · POST /:id/unlink  advertiser link saga (and its roll back)
 *   GET  /by-vendor/:vendorId/dependents  live / upcoming bookings per category (licence centre, P4)
 *   GET  /by-vendor/:vendorId/summary     P10 vendor home: wallet balance + live bookings
 *   GET  /by-vendor/:vendorId/search?q=   P10 vendor search: own campaigns (≤ 5, name prefix)
 */
export const advertisersInternalRoutes: FastifyPluginAsync = async (app) => {
  const token = app.diContainer.resolve('config').INTERNAL_SERVICE_TOKEN;
  if (token === undefined) return;
  const onRequest = [internalAuth(token)];
  const link = () => app.diContainer.resolve('advertiserVendorLink');

  // D-79: paged read for vendor-service (backfill: GSTIN match; link: merge rules).
  app.get<{ Querystring: { cursor?: string; limit: number; ids?: string[] } }>(
    '/',
    {
      schema: {
        hide: true,
        querystring: Joi.object({
          cursor: ID,
          limit: Joi.number().integer().min(1).max(500).default(200),
          ids: Joi.array().items(ID.required()).single().max(100),
        }),
      },
      onRequest,
    },
    async (req) => {
      const rows = await app.diContainer.resolve('advertisersRepository').internalPage(req.query.cursor, req.query.limit, req.query.ids);
      const items = rows.slice(0, req.query.limit);
      return { success: true, data: items, meta: { nextCursor: rows.length > req.query.limit ? (items.at(-1)?.id ?? null) : null, limit: req.query.limit } };
    },
  );

  app.put<{ Params: { vendorId: string }; Body: Omit<VendorAdvertiserInput, 'vendorId'> }>(
    '/by-vendor/:vendorId',
    {
      schema: {
        hide: true,
        params: Joi.object({ vendorId: ID.required() }),
        body: Joi.object({
          name: Joi.string().trim().min(2).max(120).required(),
          legalName: Joi.string().trim().min(2).max(160).required(),
          gstin: Joi.string().length(15).uppercase().allow(null).default(null),
          stateCode: Joi.string().min(2).max(2).required(),
          billingAddress: Joi.object().unknown(true).required(),
          actorUserId: ACTOR,
        }),
      },
      onRequest,
    },
    async (req) => ok(await link().upsertForVendor({ ...req.body, vendorId: req.params.vendorId })),
  );

  app.post<{ Params: { vendorId: string }; Body: { reason: string; actorUserId: string | null } }>(
    '/by-vendor/:vendorId/suspend',
    {
      schema: {
        hide: true,
        params: Joi.object({ vendorId: ID.required() }),
        body: Joi.object({ reason: Joi.string().trim().min(3).max(500).required(), actorUserId: ACTOR }),
      },
      onRequest,
    },
    async (req) => ok(await link().suspendForVendor(req.params.vendorId, req.body.reason, req.body.actorUserId)),
  );

  // D-79 P4 licence centre (#109): live / upcoming bookings per category of the vendor's advertiser.
  app.get<{ Params: { vendorId: string }; Querystring: { categoryIds: string[] } }>(
    '/by-vendor/:vendorId/dependents',
    {
      schema: {
        hide: true,
        params: Joi.object({ vendorId: ID.required() }),
        querystring: Joi.object({ categoryIds: Joi.array().items(ID.required()).single().min(1).max(100).required() }),
      },
      onRequest,
    },
    async (req) => {
      const adv = await app.diContainer.resolve('advertisersRepository').byVendor(req.params.vendorId);
      const counts = adv === null ? new Map<string, number>() : await app.diContainer.resolve('bookingsRepository').liveByCategory(adv.id, req.query.categoryIds);
      return ok(req.query.categoryIds.map((categoryId) => ({ categoryId, bookings: counts.get(categoryId) ?? 0 })));
    },
  );

  // D-79 P10 vendor home (#36): wallet (cash + bonus) and bookings serving now; no advertiser yet = zeros.
  app.get<{ Params: { vendorId: string } }>(
    '/by-vendor/:vendorId/summary',
    { schema: { hide: true, params: Joi.object({ vendorId: ID.required() }) }, onRequest },
    async (req) => {
      const adv = await app.diContainer.resolve('advertisersRepository').byVendor(req.params.vendorId);
      if (adv === null) return ok({ walletBalance: '0.00', liveBookings: 0, nextPremium: [] });
      const [wallet, live] = await Promise.all([
        app.diContainer.resolve('walletService').view(adv.id),
        app.diContainer.resolve('bookingsRepository').liveCount(adv.id),
      ]);
      // shortcut: next premium hero dates are not computed (needs the seat calendar per placement); add when the home asks for them.
      return ok({ walletBalance: ((wallet.cashPaise + wallet.bonusPaise) / 100).toFixed(2), liveBookings: live, nextPremium: [] });
    },
  );

  // D-79 P10 vendor search (#15): own campaigns by name prefix; another vendor's never match.
  app.get<{ Params: { vendorId: string }; Querystring: { q: string } }>(
    '/by-vendor/:vendorId/search',
    { schema: { hide: true, params: Joi.object({ vendorId: ID.required() }), querystring: Joi.object({ q: Joi.string().trim().min(2).max(60).required() }) }, onRequest },
    async (req) => {
      const adv = await app.diContainer.resolve('advertisersRepository').byVendor(req.params.vendorId);
      if (adv === null) return ok([]);
      const rows = await app.diContainer.resolve('bookingsRepository').searchCampaigns(adv.id, req.query.q);
      return ok(rows.map((c) => ({ kind: 'CAMPAIGN', id: c.id, title: c.name, subtitle: c.objective })));
    },
  );

  for (const action of ['link', 'unlink'] as const)
    app.post<{ Params: { id: string }; Body: { vendorId: string; actorUserId: string | null } }>(
      `/:id/${action}`,
      {
        schema: {
          hide: true,
          params: Joi.object({ id: ID.required() }),
          body: Joi.object({ vendorId: ID.required(), actorUserId: ACTOR }),
        },
        onRequest,
      },
      async (req) =>
        ok(
          action === 'link'
            ? await link().link(req.params.id, req.body.vendorId, req.body.actorUserId)
            : await link().unlink(req.params.id, req.body.vendorId, req.body.actorUserId),
        ),
    );
};
